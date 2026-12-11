// Attaching to an existing worktree and choosing a new worktree's base (workspace design §3, §5.6): the pure rules behind
// the new-thread screens, the chips and Settings. The module has no UI imports and apps/client is ignored by `bun test`, so
// this file lives here; the screens are covered by apps/client/AttachWorkspace.test.tsx.
import { describe, expect, test } from "bun:test";
import type { ProjectWorkspaces, ProjectWorktree, WorkspaceView } from "@bosun/protocol";
import { parseThreadProject, threadCreateBody } from "../../apps/client/src/commands/thread-creation";
import {
  attachLine, attachRows, BASE_GONE, baseLabel, baseMenu, BLOCKED_TEXT, COMMIT_NOTE, heldRowText, heldText, pooledListings,
  readRememberedBases, rememberBase, REMOTE_NOTE, retainedRowText, searchBase, sourceLabel, usersText,
} from "../../apps/client/src/data/attach-workspace";
import { readRememberedWorkspaces, workspaceCaps, workspaceField, workspaceOptions } from "../../apps/client/src/data/new-thread-workspace";
import type { ThreadSummary } from "../../apps/client/src/data/types";
import { workspaceChip } from "../../apps/client/src/data/workspace-chip";
import { directoryKey } from "../../apps/client/src/data/workspace-sharing";

const head = "abcdef0123456789".padEnd(40, "0");
const worktree = (patch: Partial<ProjectWorktree> = {}): ProjectWorktree => ({
  worktree: "wtl_" + "a".repeat(26), source: "linked", branch: "refs/heads/feature", head, dirty: false, locked: false,
  attachedCount: 0, threads: [], threadCount: 0, lastUsedAt: null, ...patch,
});
const listing = (patch: Partial<ProjectWorkspaces> = {}): ProjectWorkspaces => ({
  checkout: { branch: "refs/heads/main", head, dirty: false, threads: [], threadCount: 0 },
  worktrees: [worktree()],
  branches: [{ ref: "refs/heads/main", head, at: 2 }, { ref: "refs/remotes/origin/main", head, at: 1 }],
  commits: [{ commit: head, subject: "Base commit", at: 1 }],
  retained: [],
  truncated: { worktrees: false, branches: false, commits: false, retained: false },
  ...patch,
});
const titles: Record<string, string> = { thr_a: "修支付回调", thr_b: "重构" };
const lookup = { title: (id: string) => titles[id], running: (id: string) => id === "thr_a" };

describe("the picker", () => {
  test("names the source, the head, changes, users and last use, in the writer's order", () => {
    const rows = attachRows(listing({ worktrees: [
      worktree({ worktree: "thr_a", source: "managed", owner: "thr_a", branch: "refs/heads/bosun/thr_a", dirty: true, pinned: true,
        state: "kept", threads: ["thr_a"], threadCount: 1, lastUsedAt: 10 }),
      worktree({ branch: null, dirty: null, threads: ["thr_unknown"], threadCount: 3 }),
    ] }), lookup, () => "3 分钟前");
    expect(rows[0]).toMatchObject({ id: "thr_a", title: "bosun/thr_a", badges: ["📌", "保留"], running: true, recheck: false,
      detail: "线程工作树 · 修支付回调 · abcdef0 · 有改动 · 1 个线程在用 · 3 分钟前" });
    expect(rows[1]).toMatchObject({ title: "游离 HEAD abcdef0", running: false,
      detail: "手动创建的工作树 · abcdef0 · 状态未知 · 3 个线程在用（按已同步的线程估计）" });
    expect(sourceLabel({ source: "managed", task: true, owner: "thr_gone" }, lookup.title)).toBe("任务工作树");
  });

  test("a count is an estimate when the writer names unknown threads or more than it lists", () => {
    const known = (id: string) => id in titles;
    expect(usersText({ threads: ["thr_a", "thr_b"], threadCount: 2 }, known)).toBe("2 个线程在用");
    for (const row of [{ threads: ["thr_a", "thr_x"], threadCount: 2 }, { threads: ["thr_a"], threadCount: 9 }]) {
      expect(usersText(row, known)).toContain("按已同步的线程估计");
    }
    expect(attachLine(worktree({ threads: ["thr_a"], threadCount: 1 }), known)).toBe("已有工作树 · feature · 1 个线程在用");
  });

  test("a blocked row gives its reason, and only an unavailable one offers to check again", () => {
    for (const blocked of ["busy", "identity", "unavailable", "full", "unknown"] as const) {
      const [row] = attachRows(listing({ worktrees: [worktree({ blocked })] }), lookup, String);
      expect(row!.blocked).toBe(BLOCKED_TEXT[blocked]);
      expect(row!.recheck).toBe(blocked === "unavailable");
    }
    expect(BLOCKED_TEXT.busy).not.toContain("稍后");
    expect(BLOCKED_TEXT.unknown).toBe("暂时不能关联");
    expect(attachRows(listing(), lookup, String)[0]).not.toHaveProperty("blocked");
  });
});

describe("the base menu", () => {
  test("defaults to the checkout branch and offers local, remote-tracking and commits", () => {
    const menu = baseMenu(listing(), undefined);
    expect(menu.defaultLabel).toBe("基于 main（当前）");
    expect(menu.sections.map(section => [section.title, section.subtitle])).toEqual(
      [["本地分支", undefined], ["远程跟踪分支", "上次获取的状态"], ["最近提交", undefined]]);
    expect(menu).toMatchObject({ selected: null, note: null });
    expect(baseLabel(menu)).toBe("基于 main（当前）");
    expect(baseMenu(listing({ checkout: { branch: null, head, dirty: false, threads: [], threadCount: 0 } }), null).defaultLabel)
      .toBe("基于 abcdef0（当前）");
  });

  test("notes what a remote or commit base does to cleanup; a local branch needs none", () => {
    expect(baseMenu(listing(), "refs/heads/main").note).toBeNull();
    expect(baseMenu(listing(), "refs/remotes/origin/main")).toMatchObject({ selected: "refs/remotes/origin/main", note: REMOTE_NOTE });
    expect(baseMenu(listing(), head)).toMatchObject({ selected: head, note: COMMIT_NOTE });
    expect(baseLabel(baseMenu(listing(), "refs/remotes/origin/main"))).toBe("基于 origin/main");
  });

  test("a remembered ref that is gone falls back; one that may only be unlisted stays", () => {
    expect(baseMenu(listing(), "refs/heads/gone")).toMatchObject({ selected: null, note: BASE_GONE });
    const capped = listing({ truncated: { worktrees: false, branches: true, commits: false, retained: false } });
    const menu = baseMenu(capped, "refs/heads/gone");
    expect(menu).toMatchObject({ selected: "refs/heads/gone", unlisted: { label: "gone（未列出）" } });
    expect(baseLabel(menu)).toBe("基于 gone（未列出）");
    // A remembered commit is offered only while the history still lists it.
    expect(baseMenu(capped, "f".repeat(40))).toMatchObject({ selected: null, note: null });
    expect(searchBase(menu.sections, "origin").map(section => section.id)).toEqual(["remote"]);
  });

  test("remembers one base per project and forgets the default", () => {
    let saved = rememberBase({}, "mac/prj", "refs/heads/main");
    expect(saved).toEqual({ "mac/prj": "refs/heads/main" });
    saved = rememberBase(saved, "mac/prj", null);
    expect(saved).toEqual({});
    expect(readRememberedBases({ a: "x", b: 4, c: "" })).toEqual({ a: "x" });
  });
});

describe("the creation body", () => {
  test("attach names the worktree and never a base; the segment appears only with the flag", () => {
    const body = threadCreateBody({ machineId: "m", runtime: "codex", projectId: "prj_app", workspace: "attach", worktree: "thr_a" },
      { thread: "thr_new", nonce: "n" });
    expect(body).toMatchObject({ workspace: "attach", worktree: "thr_a", project: "prj_app" });
    expect(body).not.toHaveProperty("base");
    for (const input of [{ projectId: "prj_app", workspace: "attach" }, { projectId: "prj_app", workspace: "attach", worktree: "thr_a", base: "main" },
      { projectId: "prj_app", worktree: "thr_a" }, { projectId: null, worktree: "thr_a" }]) {
      expect(() => parseThreadProject(input)).toThrow();
    }
    const caps = workspaceCaps({ worktreeWorkspace: true, workspaceAttach: true });
    expect(workspaceOptions(caps).map(option => option.label)).toEqual(["新工作树", "主目录", "已有工作树"]);
    expect(workspaceOptions(workspaceCaps({ worktreeWorkspace: true })).map(option => option.id)).toEqual(["worktree", "shared"]);
    expect(workspaceField("attach", caps)).toBeNull();
    expect(workspaceField("attach", caps, { worktree: "thr_a", base: "refs/heads/main" })).toEqual({ workspace: "attach", worktree: "thr_a" });
    expect(workspaceField("worktree", caps, { base: "refs/heads/main" })).toEqual({ workspace: "worktree", base: "refs/heads/main" });
    expect(workspaceField("worktree", caps, { base: null })).toEqual({ workspace: "worktree" });
    // 已有工作树 names one worktree and is not remembered as the next default.
    expect(readRememberedWorkspaces({ "m/prj": "attach", "m/other": "shared" })).toEqual({ "m/other": "shared" });
  });
});

const owned = (patch: Partial<WorkspaceView> = {}): WorkspaceView => ({
  id: "thr_a", owner: "mac", branch: "bosun/thr_a", baseCommit: head, pinned: false, state: "kept", cleanAt: null, bytes: 4096, ...patch,
} as WorkspaceView);
const summary = (patch: Partial<ThreadSummary> = {}) => ({
  location: { machineId: "mac", runtime: "Codex" as const, project: "app", projectId: "prj_app", path: "", model: "", branch: "", mode: "" },
  ...patch,
});
const attachment = { workspace: "thr_a", source: "managed" as const, owner: "thr_a", branch: "refs/heads/bosun/thr_a", state: "attached" as const };

describe("chips", () => {
  test("a managed attachment shows its owner and only pins", () => {
    const chip = workspaceChip(summary({ attachment }), [], 0, { owner: { title: "修支付回调", workspace: owned({ discardBind: "x" } as never) } })!;
    expect(chip).toMatchObject({ kind: "attached", text: "bosun/thr_a · 已有工作树", ownerTitle: "修支付回调", workspace: "thr_a",
      actions: ["pin"], size: "4 KB", note: "有线程关联时这个工作树不会被清理。删除关联的线程后才会恢复清理。" });
    expect(workspaceChip(summary({ attachment }), [], 0)!.actions).toEqual([]);
  });

  test("a user-made attachment has no actions; missing is red and unreachable amber", () => {
    const linked = { workspace: "wtl_" + "a".repeat(26), source: "linked" as const, branch: null, state: "attached" as const };
    expect(workspaceChip(summary({ attachment: linked }), [], 0)).toMatchObject({ kind: "manual", text: "游离 · 手动工作树", actions: [],
      note: "Bosun 不会修改、清理、移动或删除这个目录。" });
    expect(workspaceChip(summary({ attachment: { ...linked, state: "missing" } }), [], 0))
      .toMatchObject({ missing: true, stateLabel: "工作树已不存在或已被替换", stateTone: "danger", actions: [] });
    expect(workspaceChip(summary({ attachment: linked }), [], 0, { unreachable: true }))
      .toMatchObject({ stateLabel: "暂时无法访问工作树", stateTone: "warning" });
  });

  test("a held workspace hides 立即清理 and 丢弃 and links the attached threads", () => {
    const held = owned({ held: true, attached: ["thr_b"] } as never);
    const chip = workspaceChip(summary({ workspace: held }), [], 0)!;
    expect(chip.actions).toEqual(["pin"]);
    expect(chip.attachedThreads).toEqual(["thr_b"]);
    expect(chip.note).toBe("有线程关联到这个工作树，在这些线程被删除前不会自动清理，也不能手动清理或丢弃（1 个线程）。归档不会解除关联；需要删除关联的线程");
    expect(workspaceChip(summary({ workspace: owned({ held: true }) }), [], 0)!.note).toContain("有线程正在关联到这个工作树");
    expect(heldText(undefined)).toBe("有线程正在关联到这个工作树");
  });

  test("attached threads count with the directory they work in", () => {
    const location = summary().location;
    expect(directoryKey({ location, attachment })).toBe("ws:mac/thr_a");
    expect(directoryKey({ location, workspace: owned() })).toBe("ws:mac/thr_a");
    expect(directoryKey({ location, attachment: { ...attachment, source: "linked", workspace: "wtl_x" } })).toBe("wl:mac/wtl_x");
    expect(directoryKey({ location })).toBeNull();
  });
});

test("Settings rows say what keeps a workspace, and listings are asked eight at a time", async () => {
  expect(heldRowText(2)).toBe("已关联 2 个线程 · 不会清理");
  expect(retainedRowText({ attachedCount: 0 })).toBe("所属线程已删除");
  expect(retainedRowText({ attachedCount: 1 })).toBe("所属线程已删除 · 已关联 1 个线程 · 删除这些线程前会一直保留");
  let running = 0;
  let most = 0;
  const results = await pooledListings(Array.from({ length: 20 }, (_, n) => n), async n => {
    most = Math.max(most, ++running);
    await Bun.sleep(1);
    running--;
    return n;
  });
  expect(results).toHaveLength(20);
  expect(most).toBe(8);
});
