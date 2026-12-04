// What the details popover's rows say (Desktop-Thread aside, Desktop-Panels figure 1). Pure, so the texts are tested
// without a window: tests/client-details/details-rows.test.ts.
import type { RelationshipRow } from "./threadRelationships";
import type { PullRequest, PullRequestCheck } from "./types";

/** How a discovered development server is reached: through the end-to-end encrypted tunnel, not a LAN address. */
export const SERVER_TUNNEL = "经加密隧道";

/** A discovered listener is shown as the address the person types in a browser; the port is all the machine reports. */
export function listenerAddress(port: number): string {
  return `localhost:${port}`;
}

const checkLabel: Record<PullRequestCheck["state"], string> = {
  failed: "检查失败", pending: "检查中", passed: "检查通过", skipped: "检查已跳过",
};

/** The worst state of the checks, with how many passed: `检查通过 12/12`. Empty when there are no checks. */
export function checkSummaryText(checks: readonly PullRequestCheck[]): { state: PullRequestCheck["state"]; text: string } | undefined {
  if (!checks.length) return undefined;
  const count = (state: PullRequestCheck["state"]) => checks.filter((check) => check.state === state).length;
  const state = count("failed") ? "failed" : count("pending") ? "pending" : count("passed") ? "passed" : "skipped";
  return { state, text: `${checkLabel[state]} ${count("passed")}/${checks.length}` };
}

const stateLabel: Record<PullRequest["state"], string> = { open: "打开", merged: "已合并", closed: "已关闭" };

export type SubtitlePart = { text: string; tone: "plain" | "success" | "warning" | "danger"; shrink?: true };

const checkTone: Record<PullRequestCheck["state"], SubtitlePart["tone"]> = {
  passed: "success", failed: "danger", pending: "warning", skipped: "plain",
};

/** The line under a PR's title, in parts: `#88 · 检查通过 12/12 · 由 dev-vm 同步`. Only what is known is said: a PR that is not
 * open shows its state, no checks means no check part, and a PR the client read itself (no snapshot) names no machine. The
 * checks carry their state's tone (passed green, failed red, pending amber), a failed sync comes before the checks, and only
 * the machine part may shrink, so a narrow card cuts that and never the state of the checks. */
export function pullRequestSubtitleParts(pr: PullRequest, machineName?: string): SubtitlePart[] {
  const parts: SubtitlePart[] = [{ text: `#${pr.number}`, tone: "plain" }];
  if (pr.state !== "open") return [...parts, { text: stateLabel[pr.state], tone: "plain" }];
  if (pr.snapshot?.syncFailed) parts.push({ text: "同步失败", tone: "danger" });
  const checks = checkSummaryText(pr.checks);
  if (checks) parts.push({ text: checks.text, tone: checkTone[checks.state] });
  if (pr.snapshot && !pr.snapshot.syncFailed && machineName) parts.push({ text: `由 ${machineName} 同步`, tone: "plain", shrink: true });
  return parts;
}

export function pullRequestSubtitle(pr: PullRequest, machineName?: string): string {
  return pullRequestSubtitleParts(pr, machineName).map((part) => part.text).join(" · ");
}

/** The thread's earlier agent sessions are one row that opens a list (`之前的智能体 2`); the rest stay rows of their own. */
export function splitPrevious(rows: readonly RelationshipRow[]): { rows: RelationshipRow[]; previous: RelationshipRow[] } {
  return { rows: rows.filter((row) => row.kind !== "previous"), previous: rows.filter((row) => row.kind === "previous") };
}
