// A thread's workspace chip (Part A of the workspace design): its text, badges and actions for each workspace state, and
// how an action's answer reads. The module has no UI imports and apps/client is ignored by `bun test` (bunfig.toml), so this
// file lives here. The chip and sheet are covered by apps/client/WorkspaceChip.test.tsx and MobileWorkspace.test.tsx.
import { describe, expect, test } from "bun:test";
import { ProtocolError, WORKSPACE_CLEANUP_DELAYS, type WorkspaceView } from "@bosun/protocol";
import type { ThreadSummary } from "../../apps/client/src/data/types";
import {
  actionBody, actionRejection, chipBadges, cleanAtText, discardConfirmText, discardValidity, explainAfterClean, explainAfterDiscard,
  formatBytes, machineWorkspaces, workspaceActions, workspaceChip, workspaceKind, WORKSPACE_LIST_LIMITS,
} from "../../apps/client/src/data/workspace-chip";
import { sharingIndex } from "../../apps/client/src/data/workspace-sharing";

const NOW = 1_800_000_000_000;
const BIND = "A".repeat(43);
const base = (patch: Partial<WorkspaceView> = {}): WorkspaceView => ({
  id: "thr_1", owner: "mac", branch: "bosun/thr_1", baseCommit: "abcdef0123456789".padEnd(40, "0"), pinned: false,
  state: "active", cleanAt: null, ...patch,
} as WorkspaceView);
const withDiscard = (patch: Partial<WorkspaceView> = {}): WorkspaceView => base({
  state: "eligible", head: "1234567".padEnd(40, "f"), statusSummary: { modified: 2, untracked: 1 }, discardBind: BIND,
  discardExpiresAt: NOW + 90_000, ...patch,
} as Partial<WorkspaceView>);

const summary = (patch: Partial<ThreadSummary> = {}, location: Partial<ThreadSummary["location"]> = {}) => ({
  location: { machineId: "mac", runtime: "Codex" as const, project: "app", projectId: "prj_app", path: "", model: "", branch: "main", mode: "", ...location },
  ...patch,
});

describe("kind and text", () => {
  test("owned worktree", () => {
    const chip = workspaceChip(summary({ workspace: base() }), [], NOW)!;
    expect(chip.kind).toBe("owned");
    expect(chip.text).toBe("bosun/thr_1 · 新工作树");
    expect(chip.workspace).toBe("thr_1");
    expect(chip.baseCommit).toBe("abcdef0");
  });

  test("a subtask's worktree", () => {
    expect(workspaceChip(summary({ workspace: base(), parentThreadId: "thr_p" }), [], NOW)!.text).toBe("bosun/thr_1 · 子任务工作树");
  });

  test("checkout shows the project's branch and the sharer count; no state, no actions", () => {
    const chip = workspaceChip(summary(), [{ badge: "running" }, { badge: null }], NOW)!;
    expect(chip.kind).toBe("checkout");
    expect(chip.text).toBe("main · 主目录");
    expect(chip.state).toBeUndefined();
    expect(chip.actions).toEqual([]);
    expect([chip.sharers, chip.running]).toEqual([2, 1]);
    expect(chipBadges(chip)).toEqual(["+2"]);
  });

  test("checkout without a known branch", () => {
    expect(workspaceChip(summary({}, { branch: "" }), [], NOW)!.text).toBe("主目录");
  });

  test("scratch: 临时目录, no badges, never shared", () => {
    const chip = workspaceChip(summary({}, { scratch: true, projectId: undefined, branch: "" }), [{ badge: null }], NOW)!;
    expect(chip.text).toBe("临时目录");
    expect(chip.sharers).toBe(0);
    expect(chipBadges(chip)).toEqual([]);
  });

  test("no known directory: no chip", () => {
    expect(workspaceKind(summary({}, { projectId: undefined }))).toBeNull();
    expect(workspaceChip(summary({}, { projectId: undefined }), [], NOW)).toBeNull();
  });
});

describe("states", () => {
  const states = ["active", "kept", "eligible", "cleaned"] as const;
  for (const state of states) for (const pinned of [false, true]) {
    test(`${state}${pinned ? ", pinned" : ""}`, () => {
      const item = base({ state, pinned, ...(state === "cleaned" && { bytes: 0 }) });
      const chip = workspaceChip(summary({ workspace: item }), [], NOW)!;
      expect(chip.stateLabel).toBe({ active: "活跃", kept: "保留", eligible: "可清理", cleaned: "已清理" }[state]);
      expect(chip.pinned).toBe(pinned);
      expect(chipBadges(chip).includes("📌")).toBe(pinned);
      expect(chip.actions).toEqual(state === "cleaned" ? [] : [pinned ? "unpin" : "pin", "clean_now"]);
    });
  }

  test("kept with blockers lists one line per blocker with its step", () => {
    const chip = workspaceChip(summary({ workspace: base({ state: "kept", cleanupBlockers: ["changes", "stash", "detached_commits", "unverified"] }) }), [], NOW)!;
    expect(chip.blockers.map(b => b.title)).toEqual(["有未提交的改动", "有 stash", "有游离提交", "无法确认"]);
    expect(chip.blockers.every(b => b.step.length > 0)).toBe(true);
    expect(chip.actions).toEqual(["pin", "clean_now"]);
  });

  test("size only when bytes is present", () => {
    expect(workspaceChip(summary({ workspace: base() }), [], NOW)!.size).toBeUndefined();
    const chip = workspaceChip(summary({ workspace: base({ bytes: 5 * 1024 * 1024 }) }), [{ badge: null }], NOW)!;
    expect(chip.size).toBe("5 MB");
    expect(chipBadges(chip)).toEqual(["活跃", "5 MB", "+1"]);
  });

  test("cleanAt reads as a relative deadline; pinned and kept as no automatic cleanup", () => {
    const at = (patch: Partial<WorkspaceView>) => cleanAtText(workspaceChip(summary({ workspace: base(patch) }), [], NOW)!, NOW);
    expect(at({ state: "eligible", cleanAt: NOW + 2 * 3_600_000 })).toBe("2 小时后清理");
    expect(at({ pinned: true })).toBe("不自动清理");
    expect(at({ state: "kept" })).toBe("不自动清理");
    expect(at({ state: "active" })).toBeNull();
    expect(at({ state: "cleaned", bytes: 0 })).toBeNull();
  });
});

describe("discard", () => {
  test("offered only with an unexpired bind", () => {
    expect(workspaceActions(withDiscard(), NOW)).toEqual(["pin", "clean_now", "discard"]);
    expect(workspaceActions(withDiscard({ discardExpiresAt: NOW }), NOW)).toEqual(["pin", "clean_now"]);
    expect(workspaceActions(base({ state: "eligible" }), NOW)).toEqual(["pin", "clean_now"]);
  });

  test("the chip carries what the confirmation shows", () => {
    const chip = workspaceChip(summary({ workspace: withDiscard() }), [], NOW)!;
    expect(chip.discard).toEqual({ bind: BIND, head: "1234567", modified: 2, untracked: 1, expiresAt: NOW + 90_000, expired: false });
    expect(discardConfirmText(chip.discard!)).toBe("丢弃 1234567 上的 2 个已修改文件和 1 个未跟踪文件。未合并的分支会保留。");
  });

  test("validity counts down and disables at expiry", () => {
    expect(discardValidity(NOW + 30_000, NOW)).toEqual({ text: "30 秒内有效", expired: false });
    expect(discardValidity(NOW + 90_000, NOW)).toEqual({ text: "2 分钟内有效", expired: false });
    expect(discardValidity(NOW, NOW)).toEqual({ text: "等待机器刷新", expired: true });
  });
});

describe("action bodies", () => {
  test("exact WorkspaceAction shapes", () => {
    expect(actionBody("pin", "thr_1")).toEqual({ action: "pin", workspace: "thr_1" });
    expect(actionBody("unpin", "thr_1")).toEqual({ action: "unpin", workspace: "thr_1" });
    expect(actionBody("clean_now", "thr_1")).toEqual({ action: "clean_now", workspace: "thr_1" });
    expect(actionBody("discard", "thr_1", BIND)).toEqual({ action: "discard", workspace: "thr_1", discardBind: BIND });
    expect(() => actionBody("discard", "thr_1")).toThrow();
  });
});

describe("after 立即清理", () => {
  const before = base({ state: "eligible", bytes: 3 * 1024 * 1024 });

  test("cleaned: 已清理 with what it freed", () => {
    expect(explainAfterClean(before, base({ state: "cleaned", bytes: 0 }), false)).toBe("已清理，释放 3 MB");
    expect(explainAfterClean(base(), base({ state: "cleaned", bytes: 0 }), false)).toBe("已清理");
  });

  test("accepted but kept (nothing removed): waits for the republished item, then says why", () => {
    const kept = base({ state: "kept" });
    expect(explainAfterClean(kept, kept, false)).toBeNull();
    expect(explainAfterClean(kept, kept, true)).toBe("已检查，未清理：分支尚未合并");
    expect(explainAfterClean(before, base({ state: "kept", cleanupBlockers: ["changes", "stash"] }), false))
      .toBe("已检查，未清理：有未提交的改动、有 stash");
  });

  test("still active, or pinned", () => {
    expect(explainAfterClean(base(), base(), true)).toBe("已检查，未清理：线程正在运行或仍在使用这个工作树");
    expect(explainAfterClean(base({ pinned: true }), base({ pinned: true }), true)).toBe("已检查，未清理：工作树已固定");
  });

  test("discard reads 已丢弃并清理 once cleaned", () => {
    expect(explainAfterDiscard(withDiscard(), base({ state: "cleaned", bytes: 0 }), false)).toBe("已丢弃并清理");
  });
});

describe("refusals", () => {
  const err = (code: string) => new ProtocolError(code, code);
  test("each reason", () => {
    expect(actionRejection("pin", err("stale"))).toBe("工作树正在清理或已清理");
    expect(actionRejection("pin", err("not_found"))).toBe("工作树不存在或所属线程已删除");
    expect(actionRejection("clean_now", err("busy"))).toBe("线程正在运行或工作树正被使用");
    expect(actionRejection("clean_now", err("workspace_ineligible"), base({ state: "kept", cleanupBlockers: ["changes"] })))
      .toBe("不能清理：有未提交的改动");
    expect(actionRejection("clean_now", err("workspace_ineligible"))).toBe("不能清理：工作树不满足清理条件");
    expect(actionRejection("discard", err("bind_mismatch"))).toBe("内容已变化，请重新确认");
    expect(actionRejection("discard", err("stale"))).toBe("内容已变化，请重新确认");
    for (const code of ["conflict", "unavailable", "denied"]) expect(actionRejection("clean_now", err(code))).toBe("机器无法确认工作树，稍后再试");
    expect(actionRejection("pin", new Error("x"))).toBe("操作未能完成，请重试");
  });
});

test("formatBytes matches the settings page", () => {
  expect(formatBytes(0)).toBe("0 KB");
  expect(formatBytes(2048)).toBe("2 KB");
  expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
  expect(WORKSPACE_CLEANUP_DELAYS.length).toBeGreaterThan(0);
});

describe("settings list", () => {
  const owned = (id: string, patch: Partial<ThreadSummary> = {}, item: Partial<WorkspaceView> = {}): ThreadSummary => ({
    id, title: `t ${id}`, updatedAt: 0, badge: null, messageCount: 0, waiting: [], subtasks: [],
    location: { machineId: "mac", runtime: "Codex", project: "app", projectId: "prj_app", path: "", model: "", branch: "", mode: "" },
    workspace: base({ id, branch: `bosun/${id}`, ...item }), ...patch,
  });
  test("one row per known workspace on the machine, newest first, cleaned omitted, archived owners kept", () => {
    const threads = [
      owned("a", { updatedAt: 1 }), owned("b", { updatedAt: 3, archived: true }), owned("c", { updatedAt: 2 }, { state: "cleaned", bytes: 0 }),
      owned("d", { updatedAt: 9, location: { ...owned("d").location, machineId: "linux" } }),
      { ...owned("e", { updatedAt: 5 }), workspace: undefined },
    ];
    const rows = machineWorkspaces(threads, "mac", sharingIndex(threads), NOW);
    expect(rows.map(row => [row.thread, row.archived, row.chip.text])).toEqual([
      ["b", true, "bosun/b · 新工作树"], ["a", false, "bosun/a · 新工作树"],
    ]);
    expect(WORKSPACE_LIST_LIMITS).toContain("已同步");
  });
});
