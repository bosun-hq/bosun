// The pure parts of the iPhone new-thread page and its project sheet: runtime names, the sheet's lines, and the modes a new thread
// may start in (never wider than 需审批, never above the machine's cap).
//   nsh test MobileNewThreadModel.test.ts
import { expect, test } from "nsh/test";
import type { PermissionCaps } from "./src/data/permissions";
import type { Project } from "./src/data/projects";
import type { Machine } from "./src/data/types";
import { chosenMode, entryLine, groupLine, groupOnline, machineChips, memberDetail, runtimeList, runtimeShort, startModes } from "./src/ui/mobile/newThreadModel";
import type { PickerEntry, PickerRow } from "./src/projects/picker";

const caps = (cap: PermissionCaps["cap"], modes: PermissionCaps["modes"] = ["read_only", "approval_required", "auto_edit", "full_access"]): PermissionCaps =>
  ({ modes, scopes: ["once"], rules: false, cap });
const project = (id: string, machineId: string, extra: Partial<Project> = {}): Project =>
  ({ id, machineId, name: "berth", path: "~/src/berth", remote: "github.com/acme/app", branch: "main", runtimes: ["Claude Code", "DSH"], lastUsedAt: 1, ...extra });
const machine = (id: string, name: string, extra: Partial<Machine> = {}): Machine => ({ id, name, online: true, lastSeen: "刚刚", ...extra });
const entry = (p: Project, m: Machine): PickerEntry => ({ project: p, machine: m, online: m.online });

test("runtimes are named by their product", () => {
  expect(runtimeShort("Claude Code")).toBe("Claude");
  expect(runtimeShort("Codex")).toBe("Codex");
  expect(runtimeList(["Claude Code", "DSH"])).toBe("Claude、DSH");
});

test("an online project line is machine · runtimes; an offline one says the task waits", () => {
  expect(entryLine(entry(project("prj_a", "mini"), machine("mini", "Mac mini")))).toBe("Mac mini · Claude、DSH");
  const offline = machine("mbp", "MacBook Pro", { online: false, lastSeen: "2 小时前" });
  expect(entryLine(entry(project("prj_a", "mbp"), offline))).toBe("MacBook Pro 离线 2 小时，上线后发送");
  expect(entryLine(entry(project("prj_a", "mbp"), { ...offline, presenceUnknown: true }))).toBe("MacBook Pro 在线状态未知，上线后发送");
});

test("a group member shows its path, or that its offline machine will get the task when it is back", () => {
  expect(memberDetail(entry(project("prj_a", "mini"), machine("mini", "Mac mini")))).toBe("~/src/berth");
  expect(memberDetail(entry(project("prj_a", "mini", { path: undefined as never }), machine("mini", "Mac mini")))).toBeNull();
  expect(memberDetail(entry(project("prj_a", "mbp"), machine("mbp", "MacBook Pro", { online: false })))).toBe("离线，上线后发送");
});

test("a group says how many machines it spans and is dimmed only when none is online", () => {
  const on = machine("mini", "Mac mini");
  const off = machine("mbp", "MacBook Pro", { online: false });
  const group = (...entries: PickerEntry[]): Extract<PickerRow, { kind: "group" }> =>
    ({ kind: "group", key: "remote:x", name: "acme/app", entries, lastUsedAt: 1, shortcut: null });
  expect(groupLine(group(entry(project("prj_a", "mini"), on), entry(project("prj_a", "mbp"), off)))).toBe("同一仓库，2 台机器");
  expect(groupOnline(group(entry(project("prj_a", "mini"), on), entry(project("prj_a", "mbp"), off)))).toBe(true);
  expect(groupOnline(group(entry(project("prj_a", "mbp"), off)))).toBe(false);
});

test("the machine chips are 全部 and each machine with its presence", () => {
  expect(machineChips([{ id: "a", name: "Mac mini", online: true }, { id: "b", name: "MacBook Pro", online: false }])).toEqual([
    { id: null, label: "全部", online: null },
    { id: "a", label: "Mac mini", online: true },
    { id: "b", label: "MacBook Pro", online: false },
  ]);
});

test("a new thread may start in 只读 or 需审批 and never in a wider mode, whatever the machine allows", () => {
  expect(startModes(caps("full_access"))).toEqual(["read_only", "approval_required"]);
  expect(startModes(caps("auto_edit"))).toEqual(["read_only", "approval_required"]);
  expect(startModes(caps("approval_required"))).toEqual(["read_only", "approval_required"]);
  expect(startModes(caps("read_only", ["read_only"]))).toEqual(["read_only"]);
  // A machine that does not advertise a mode does not offer it.
  expect(startModes(caps("full_access", ["approval_required", "auto_edit"]))).toEqual(["approval_required"]);
  expect(startModes(null)).toEqual([]);
});

test("the starting mode is the pick when still offered, else the default, and never wider than the cap", () => {
  expect(chosenMode(caps("full_access"), null)).toBe("approval_required");
  expect(chosenMode(caps("full_access"), "read_only")).toBe("read_only");
  // Asking for a wider mode than offered falls back to the default.
  expect(chosenMode(caps("full_access"), "full_access")).toBe("approval_required");
  expect(chosenMode(caps("full_access"), "auto_edit")).toBe("approval_required");
  expect(chosenMode(caps("read_only", ["read_only"]), "approval_required")).toBe("read_only");
  expect(chosenMode(null, "read_only")).toBeNull();
});
