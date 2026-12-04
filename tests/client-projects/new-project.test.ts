// The 新建项目 dialog's pure parts (candidate grouping, kept rows, empty states). The module has no UI imports and
// apps/client is ignored by `bun test` (bunfig.toml), so this file lives here.
import { describe, expect, test } from "bun:test";
import type { DiscoveredProject } from "../../apps/client/src/data/projects";
import type { Machine } from "../../apps/client/src/data/types";
import { candidateGroups, candidateKey, enterTarget, filterCandidates, keepListed, knownOffline, moveHighlight, newProjectEmpty } from "../../apps/client/src/projects/newProject";

const machine = (id: string, online = true, extra: Partial<Machine> = {}): Machine => ({ id, name: `Machine ${id}`, online, lastSeen: "", ...extra });
const found = (machineId: string, name: string, path = `~/code/${name}`): DiscoveredProject => ({ machineId, name, path });

describe("grouping", () => {
  const machines = [machine("a"), machine("b", false)];
  const items = [found("b", "zed"), found("a", "fish"), found("a", "honk"), found("gone", "orphan")];

  test("one group per machine in the machines' own order, unknown machines last", () => {
    const groups = candidateGroups(items, machines);
    expect(groups.map(g => [g.machineId, g.name, g.machine?.online])).toEqual([["a", "Machine a", true], ["b", "Machine b", false], ["gone", "另一台机器", undefined]]);
    expect(groups[0]!.rows.map(r => r.found.name)).toEqual(["fish", "honk"]);
  });

  test("a machine nobody lists has no group", () => {
    expect(candidateGroups([found("a", "fish")], machines).map(g => g.machineId)).toEqual(["a"]);
    expect(candidateGroups([], machines)).toEqual([]);
  });

  test("the path shows only where a name repeats on one machine", () => {
    const rows = candidateGroups([found("a", "fish"), found("a", "fish", "~/work/fish"), found("b", "fish")], machines)
      .flatMap(g => g.rows.map(r => [g.machineId, r.found.path, r.ambiguous]));
    expect(rows).toEqual([["a", "~/code/fish", true], ["a", "~/work/fish", true], ["b", "~/code/fish", false]]);
  });
});

describe("filter", () => {
  const machines = [machine("a"), machine("b")];
  const items = [found("a", "fish"), found("b", "honk", "~/Desktop/honk")];
  test("by machine, and by name, path or machine name", () => {
    expect(filterCandidates(items, machines, "a", "").map(i => i.name)).toEqual(["fish"]);
    expect(filterCandidates(items, machines, null, "HONK").map(i => i.name)).toEqual(["honk"]);
    expect(filterCandidates(items, machines, null, "desktop").map(i => i.name)).toEqual(["honk"]);
    expect(filterCandidates(items, machines, null, "machine a").map(i => i.name)).toEqual(["fish"]);
    expect(filterCandidates(items, machines, "b", "fish")).toEqual([]);
  });
});

describe("keepListed", () => {
  const fish = found("a", "fish"), honk = found("a", "honk"), zed = found("a", "zed");
  test("an added directory stays in its row after the machine stops proposing it", () => {
    const kept = new Set([candidateKey(honk)]);
    expect(keepListed([fish, honk, zed], [fish, zed], kept)).toEqual([fish, honk, zed]);
  });
  test("only added directories are kept; the rest follow the machine", () => {
    expect(keepListed([fish, honk, zed], [zed], new Set())).toEqual([zed]);
    expect(keepListed([fish, honk, zed], [fish, honk, zed], new Set([candidateKey(honk)]))).toEqual([fish, honk, zed]);
  });
  test("a directory being added survives its candidate vanishing mid-add", () => {
    expect(keepListed([fish, honk], [fish], new Set([candidateKey(honk)]))).toEqual([fish, honk]);
    // A refused one is no longer kept: the next read drops it.
    expect(keepListed([fish, honk], [fish], new Set())).toEqual([fish]);
  });
  test("a new proposal is listed too", () => {
    expect(keepListed([fish], [fish, zed], new Set())).toEqual([fish, zed]);
  });
});

describe("empty states", () => {
  const base = { canAdd: true, loaded: true, loadFailed: false, waited: false, machines: [machine("a"), machine("b", false)], machineId: null, query: "", count: 0 };
  test("a source that cannot add says so", () => expect(newProjectEmpty({ ...base, canAdd: false })).toBe("unavailable"));
  test("a list is never explained", () => expect(newProjectEmpty({ ...base, count: 2 })).toBeNull());
  test("a failed read is not 'nothing found'", () => expect(newProjectEmpty({ ...base, loadFailed: true })).toBe("failed"));
  test("no machine at all", () => expect(newProjectEmpty({ ...base, machines: [] })).toBe("no-machines"));
  test("while the inventory is read it says so, and after a wait that a machine has not published one", () => {
    expect(newProjectEmpty({ ...base, loaded: false })).toBe("reading");
    expect(newProjectEmpty({ ...base, loaded: false, waited: true })).toBe("stalled");
  });
  test("a machine whose presence is unknown is not offline", () => {
    const unknown = [machine("a", false, { presenceUnknown: true })];
    expect(knownOffline(unknown[0])).toBe(false);
    expect(newProjectEmpty({ ...base, machines: unknown })).toBe("none");
    expect(newProjectEmpty({ ...base, machines: [machine("a", false), machine("b", false, { presenceUnknown: true })] })).toBe("none");
    expect(knownOffline(machine("a", false))).toBe(true);
    expect(knownOffline(null)).toBe(false);
  });
  test("only offline machines in view", () => {
    expect(newProjectEmpty({ ...base, machines: [machine("b", false)] })).toBe("offline");
    expect(newProjectEmpty({ ...base, machineId: "b" })).toBe("offline");
  });
  test("nothing found, here or anywhere", () => {
    expect(newProjectEmpty(base)).toBe("none");
    expect(newProjectEmpty({ ...base, machineId: "a" })).toBe("none-here");
  });
  test("a search with no hit offers to clear it", () => expect(newProjectEmpty({ ...base, query: "x" })).toBe("no-match"));
});

describe("highlight", () => {
  test("moves and wraps; nothing to move through stays at 0", () => {
    expect(moveHighlight(0, 1, 3)).toBe(1);
    expect(moveHighlight(2, 1, 3)).toBe(0);
    expect(moveHighlight(0, -1, 3)).toBe(2);
    expect(moveHighlight(5, 0, 3)).toBe(2);
    expect(moveHighlight(0, 1, 0)).toBe(0);
  });
});

describe("Enter", () => {
  const machines = [machine("a"), machine("b", false)];
  const fish = found("a", "fish");
  const idle = { choosing: false, controlFocused: false, highlighted: fish, machines };
  test("adds the highlighted candidate when the search or the list has the focus", () => expect(enterTarget(idle)).toBe(fish));
  test("adds nothing while a folder pick is in flight", () => expect(enterTarget({ ...idle, choosing: true })).toBeNull());
  test("adds nothing when a button holds the focus: Enter is that button's own", () => expect(enterTarget({ ...idle, controlFocused: true })).toBeNull());
  test("adds nothing with nothing highlighted, or for a machine known to be offline", () => {
    expect(enterTarget({ ...idle, highlighted: null })).toBeNull();
    expect(enterTarget({ ...idle, highlighted: found("b", "zed") })).toBeNull();
    expect(enterTarget({ ...idle, highlighted: found("gone", "orphan") })).toEqual(found("gone", "orphan"));
  });
});
