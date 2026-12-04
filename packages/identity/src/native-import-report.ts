import { isProjectId } from "./discovery.ts";

export interface NativeImportReport {
  at: number;
  groups: { project: string | null; sessions: number }[];
  overflow: number;
  candidateMatched: number;
  skipped: number;
  errors: number;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Call after the machine's discovery record has been verified and decrypted. */
export function readNativeImportReport(value: unknown): NativeImportReport | null {
  const report = object(value);
  if (!report || Object.keys(report).length !== 6 || !Array.isArray(report.groups) || report.groups.length > 256 ||
      !count(report.at) || report.at > 8.64e15 || !count(report.overflow) || !count(report.candidateMatched) ||
      !count(report.skipped) || !count(report.errors)) return null;
  const groups: NativeImportReport["groups"] = [];
  const projects = new Set<string | null>();
  let previous: string | null = null;
  for (const entry of report.groups) {
    const group = object(entry);
    if (!group || Object.keys(group).length !== 2 || !count(group.sessions) ||
        (group.project !== null && !isProjectId(group.project)) || projects.has(group.project) ||
        (previous !== null && (group.project === null || group.project < previous))) return null;
    projects.add(group.project);
    groups.push({ project: group.project, sessions: group.sessions });
    previous = group.project;
  }
  return { at: report.at, groups, overflow: report.overflow, candidateMatched: report.candidateMatched,
    skipped: report.skipped, errors: report.errors };
}
