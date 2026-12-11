// Where a new thread works (Part A of the workspace design): the three choices, what the machine offers, the default and the
// per-project memory. The module has no UI imports and apps/client is ignored by `bun test` (bunfig.toml), so this file lives
// here. The screens are covered by apps/client/NewThreadWorkspace.test.tsx and MobileNewThread.test.tsx.
import { describe, expect, test } from "bun:test";
import {
  defaultWorkspaceChoice, DIRTY_WORKTREE_REASON, readRememberedWorkspaces, REMEMBERED_WORKSPACES, rememberWorkspace,
  workspaceCaps, workspaceField, workspaceMemoryKey, workspaceOptions, WORKTREE_UNSUPPORTED,
} from "../../apps/client/src/data/new-thread-workspace";
import { chatSettingsRepository } from "../../apps/client/src/data/chatSettings";

const both = { worktree: true, scratch: true };
const dirty = { dirty: true };
const clean = { dirty: false };

describe("default", () => {
  test("without a remembered choice: a worktree on a dirty checkout, else the checkout", () => {
    expect(defaultWorkspaceChoice(dirty, both)).toEqual({ choice: "worktree", reason: "dirty" });
    expect(defaultWorkspaceChoice(clean, both)).toEqual({ choice: "shared", reason: "clean" });
    expect(defaultWorkspaceChoice({ uncommittedChanges: true }, both)).toEqual({ choice: "worktree", reason: "dirty" });
    expect(DIRTY_WORKTREE_REASON).toContain("新工作树");
  });

  test("the remembered choice beats the dirty default", () => {
    expect(defaultWorkspaceChoice(dirty, both, "shared")).toEqual({ choice: "shared", reason: "remembered" });
    expect(defaultWorkspaceChoice(clean, both, "worktree")).toEqual({ choice: "worktree", reason: "remembered" });
    expect(defaultWorkspaceChoice(clean, both, "scratch")).toEqual({ choice: "scratch", reason: "remembered" });
  });

  test("a machine without worktrees defaults to the checkout, even dirty or remembered", () => {
    const caps = { worktree: false, scratch: false };
    expect(defaultWorkspaceChoice(dirty, caps)).toEqual({ choice: "shared", reason: "clean" });
    expect(defaultWorkspaceChoice(dirty, caps, "worktree")).toEqual({ choice: "shared", reason: "clean" });
  });

  test("a remembered scratch choice on a machine that stopped advertising scratch falls back", () => {
    expect(defaultWorkspaceChoice(dirty, { worktree: true, scratch: false }, "scratch")).toEqual({ choice: "worktree", reason: "dirty" });
  });
});

describe("what is offered", () => {
  test("caps come from the verified inventory flags, literal true only", () => {
    expect(workspaceCaps({ worktreeWorkspace: true, scratchThreads: true })).toEqual(both);
    expect(workspaceCaps({})).toEqual({ worktree: false, scratch: false });
    expect(workspaceCaps(null)).toEqual({ worktree: false, scratch: false });
  });

  test("three segments when the machine offers everything", () => {
    expect(workspaceOptions(both).map(option => [option.id, option.label, option.disabled])).toEqual([
      ["worktree", "新工作树", false], ["shared", "主目录", false], ["scratch", "临时对话", false],
    ]);
  });

  test("no worktreeWorkspace: 新工作树 stays listed, disabled with its tooltip", () => {
    const [worktree, shared] = workspaceOptions({ worktree: false, scratch: false });
    expect(worktree).toMatchObject({ id: "worktree", disabled: true, reason: WORKTREE_UNSUPPORTED });
    expect(shared).toMatchObject({ id: "shared", disabled: false });
  });

  test("临时对话 is offered only when advertised", () => {
    expect(workspaceOptions({ worktree: true, scratch: false }).map(option => option.id)).toEqual(["worktree", "shared"]);
  });

  test("each row has its one-line description", () => {
    expect(workspaceOptions(both).map(option => option.description)).toEqual([
      "在独立分支 bosun/… 上工作，不影响主目录", "直接在项目目录工作", "不关联项目",
    ]);
  });

  test("the creation field: workspace worktree only when chosen and offered; 主目录 omits it", () => {
    expect(workspaceField("worktree", both)).toEqual({ workspace: "worktree" });
    expect(workspaceField("worktree", { worktree: false, scratch: true })).toEqual({});
    expect(workspaceField("shared", both)).toEqual({});
  });
});

describe("memory", () => {
  test("keys are machine/project", () => {
    expect(workspaceMemoryKey("mac", "prj_a")).toBe("mac/prj_a");
  });

  test("a rewrite moves the key to the newest position", () => {
    let saved = rememberWorkspace({}, "m/a", "worktree");
    saved = rememberWorkspace(saved, "m/b", "shared");
    saved = rememberWorkspace(saved, "m/a", "scratch");
    expect(Object.entries(saved)).toEqual([["m/b", "shared"], ["m/a", "scratch"]]);
  });

  test("the 201st key evicts the least recently written", () => {
    let saved = {};
    for (let i = 0; i <= REMEMBERED_WORKSPACES; i++) saved = rememberWorkspace(saved, `m/p${i}`, "shared");
    expect(Object.keys(saved)).toHaveLength(REMEMBERED_WORKSPACES);
    expect(Object.hasOwn(saved, "m/p0")).toBe(false);
    expect(Object.hasOwn(saved, "m/p1")).toBe(true);
    expect(Object.hasOwn(saved, `m/p${REMEMBERED_WORKSPACES}`)).toBe(true);
  });

  test("reading drops unreadable entries and keeps at most the newest 200", () => {
    expect(readRememberedWorkspaces({ "m/a": "worktree", "m/b": "attach", "m/c": 3, "m/d": "scratch" }))
      .toEqual({ "m/a": "worktree", "m/d": "scratch" });
    expect(readRememberedWorkspaces(null)).toEqual({});
    expect(readRememberedWorkspaces(["worktree"])).toEqual({});
    const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`m/p${i}`, "shared"]));
    const read = readRememberedWorkspaces(many);
    expect(Object.keys(read)).toHaveLength(REMEMBERED_WORKSPACES);
    expect(Object.keys(read)[0]).toBe("m/p50");
  });

  test("the device settings store keeps it next to the model choices", async () => {
    const values = new Map<string, unknown>();
    const repository = chatSettingsRepository({
      async read(scope, key) { return values.get(JSON.stringify([scope, key])); },
      async write(scope, key, value) { values.set(JSON.stringify([scope, key]), value); },
    }, null);
    expect(await repository.readWorkspaceChoices()).toEqual({});
    await repository.writeWorkspaceChoices({ "m/a": "scratch" });
    expect(await repository.readWorkspaceChoices()).toEqual({ "m/a": "scratch" });
    expect([...values.keys()]).toEqual([JSON.stringify([{ kind: "device" }, "chat.v1.newThreadWorkspace"])]);
  });
});
