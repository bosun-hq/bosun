import { expect, test } from "bun:test";
import type { Machine } from "../types.ts";
import { partitionMachines, readRetiredMachines } from "./machine-roster.ts";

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
