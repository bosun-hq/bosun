// ⌘K as data (apps/client/src/data/command-palette.ts): which threads and commands the search overlay lists for a query and the
// window's state, in what order, and how the keyboard selection moves. All threads here are synthetic.
import { describe, expect, test } from "bun:test";
import {
  availableCommands, matchCommands, matchThreads, messageKey, moveSelection, paletteSections, type PaletteState, type PaletteThread,
  queryWords, RECENT_LIMIT, selectableKeys, settleSelection, THREAD_LIMIT,
} from "../../apps/client/src/data/command-palette";

const thread = (id: string, title: string, updatedAt: number, extra: Partial<PaletteThread> = {}): PaletteThread =>
  ({ id, title, project: "demo-app", machine: "dev-mac", archived: false, updatedAt, ...extra });

const THREADS: PaletteThread[] = [
  thread("t1", "Fix login redirect", 100),
  thread("t2", "Refactor payment client", 300, { project: "pay-core" }),
  thread("t3", "Login page copy", 200),
  thread("t4", "Old archived login work", 400, { archived: true }),
  thread("t5", "Nightly build", 50, { machine: "build-vm" }),
];

const state = (over: Partial<PaletteState> = {}): PaletteState => ({
  query: "", includeArchived: false, threads: THREADS, mod: "⌘",
  sidebarOpen: true, threadOpen: true, splitOpen: false, terminalAvailable: true, terminalOpen: false,
  appearance: "system", waiting: true, canArchiveCurrent: true, ...over,
});

const ids = (threads: PaletteThread[]) => threads.map((t) => t.id);
const commandIds = (s: PaletteState) => matchCommands(s).map((c) => c.id);

describe("threads", () => {
  test("an empty query lists recent unarchived threads, most recently active first", () => {
    expect(ids(matchThreads(state()))).toEqual(["t2", "t3", "t1", "t5"]);
    const many = Array.from({ length: 12 }, (_, i) => thread(`m${i}`, `Thread ${i}`, i));
    expect(matchThreads(state({ threads: many })).length).toBe(RECENT_LIMIT);
    expect(ids(matchThreads(state({ threads: many })))[0]).toBe("m11");
  });

  test("matches title, project and machine case-insensitively; title prefix ranks first", () => {
    expect(ids(matchThreads(state({ query: "LOGIN" })))).toEqual(["t3", "t1"]);
    expect(ids(matchThreads(state({ query: "pay-core" })))).toEqual(["t2"]);
    expect(ids(matchThreads(state({ query: "build-vm" })))).toEqual(["t5"]);
    // Every word must match some field.
    expect(ids(matchThreads(state({ query: "login demo" })))).toEqual(["t3", "t1"]);
    expect(ids(matchThreads(state({ query: "login pay-core" })))).toEqual([]);
  });

  test("archived threads match only with 包含归档", () => {
    expect(ids(matchThreads(state({ query: "login" })))).not.toContain("t4");
    expect(ids(matchThreads(state({ query: "login", includeArchived: true })))).toEqual(["t3", "t4", "t1"]);
    // Recent never lists archived threads, toggle or not.
    expect(ids(matchThreads(state({ includeArchived: true })))).not.toContain("t4");
  });

  test("a query result is capped and ties break by recency then id", () => {
    const many = Array.from({ length: 20 }, (_, i) => thread(`x${String(i).padStart(2, "0")}`, "same", 7));
    const found = ids(matchThreads(state({ query: "same", threads: many })));
    expect(found.length).toBe(THREAD_LIMIT);
    expect(found[0]).toBe("x00");
  });

  test("matches ticket keys and branch names and ranks ticket matches first", () => {
    const tagged: PaletteThread[] = [
      thread("a", "Fix auth callback", 100, { ticket: "BOS-412", branch: "feat/bos-412-auth" }),
      thread("b", "Mention 412 in older notes", 300, { branch: "main" }),
      thread("c", "Refactor worker", 200, { branch: "feat/worker-split" }),
    ];
    expect(ids(matchThreads(state({ query: "BOS-412", threads: tagged })))).toEqual(["a"]);
    expect(ids(matchThreads(state({ query: "worker-split", threads: tagged })))).toEqual(["c"]);
    expect(ids(matchThreads(state({ query: "bos", threads: tagged })))).toEqual(["a"]);
  });
});

describe("commands", () => {
  test("every command is listed when the window can run it, with its bound shortcut", () => {
    expect(availableCommands(state()).map((c) => c.id)).toEqual([
      "next-waiting", "new-thread", "tasks", "machines", "usage", "settings", "toggle-sidebar", "toggle-split", "toggle-terminal",
      "appearance-light", "appearance-dark", "archive-thread",
    ]);
    const shortcuts = Object.fromEntries(availableCommands(state()).map((c) => [c.id, c.shortcut]));
    expect(shortcuts["new-thread"]).toBe("⌘ N");
    expect(shortcuts.settings).toBe("⌘ ,");
    expect(shortcuts["toggle-sidebar"]).toBe("⌘ B");
    expect(shortcuts["toggle-split"]).toBe("⌘ \\");
    expect(shortcuts["toggle-terminal"]).toBe("⌘ J");
    expect(shortcuts.tasks).toBeUndefined();
    expect(availableCommands(state({ mod: "Ctrl" })).find((c) => c.id === "new-thread")?.shortcut).toBe("Ctrl N");
  });

  test("unavailable commands are hidden, not disabled", () => {
    const home = state({ threadOpen: false });
    expect(commandIds(home)).not.toContain("toggle-split");
    expect(commandIds(home)).not.toContain("toggle-terminal");
    expect(commandIds(home)).not.toContain("archive-thread");
    expect(commandIds(state({ waiting: false }))).not.toContain("next-waiting");
    expect(commandIds(state({ canArchiveCurrent: false }))).not.toContain("archive-thread");
    expect(commandIds(state({ terminalAvailable: false }))).not.toContain("toggle-terminal");
    expect(commandIds(state({ appearance: null })).some((id) => id.startsWith("appearance-"))).toBe(false);
    expect(commandIds(state({ appearance: "dark" }))).toEqual(expect.arrayContaining(["appearance-light", "appearance-system"]));
    expect(commandIds(state({ appearance: "dark" }))).not.toContain("appearance-dark");
  });

  test("labels follow the state they toggle", () => {
    const label = (s: PaletteState, id: string) => availableCommands(s).find((c) => c.id === id)?.label;
    expect(label(state(), "toggle-sidebar")).toBe("隐藏侧边栏");
    expect(label(state({ sidebarOpen: false }), "toggle-sidebar")).toBe("显示侧边栏");
    expect(label(state({ splitOpen: true }), "toggle-split")).toBe("隐藏右侧面板");
    expect(label(state(), "toggle-terminal")).toBe("打开终端");
    expect(label(state({ terminalOpen: true }), "toggle-terminal")).toBe("关闭终端");
  });

  test("match on the Chinese label and on English keywords", () => {
    expect(commandIds(state({ query: "task" }))).toEqual(["tasks"]);
    expect(commandIds(state({ query: "Settings" }))).toEqual(["settings"]);
    expect(commandIds(state({ query: "new" }))).toEqual(["new-thread"]);
    expect(commandIds(state({ query: "任务" }))).toEqual(["tasks"]);
    expect(commandIds(state({ query: "用量" }))).toEqual(["usage"]);
    expect(commandIds(state({ query: "dark" }))).toEqual(["appearance-dark"]);
    expect(commandIds(state({ query: "外观" }))).toEqual(["appearance-light", "appearance-dark"]);
    expect(commandIds(state({ query: "zzz" }))).toEqual([]);
  });
});

describe("sections and selection", () => {
  test("no query: 最近线程 then 命令; query: 线程 then 命令; empty sections are left out", () => {
    expect(paletteSections(state()).map((s) => s.title)).toEqual(["最近线程", "命令"]);
    expect(paletteSections(state({ query: "login" })).map((s) => s.title)).toEqual(["线程"]);
    expect(paletteSections(state({ query: "task" })).map((s) => s.title)).toEqual(["命令"]);
    expect(paletteSections(state({ query: "zzz" }))).toEqual([]);
    expect(paletteSections(state({ threads: [] })).map((s) => s.id)).toEqual(["commands"]);
  });

  test("one combined list: section rows then message hits, headers excluded", () => {
    const keys = selectableKeys(paletteSections(state({ query: "login" })), [messageKey("t1", "i1")]);
    expect(keys).toEqual(["thread:t3", "thread:t1", "match:t1:i1"]);
  });

  test("selection keeps its row while listed, resets on a new query, and wraps", () => {
    const keys = ["a", "b", "c"];
    expect(settleSelection(keys, "b", false)).toBe("b");
    expect(settleSelection(keys, "b", true)).toBe("a");
    expect(settleSelection(keys, "z", false)).toBe("a");
    expect(settleSelection([], "a", false)).toBeNull();
    expect(moveSelection(keys, "a", 1)).toBe("b");
    expect(moveSelection(keys, "c", 1)).toBe("a");
    expect(moveSelection(keys, "a", -1)).toBe("c");
    expect(moveSelection(keys, null, -1)).toBe("c");
    expect(moveSelection(keys, null, 1)).toBe("a");
    expect(moveSelection([], null, 1)).toBeNull();
  });

  test("query words ignore case and extra whitespace", () => {
    expect(queryWords("  Fix   LOGIN ")).toEqual(["fix", "login"]);
    expect(queryWords("   ")).toEqual([]);
  });
});

describe("任务视图", () => {
  const base: PaletteState = {
    query: "", includeArchived: false, threads: [], mod: "⌘", sidebarOpen: true, threadOpen: false, splitOpen: false,
    terminalAvailable: false, terminalOpen: false, appearance: null, waiting: false, canArchiveCurrent: false,
  };
  test("列表 / 编排图 is offered only while 任务 is on screen, named for where it goes, with the registry's key", () => {
    expect(availableCommands(base).some((c) => c.id === "task-view")).toBe(false);
    const list = availableCommands({ ...base, tasksOpen: true, taskView: "list" }).find((c) => c.id === "task-view");
    expect(list?.label).toBe("任务：切换到编排图");
    expect(list?.shortcut).toBe("⌘ ⇧ M");
    expect(availableCommands({ ...base, tasksOpen: true, taskView: "map" }).find((c) => c.id === "task-view")?.label).toBe("任务：切换到列表");
    expect(matchCommands({ ...base, tasksOpen: true, query: "编排图" }).map((c) => c.id)).toContain("task-view");
  });
});
