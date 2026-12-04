// Pure rows for the native history import report (no UI).
import { expect, test } from "nsh/test";
import { nativeImportRows, nativeImportTotal } from "./src/data/native-import";

const projects = [
  { id: "prj_pay", machineId: "mac-mini", name: "pay-gateway" },
  { id: "prj_pay", machineId: "dev-vm", name: "pay-core" },
];
const report = { at: 1, groups: [{ project: null, sessions: 2 }, { project: "prj_pay", sessions: 5 }, { project: "prj_gone", sessions: 1 }],
  overflow: 3, candidateMatched: 4, skipped: 6, errors: 1 };

test("rows are named from the machine's own projects, never ids", () => {
  const rows = nativeImportRows(report, "dev-vm", projects, true);
  expect(rows.map((r) => r.label)).toEqual(["无项目", "pay-core", "已移除的项目", "发现的项目", "其他项目", "已跳过", "读取出错"]);
  expect(rows.map((r) => r.count)).toEqual([2, 5, 1, 4, 3, 6, 1]);
  expect(rows.map((r) => r.unit)).toEqual(["会话", "会话", "会话", "会话", "会话", "文件", "文件"]);
  expect(nativeImportRows(report, "mac-mini", projects, true)[1]?.label).toBe("pay-gateway");
  expect(rows.map((r) => r.label).join()).not.toContain("prj_");
});

test("before the project list has loaded an unnamed project is neutral, never removed", () => {
  const rows = nativeImportRows(report, "dev-vm", [], false);
  expect(rows.map((r) => r.label).slice(0, 3)).toEqual(["无项目", "项目", "项目"]);
  expect(rows.map((r) => r.label)).not.toContain("已移除的项目");
});

test("an empty report has no rows and a zero total", () => {
  const empty = { at: 1, groups: [], overflow: 0, candidateMatched: 0, skipped: 0, errors: 0 };
  expect(nativeImportRows(empty, "mac-mini", projects, true)).toEqual([]);
  expect(nativeImportTotal(empty)).toBe(0);
  expect(nativeImportTotal(report)).toBe(2 + 5 + 1 + 4 + 3);
});
