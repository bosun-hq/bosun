import { isPrDiffTarget, type PrDiff, type PrDiffTarget } from "@bosun/protocol";
import { CommandError } from "../commands.ts";
import { GitHubError, type GitHubErrorCode, type PrChecks, type PrSnapshot } from "./github.ts";
import type { PrWatchers } from "./watchers.ts";

const MAX_PR_METADATA_BYTES = 96 * 1024;

export type PrReadOperation = "pr.detail" | "pr.checks" | "pr.diff";
type PrReadRequest =
  | { op: "pr.detail" | "pr.checks"; thread: string }
  | ({ op: "pr.diff"; thread: string } & PrDiffTarget);

export type PrReadResult = PrSnapshot | PrChecks | PrDiff;

export function isPrReadOperation(op: unknown): op is PrReadOperation {
  return op === "pr.detail" || op === "pr.checks" || op === "pr.diff";
}

export function parsePrRead(body: Record<string, unknown>): PrReadRequest {
  const { op, thread, repo, number, expectedHeadSha } = body;
  if (!isPrReadOperation(op) || typeof thread !== "string" || !/^thr_[a-z2-7]{26}$/.test(thread)) {
    throw new CommandError("invalid");
  }
  if (op !== "pr.diff") {
    if (Object.keys(body).length !== 2) throw new CommandError("invalid");
    return { op, thread };
  }
  const target = { repo, number, expectedHeadSha };
  if (Object.keys(body).length !== 5 || !isPrDiffTarget(target)) throw new CommandError("invalid");
  return { op, thread, ...target };
}

export function fitsPrMetadata(pr: object): boolean {
  return Buffer.byteLength(JSON.stringify(pr)) <= MAX_PR_METADATA_BYTES;
}

function diffError(code: GitHubErrorCode): CommandError {
  if (code === "auth_required") return new CommandError("auth");
  if (code === "stale" || code === "rate_limited" || code === "not_found" ||
      code === "too_large" || code === "unsupported_content") return new CommandError(code);
  return new CommandError("unavailable");
}

export async function readPr(watchers: PrWatchers, request: PrReadRequest, authorized: () => boolean): Promise<PrReadResult> {
  const watcher = await watchers.forCommand(request.thread, { publish: false });
  if (!watcher || !authorized()) throw new CommandError("not_found");
  if (!await watchers.stillCurrent(request.thread, watcher) || !authorized()) throw new CommandError("not_found");
  const snapshot = watcher.snapshot();
  if (!snapshot) {
    const failure = watcher.syncError();
    if (request.op === "pr.diff" && failure) throw diffError(failure);
    throw new CommandError("not_found");
  }
  if (request.op === "pr.diff") {
    if (request.repo !== snapshot.repo || request.number !== snapshot.number) throw new CommandError("not_found");
    if (request.expectedHeadSha !== snapshot.headSha) throw new CommandError("stale");
    let diff: PrDiff;
    try {
      diff = await watcher.diff(snapshot);
    } catch (error) {
      throw diffError(error instanceof GitHubError ? error.code : "unavailable");
    }
    if (!await watchers.stillCurrent(request.thread, watcher) || !authorized()) throw new CommandError("not_found");
    const current = watcher.snapshot();
    if (!current || current.repo !== diff.repo || current.number !== diff.number) throw new CommandError("not_found");
    if (current.headSha !== diff.headSha) throw new CommandError("stale");
    return diff;
  }
  const pr = request.op === "pr.checks" ? { headSha: snapshot.headSha, checks: snapshot.checks } : snapshot;
  if (!fitsPrMetadata(pr)) throw new CommandError("too_large");
  return pr;
}
