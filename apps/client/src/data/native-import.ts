// Settings → 从 T3 导入, the Claude Code and Codex part: what a machine's sealed `nativeImport` report
// (docs/protocol.md 11.5.3) says it brought in, as rows by project. The report carries counts and project
// ids only, so every name here comes from the projects the machine registered.
import type { NativeImportReport } from "@bosun/identity";
import type { Project } from "./projects";

export type NativeImportRow = { key: string; label: string; count: number; unit: "会话" | "文件" };

/** Sessions by project (the machine's own order: No Project first), then the grouped remainder, then what
 * the last scan could not read. A machine whose report is empty has no rows. */
export function nativeImportRows(
  report: NativeImportReport,
  machineId: string,
  projects: readonly Pick<Project, "id" | "machineId" | "name">[],
  projectsLoaded: boolean,
): NativeImportRow[] {
  const rows: NativeImportRow[] = [];
  for (const group of report.groups) {
    if (group.sessions === 0) continue;
    // Until the project list has been read, an id without a name is unknown, not removed.
    const name = group.project === null
      ? "无项目"
      : projects.find((p) => p.machineId === machineId && p.id === group.project)?.name.trim() || (projectsLoaded ? "已移除的项目" : "项目");
    rows.push({ key: `project:${group.project ?? "none"}`, label: name, count: group.sessions, unit: "会话" });
  }
  if (report.candidateMatched > 0) rows.push({ key: "candidate", label: "发现的项目", count: report.candidateMatched, unit: "会话" });
  if (report.overflow > 0) rows.push({ key: "overflow", label: "其他项目", count: report.overflow, unit: "会话" });
  if (report.skipped > 0) rows.push({ key: "skipped", label: "已跳过", count: report.skipped, unit: "文件" });
  if (report.errors > 0) rows.push({ key: "errors", label: "读取出错", count: report.errors, unit: "文件" });
  return rows;
}

export const nativeImportTotal = (report: NativeImportReport): number =>
  report.groups.reduce((sum, group) => sum + group.sessions, 0) + report.candidateMatched + report.overflow;
