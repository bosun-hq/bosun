import { expect, test } from "bun:test";
import type { Machine } from "../types.ts";
import {
  answerReplacement, partitionMachines, preferredMachine, readRetiredMachines, replacementQuestions, replacementUpdates, stampReplacements,
  type MachineReplacement, type ReplacementChanges,
} from "./machine-roster.ts";

const source = (letter: string) => `logsrc_${letter.repeat(26)}`;
const machine = (id: string, name: string, online: boolean, sources?: Record<string, string>, more: Partial<Machine> = {}) =>
  ({ id, name, online, os: "macOS", lastSeen: "", projects: [], runtimes: [], ...(sources && { usage: { v: 1, accounts: [], sources } }), ...more }) as unknown as Machine;
const ids = (list: readonly Machine[]) => list.map(m => m.id);

test("an offline machine that came back under another id counts as the new one", () => {
  const old = machine("dev_old1", "mini", false, { codex: source("a") });
  const now = machine("dev_new1", "mini", true, { codex: source("a"), claude: source("b") });
  const { active, inactive, all } = partitionMachines([old, now], new Set());
  expect(active).toEqual([now]);
  expect(inactive).toEqual([{ machine: expect.objectContaining({ id: "dev_old1", name: "mini (old1)" }), reason: "superseded", by: now }]);
  expect(all.map(m => m.name)).toEqual(["mini (old1)", "mini"]);
});

test("a name, a partial match, or an unknown presence never joins two machines", () => {
  const now = machine("dev_new1", "mini", true, { codex: source("a") });
  for (const other of [
    machine("dev_old1", "mini", false),
    machine("dev_old1", "mini", false, { codex: source("a"), claude: source("b") }),
    machine("dev_old1", "mini", false, { codex: "mini" }),
    machine("dev_old1", "mini", false, { codex: source("a") }, { presenceUnknown: true }),
    machine("dev_old1", "mini", true, { codex: source("a") }),
  ]) expect(partitionMachines([other, now], new Set()).inactive).toEqual([]);
});

test("a hidden machine shows again once it is online", () => {
  const hidden = new Set(["dev_a"]);
  expect(partitionMachines([machine("dev_a", "a", false)], hidden).inactive).toHaveLength(1);
  expect(partitionMachines([machine("dev_a", "a", true, undefined, { presenceUnknown: true })], hidden).inactive).toHaveLength(1);
  expect(ids(partitionMachines([machine("dev_a", "a", true)], hidden).active)).toEqual(["dev_a"]);
});

test("machines of one name are told apart, and keep their own name for a rename", () => {
  const { active } = partitionMachines([machine("dev_xx1111", "mini", true), machine("dev_yy1111", "Mini", true), machine("dev_z", "other", true)], new Set());
  expect(active.map(m => m.name)).toEqual(["mini (x1111)", "Mini (y1111)", "other"]);
  expect(active.map(m => m.rawName)).toEqual(["mini", "Mini", undefined]);
});

test("stored ids are read without what is not one", () => {
  expect(readRetiredMachines(["dev_a", " dev_a ", 3, "", "dev_b"])).toEqual(["dev_a", "dev_b"]);
  expect(readRetiredMachines({})).toEqual([]);
});

test("a computer that left the account is an old one until it is back", () => {
  const left = machine("dev_a", "a", false, undefined, { leftAccount: true });
  expect(partitionMachines([left], new Set())).toMatchObject({ active: [], inactive: [{ machine: { id: "dev_a" }, reason: "left" }] });
  expect(ids(partitionMachines([{ ...left, online: true }], new Set()).active)).toEqual(["dev_a"]);
});

/** What a connected client knows after it wrote down what it sees. */
const settle = (machines: Machine[], known = new Map<string, MachineReplacement>(), at = 1) => {
  const changes = replacementUpdates(machines, known);
  return new Map([...known, ...stampReplacements(changes, known, at)]);
};
const decide = (known: Map<string, MachineReplacement>, changes: ReplacementChanges) => new Map([...known, ...stampReplacements(changes, known, 1)]);
const view = (machines: Machine[], known: Map<string, MachineReplacement>) => {
  const { active, inactive } = partitionMachines(machines, new Set(), known);
  return { active: ids(active), old: inactive.map(row => [row.machine.id, row.reason === "superseded" ? row.by.id : row.reason]) };
};
const same = { codex: source("a") };

test("three times set up again is one machine, also once nothing tells them apart any more", () => {
  let known = new Map<string, MachineReplacement>();
  const enrollments = ["dev_1", "dev_2", "dev_3", "dev_4"];
  for (let n = 1; n < enrollments.length; n++) {
    const machines = enrollments.slice(0, n + 1).map((id, i) => machine(id, "mini", i === n, same));
    known = settle(machines, known, n);
    expect(replacementUpdates(machines, known).size).toBe(0);
  }
  const old = [["dev_1", "dev_4"], ["dev_2", "dev_4"], ["dev_3", "dev_4"]];
  // Every agent off, the current machine away, or a presence that is not known brings nothing back.
  for (const last of [
    machine("dev_4", "mini", true), machine("dev_4", "mini", false), machine("dev_4", "mini", false, same),
    machine("dev_4", "mini", false, undefined, { presenceUnknown: true }),
  ]) {
    const machines = [machine("dev_1", "mini", false), machine("dev_2", "mini", false, same), machine("dev_3", "mini", false, undefined, { presenceUnknown: true }), last];
    expect(view(machines, known)).toEqual({ active: ["dev_4"], old });
    expect(replacementUpdates(machines, known).size).toBe(0);
  }
});

test("an old enrollment that is online again, or whose sources differ, is listed and decided anew", () => {
  const known = settle([machine("dev_1", "mini", false, same), machine("dev_2", "mini", true, same)]);
  expect(known.get("dev_1")).toEqual({ by: "dev_2", at: 1 });

  const back = [machine("dev_1", "mini", true, same), machine("dev_2", "mini", true, same)];
  expect(view(back, known).active).toEqual(["dev_1", "dev_2"]);
  const after = settle(back, known);
  expect(after.get("dev_1")).toEqual({ by: null, at: 2 });

  const other = [machine("dev_1", "mini", false, { codex: source("c") }), machine("dev_2", "mini", true, same)];
  expect(view(other, known).active).toEqual(["dev_1", "dev_2"]);
  expect(settle(other, known).get("dev_1")?.by).toBeNull();
  // Ids made under another account key say nothing, so they are no conflict either.
  const rotated = [machine("dev_1", "mini", false, { codex: source("c") }, { usageKey: "k1" }), machine("dev_2", "mini", true, same, { usageKey: "k2" })];
  expect(view(rotated, known).active).toEqual(["dev_2"]);
});

test("what only the person can tell is asked once, and the answer counts", () => {
  const machines = [machine("dev_1", "Mini", false), machine("dev_2", "mini", true, same), machine("dev_3", "other", false)];
  const none = new Map<string, MachineReplacement>();
  const asked = (list: Machine[], known = none) => replacementQuestions(list, known, new Set()).map(q => [q.old.id, q.now.id]);
  expect(view(machines, none).active).toHaveLength(3);
  expect(replacementUpdates(machines, none).size).toBe(0);
  expect(asked(machines)).toEqual([["dev_1", "dev_2"]]);
  expect(replacementQuestions(machines, none, new Set(["dev_1"]))).toEqual([]);
  expect(asked([machine("dev_1", "mini", false, undefined, { presenceUnknown: true }), machines[1]!])).toEqual([]);
  expect(asked([machine("dev_1", "mini", true), machines[1]!])).toEqual([]);
  expect(asked([{ ...machines[0]!, os: "Linux" }, machines[1]!])).toEqual([]);

  const yes = decide(none, answerReplacement("dev_1", "dev_2", true, none));
  expect(view(machines, yes)).toEqual({ active: ["dev_2", "dev_3"], old: [["dev_1", "dev_2"]] });
  expect(asked(machines, yes)).toEqual([]);
  // The person knows better than the sources.
  const differ = [machine("dev_1", "mini", false, { codex: source("c") }), machines[1]!];
  expect(view(differ, yes).active).toEqual(["dev_2"]);
  expect(replacementUpdates(differ, yes).size).toBe(0);

  const no = decide(none, answerReplacement("dev_1", "dev_2", false, none));
  expect(asked(machines, no)).toEqual([]);
  const matching = [machine("dev_1", "mini", false, same), machines[1]!];
  expect(view(matching, no).active).toEqual(["dev_1", "dev_2"]);
  expect(replacementUpdates(matching, no).size).toBe(0);
  // Another reinstall is another question.
  expect(asked([...machines, machine("dev_4", "mini", true, same)], no)).toEqual([["dev_1", "dev_4"]]);
});

test("decisions that lead in a circle, or to a machine that is not there, hide nothing", () => {
  const machines = [machine("dev_1", "a", false), machine("dev_2", "b", false)];
  expect(view(machines, new Map([["dev_1", { by: "dev_2", at: 1 }], ["dev_2", { by: "dev_1", at: 2 }]])).active.length).toBeGreaterThan(0);
  expect(view(machines, new Map([["dev_1", { by: "dev_9", at: 1 }]])).active).toEqual(["dev_1", "dev_2"]);
});

test("without a choice of the person, work goes to a machine that can be reached, in whatever order they are listed", () => {
  const [away, unsure, there, here] = [
    machine("dev_a", "a", false), machine("dev_b", "b", true, undefined, { presenceUnknown: true }), machine("dev_c", "c", true),
    machine("dev_d", "d", true, undefined, { isLocal: true }),
  ];
  for (const list of [[away, unsure, there, here], [here, there, unsure, away], [unsure, here, away, there]]) {
    expect(preferredMachine(list)?.id).toBe("dev_d");
    expect(preferredMachine(list.map(m => (m === here ? { ...here, online: false } : m)))?.id).toBe("dev_c");
  }
  // None can be reached: this computer, and the other one as soon as it is online.
  const offline = [away, unsure, { ...here, online: false }];
  expect(preferredMachine(offline)?.id).toBe("dev_d");
  expect(preferredMachine([{ ...away, online: true }, ...offline.slice(1)])?.id).toBe("dev_a");
  expect(preferredMachine([])).toBeUndefined();
});
