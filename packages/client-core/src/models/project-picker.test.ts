import { expect, test } from "bun:test";
import type { Machine } from "../types.ts";
import { groupMembers, pickerFound, pickerOptions, pickerRows, projectInitials, projectUses, todoTitle, toneIndex, type GroupRow } from "./project-picker.ts";

const machine = (id: string, online: boolean, projects: [id: string, name: string, remote?: string][]): Machine => ({
  id, name: id, os: "macOS", online, lastSeen: "", runtimes: [],
  projects: projects.map(([pid, name, remote]) => ({ id: pid, name, path: `/src/${pid}`, ...(remote && { remote }) })),
});
const machines = [
  machine("mac", false, [["p1", "app", "github.com/acme/app"], ["p2", "notes"]]),
  machine("box", true, [["p1", "app", "github.com/Acme/app"], ["a", "web"], ["b", "web"]]),
];
machines[1]!.discovered = [{ candidate: "c1", name: "scripts", path: "/src/scripts", lastUsedAt: 0, runtimes: [] }];
const use = (machineId: string, projectId: string, updatedAt: number) => ({ location: { machineId, projectId }, updatedAt }) as Parameters<typeof projectUses>[0][number];
const uses = projectUses([use("mac", "p1", 5), use("mac", "p1", 3), use("mac", "p2", 9)]);
const all = { query: "", machineId: null };

test("one row per repository, the one used last first, the same names told apart", () => {
  const rows = pickerRows(machines, uses, all);
  expect(rows.map(row => [row.kind, row.name, row.shortcut])).toEqual([["single", "notes", 1], ["group", "app", 2], ["single", "web (a)", 3], ["single", "web (b)", 4]]);
  expect(groupMembers(rows[1] as GroupRow).map(entry => entry.machine.id)).toEqual(["box", "mac"]);
  expect(pickerOptions(rows, new Set([rows[1]!.key]), true, []).map(option => option.kind)).toEqual(["none", "row", "row", "member", "member", "row", "row"]);
});

test("the search and the machine narrow the rows, and a group with one machine left is a single row", () => {
  expect(pickerRows(machines, uses, { query: "acme/", machineId: null }).map(row => row.kind)).toEqual(["group"]);
  expect(pickerRows(machines, uses, { query: " MAC", machineId: null }).map(row => [row.kind, row.name])).toEqual([["single", "notes"], ["single", "app"]]);
  expect(pickerRows(machines, uses, { query: "", machineId: "mac" }).every(row => row.kind === "single")).toBe(true);
  expect(pickerFound(machines, all).map(item => item.found.name)).toEqual(["scripts"]);
  expect(pickerFound(machines, { query: "", machineId: "mac" })).toEqual([]);
});

test("a tile keeps its letters and its colour", () => {
  expect(["pay-gateway", "berth", ".dotfiles", "x", "支付"].map(projectInitials)).toEqual(["PG", "BH", "DS", "X", "支付"]);
  expect(new Set(["pay-gateway", "pay-core", "berth", "platform-web", "fish", "honk"].map(toneIndex)).size).toBe(6);
});

test("a saved task is named by what it asks for", () => {
  expect(todoTitle("\n请帮我修复一下：支付回调重试\n细节…")).toBe("支付回调重试");
  expect(todoTitle("https://linear.app/x/issue/BOS-12/fix-login-loop")).toBe("fix login loop");
  expect(todoTitle("https://example.test/a")).toBe("https://example.test/a");
});
