// Pure rules of the thread "…" menu and of project removal (Settings → 项目). The modules have no UI imports and
// apps/client is ignored by `bun test` (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import {
  archivedHeading, archivedTarget, archiveWaiting, canRetryDelete, formatThreadMarkdown, shouldSendArchive, threadActionFailure, threadDeleteLines, threadDeleteMessages,
  threadMenuEntries, threadMenuProgress,
} from "../../apps/client/src/data/thread-actions";
import {
  canRetryRemoval, projectRows, removeEntries, removeProjectLines, removeProjectMessages, removeRegistration, type RemoveProjectOutcome,
} from "../../apps/client/src/data/project-removal";
import type { Project } from "../../apps/client/src/data/projects";

describe("thread menu", () => {
  const on = { archived: false, canArchive: true, canDelete: false, connected: true };

  test("a thread with no available operation has no menu at all", () => {
    expect(threadMenuEntries({ ...on, canArchive: false })).toEqual([]);
  });

  test("archive is the reversible entry and says which way it goes", () => {
    expect(threadMenuEntries(on)).toEqual([{ id: "archive", label: "归档" }]);
    expect(threadMenuEntries({ ...on, archived: true })).toEqual([{ id: "unarchive", label: "取消归档" }]);
  });

  test("delete exists only with the command, comes last and is marked destructive", () => {
    expect(threadMenuEntries({ ...on, canDelete: true })).toEqual([
      { id: "archive", label: "归档" },
      { id: "delete", label: "删除线程", danger: true },
    ]);
    expect(threadMenuEntries({ ...on, canArchive: false, canDelete: true })).toEqual([{ id: "delete", label: "删除线程", danger: true }]);
  });

  test("a disconnected client keeps the archive entry but disables it; delete asks the writer machine, not the relay", () => {
    const entries = threadMenuEntries({ ...on, canDelete: true, connected: false });
    expect(entries[0]).toEqual({ id: "archive", label: "归档", disabled: true });
    expect(entries[1]).toEqual({ id: "delete", label: "删除线程", danger: true });
  });

  test("labels in flight and the archived heading", () => {
    expect(threadMenuProgress("archive")).toBe("正在归档…");
    expect(threadMenuProgress("unarchive")).toBe("正在取消归档…");
    expect(threadMenuProgress("delete")).toBe("正在删除…");
    expect(archivedHeading(3)).toBe("已归档 · 3");
    expect(archivedTarget("archive")).toBe(true);
    expect(archivedTarget("unarchive")).toBe(false);
  });

  test("formatThreadMarkdown exports top-level user and assistant turns and ignores subagent/tool rows", () => {
    const md = formatThreadMarkdown("清理测试", [
      { kind: "user", md: "列出目录" },
      { kind: "tool", md: "ls" },
      { kind: "assistant", md: "已完成检查。" },
      { kind: "assistant", md: "子代理输出", subagent: "sub-1" },
    ]);
    expect(md).toBe("# 清理测试\n\n## 用户\n\n列出目录\n\n## 助手\n\n已完成检查。");
  });
});

describe("archive is idempotent", () => {
  test("asking for the value the thread already has sends nothing", () => {
    expect(shouldSendArchive({ current: false, target: true, busy: false })).toBe(true);
    expect(shouldSendArchive({ current: undefined, target: true, busy: false })).toBe(true);
    expect(shouldSendArchive({ current: true, target: true, busy: false })).toBe(false);
    expect(shouldSendArchive({ current: undefined, target: false, busy: false })).toBe(false);
  });

  test("one edit at a time per thread, and a queued edit is not queued again while it waits for the relay", () => {
    expect(shouldSendArchive({ current: false, target: true, busy: true })).toBe(false);
    expect(shouldSendArchive({ current: false, target: true, busy: false, pending: true })).toBe(false);
    // The opposite edit is a different request and may go.
    expect(shouldSendArchive({ current: false, target: true, busy: false, pending: false })).toBe(true);
  });

  test("a queued edit waits until the thread shows the requested value", () => {
    expect(archiveWaiting({ pending: true, current: false })).toBe(true);
    expect(archiveWaiting({ pending: true, current: undefined })).toBe(true);
    expect(archiveWaiting({ pending: true, current: true })).toBe(false);
    expect(archiveWaiting({ pending: false, current: undefined })).toBe(false);
    expect(archiveWaiting({ pending: undefined, current: true })).toBe(false);
  });
});

describe("failures are words, never ids, paths or raw messages", () => {
  test("protocol errors map to what to do next", () => {
    const text = (code: string) => threadActionFailure(new ProtocolError(code as never, "thr_secret /Users/x/private"));
    expect(text("unknown_thread")).toBe("线程还没有同步完成，稍后重试。");
    expect(text("backpressure")).toBe("待同步的修改太多，稍后重试。");
    expect(text("stale_key")).toBe("线程密钥正在更新，稍后重试。");
    expect(text("fork")).toBe("设备列表还没有同步好，暂时不能修改。");
    expect(text("unsupported_op")).toBe("这个设备暂时不能修改线程。");
    for (const code of ["unknown_thread", "backpressure", "stale_key", "fork", "unsupported_op", "other"]) {
      expect(text(code)).not.toMatch(/thr_|\/Users/);
    }
  });

  test("anything else is a plain retry", () => {
    expect(threadActionFailure(new Error("boom /tmp/x"))).toBe("没有保存成功，请重试。");
    expect(threadActionFailure(undefined)).toBe("没有保存成功，请重试。");
    expect(threadActionFailure("text")).toBe("没有保存成功，请重试。");
  });
});

describe("thread deletion", () => {
  test("every press signs a new command, so any outcome that left the thread in place may be pressed again", () => {
    for (const kind of ["busy", "offline", "expired", "invalid", "unavailable", "unknown", "not_sent", "behind", "failed"] as const) expect(canRetryDelete(kind)).toBe(true);
    for (const kind of ["deleted", "not_target", "unsupported", "paused", "refused"] as const) expect(canRetryDelete(kind)).toBe(false);
  });

  test("every refusal has words, and a bare unknown_thread is not an outcome that deletes anything", () => {
    expect(Object.keys(threadDeleteMessages).sort()).toEqual([
      "behind", "busy", "expired", "failed", "invalid", "not_sent", "not_target", "offline", "paused", "refused", "unavailable", "unknown", "unsupported",
    ]);
    expect(Object.keys(threadDeleteMessages)).not.toContain("unknown_thread");
  });

  test("the confirmation names every device, the cascade, what is not deleted and what permanent does not reach", () => {
    const plain = threadDeleteLines({ imported: false, scratch: false });
    const text = plain.join("\n");
    expect(text).toContain("所有设备上都会移除");
    expect(text).toContain("已复制到其他线程、下载到本地或备份里的内容不会随之删除");
    // 5.2.4: the cascade is limited to the writer's own machine; a subtask elsewhere stops the whole deletion.
    expect(text).toContain("这台机器上的子任务线程会一并删除");
    expect(text).toContain("有子任务线程在别的机器上时，需要先分别删除它们，否则这次删除不会执行");
    expect(plain.at(-1)).toBe("项目文件夹、独立工作区和里面的文件都不会被删除");
    const imported = threadDeleteLines({ imported: true, scratch: false });
    expect(imported.at(-1)).toBe("只删除 Bosun 里的这份副本，T3、Claude、Codex 里的原始会话不受影响，也不会再被导入");
    // 5.2.4: thread_delete never starts a workspace or scratch removal, so the scratch line says the directory stays.
    const scratch = threadDeleteLines({ imported: false, scratch: true });
    // The pointer to machine settings is shown only where the machine offers scratch directory management.
    expect(scratch.at(-1)).toBe("这个线程的临时目录不会被删除");
    expect(threadDeleteLines({ imported: false, scratch: true, scratchManaged: true }).at(-1)).toBe("这个线程的临时目录不会被删除，可以之后在机器设置里单独移除");
    expect(threadDeleteLines({ imported: false, scratch: false, scratchManaged: true }).join("\n")).not.toContain("机器设置");
    expect(scratch.join("\n")).not.toContain("按清理规则处理");
  });
});

describe("project removal", () => {
  const project = (id: string, machineId: string, remote: string | null, name = "Shared", branch: string | null = null): Project =>
    ({ id, machineId, name, remote, branch, runtimes: [], lastUsedAt: null });
  const names: Record<string, string> = { mini: "Mini", book: "Book", dock: "Dock" };
  const projects = [
    project("prj_a", "mini", "git.example.test/o/shared"),
    project("prj_b", "mini", "git.example.test/o/shared"),
    project("prj_c", "book", "git.example.test/o/shared", "Shared", "main"),
    project("prj_d", "dock", null, "Local"),
    project("prj_e", "ghost", null, "Unknown machine"),
  ];

  test("one row per repository, with one registration per id on each known machine", () => {
    const rows = projectRows(projects, id => names[id]);
    expect(rows.map(row => row.name)).toEqual(["Shared", "Local", "Unknown machine"]);
    expect(rows[0]!.machines).toEqual(["Mini", "Book"]);
    expect(rows[0]!.registrations).toEqual([
      { machineId: "mini", machine: "Mini", project: "prj_a", branch: null },
      { machineId: "mini", machine: "Mini", project: "prj_b", branch: null },
      { machineId: "book", machine: "Book", project: "prj_c", branch: "main" },
    ]);
    // A machine the directory does not know yields a row but nothing to remove from.
    expect(rows[2]!.registrations).toEqual([]);
  });

  test("every registration is its own entry; two on one machine are told apart without a path or an id", () => {
    const rows = projectRows(projects, id => names[id]);
    const entries = removeEntries(rows[0]!);
    expect(entries.map(entry => entry.label)).toEqual(["从 Mini · 第 1 个 移除", "从 Mini · 第 2 个 移除", "从 Book 移除"]);
    expect(entries.map(entry => entry.where)).toEqual(["Mini · 第 1 个", "Mini · 第 2 个", "Book"]);
    expect(entries.map(entry => entry.registration.project)).toEqual(["prj_a", "prj_b", "prj_c"]);
    expect(entries.map(entry => entry.label).join("")).not.toMatch(/prj_/);
    expect(removeEntries(rows[1]!).map(entry => entry.label)).toEqual(["移除项目"]);
    expect(removeEntries(rows[2]!)).toEqual([]);
  });

  test("a branch tells two registrations on one machine apart when there is one", () => {
    const rows = projectRows([project("prj_a", "mini", "r", "S", "main"), project("prj_b", "mini", "r", "S", "fix")], id => names[id]);
    expect(removeEntries(rows[0]!).map(entry => entry.where)).toEqual(["Mini · main", "Mini · fix"]);
  });

  test("the confirmation says the files stay and the threads are kept", () => {
    const lines = removeProjectLines("Mini");
    expect(lines[0]).toBe("只取消 Mini 上的登记，项目文件夹、独立工作区和里面的文件都不会被删除");
    expect(lines.join("\n")).toContain("线程和聊天记录会保留");
    // 5.2.3: adding the folder again is a new registration; the old threads are not taken over.
    expect(lines.at(-1)).toBe("之后重新添加这个项目会得到一个新的登记，已有的线程不会自动归到它名下");
  });

  test("one confirmation is one signed command for exactly that registration", async () => {
    const calls: string[] = [];
    const outcome = await removeRegistration(async (machine, id) => {
      calls.push(`${machine}/${id}`);
      return { kind: "busy" };
    }, { machineId: "mini", machine: "Mini", project: "prj_b", branch: null });
    expect(outcome).toEqual({ kind: "busy" });
    expect(calls).toEqual(["mini/prj_b"]);
  });

  test("a command that cannot be built is not sent", async () => {
    expect(await removeRegistration(async () => { throw new Error("bad id /tmp/x"); }, { machineId: "m", machine: "M", project: "prj_a", branch: null })).toEqual({ kind: "not_sent" });
    const removed: RemoveProjectOutcome = { kind: "removed" };
    expect(await removeRegistration(async () => removed, { machineId: "m", machine: "M", project: "prj_a", branch: null })).toEqual(removed);
  });

  test("outcomes: every refusal has words and every press signs a new command", () => {
    expect(Object.keys(removeProjectMessages).sort()).toEqual([
      "behind", "busy", "expired", "failed", "invalid", "not_sent", "not_target", "offline", "paused", "refused", "unavailable", "unknown", "unsupported",
    ]);
    for (const kind of ["busy", "offline", "expired", "invalid", "unavailable", "unknown", "not_sent", "behind", "failed"] as const) expect(canRetryRemoval(kind)).toBe(true);
    for (const kind of ["removed", "not_target", "unsupported", "paused", "refused"] as const) expect(canRetryRemoval(kind)).toBe(false);
  });

  test("only registrations on a machine that advertises projectRemoval get a menu entry", () => {
    const rows = projectRows(projects, id => names[id]);
    const eligible = (registration: { machineId: string }) => registration.machineId !== "book";
    expect(removeEntries(rows[0]!, eligible).map(entry => entry.label)).toEqual(["从 Mini · 第 1 个 移除", "从 Mini · 第 2 个 移除"]);
    expect(removeEntries(rows[1]!, () => false)).toEqual([]);
  });
});
