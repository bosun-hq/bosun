import type { NativeImportReport } from "@bosun/identity";

export type NativeImportRow = { key: string; label: string; count: number; unit: "会话" | "文件" };

/** Sessions by project (the machine's own order: No Project first), then the grouped remainder, then what
 * the last scan could not read. A report carries counts and project ids only. */
export function nativeImportRows(
  report: NativeImportReport,
  projects: readonly { id: string; name: string }[],
): NativeImportRow[] {
  const rows: NativeImportRow[] = [];
  for (const group of report.groups) {
    if (group.sessions === 0) continue;
    const name = group.project === null
      ? "无项目"
      : projects.find(project => project.id === group.project)?.name.trim() || "已移除的项目";
    rows.push({ key: `project:${group.project ?? "none"}`, label: name, count: group.sessions, unit: "会话" });
  }
  if (report.candidateMatched > 0) rows.push({ key: "candidate", label: "发现的项目", count: report.candidateMatched, unit: "会话" });
  if (report.overflow > 0) rows.push({ key: "overflow", label: "其他项目", count: report.overflow, unit: "会话" });
  if (report.skipped > 0) rows.push({ key: "skipped", label: "已跳过", count: report.skipped, unit: "文件" });
  if (report.errors > 0) rows.push({ key: "errors", label: "读取出错", count: report.errors, unit: "文件" });
  return rows;
}
