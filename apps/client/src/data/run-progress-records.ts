import {
  mergeRunProgress, parseRunProgress, progressEnd, progressTerminal, progressTime, RUN_PROGRESS_MAX_CHILDREN,
  type RecordBody, type RunProgressData,
} from "@bosun/protocol";
import type { ProgressItem, ProgressState, RunProgress } from "./progress";

/** A local cache marker keeps admission and the last validated version when the latest version is invalid. */
export function invalidProgress(previous: RecordBody | undefined, item: string): RecordBody | undefined {
  if (previous?.kind !== "run_progress" || !previous.run) return;
  const last = lastValid(previous);
  return {
    item, kind: "run_progress", status: "interrupted", ts: previous.ts, run: previous.run,
    data: { type: "invalid", ...(last && { last }) },
  };
}

function lastValid(body: RecordBody): RecordBody | undefined {
  if (parseRunProgress(body)) return body;
  if (body.data.type !== "invalid") return;
  const last = body.data.last as RecordBody | undefined;
  return last && parseRunProgress(last) ? last : undefined;
}

/** Fold a verified version after admission in epoch/seq order. Persist the normalized result. */
export function foldProgress(body: RecordBody, previous: RecordBody | undefined, admitted: Iterable<RecordBody>): RecordBody | undefined {
  if (previous && previous.kind !== "run_progress") return;
  const data = parseRunProgress(body);
  if (!data) return invalidProgress(previous, body.item);
  const last = previous && lastValid(previous);
  const prior = last && parseRunProgress(last);
  if (last && prior) {
    if (last.run !== body.run || prior.type !== data.type) return invalidProgress(previous, body.item);
    return { ...body, ...mergeRunProgress({ status: last.status, data: prior }, { status: body.status, data }) };
  }
  let children = 0;
  for (const other of admitted) {
    if (other.kind !== "run_progress" || other.run !== body.run) continue;
    const valid = lastValid(other);
    if (!valid) continue;
    if (data.type === "turn" && valid.data.type === "turn") return;
    if (data.type !== "turn" && valid.data.type !== "turn" && ++children >= RUN_PROGRESS_MAX_CHILDREN) return;
  }
  return { ...body, data };
}

function childState(status: string): ProgressState {
  switch (status) {
    case "pending": case "failed": case "cancelled": case "interrupted": return status;
    case "completed": return "done";
    default: return "running";
  }
}

export function projectRunProgress(
  canonical: RecordBody,
  rows: Iterable<RecordBody>,
  resolveChild: (id: string) => boolean,
): RunProgress | null {
  let turn: { status: RecordBody["status"]; data: Extract<RunProgressData, { type: "turn" }> } | undefined;
  let invalidTurn = false;
  const subagents: ProgressItem[] = [];
  const background: ProgressItem[] = [];
  for (const body of rows) {
    if (body.kind !== "run_progress" || body.run !== canonical.item) continue;
    const data = parseRunProgress(body);
    if (!data) {
      if (lastValid(body)?.data.type === "turn") invalidTurn = true;
      continue;
    }
    if (data.type === "turn") {
      turn = { status: body.status, data };
      continue;
    }
    const item = {
      id: body.item, state: childState(body.status),
      ...(data.startedAt !== undefined && { startedAt: data.startedAt }),
      ...(data.endedAt !== undefined && { endedAt: data.endedAt }),
    };
    if (data.type === "subagent") subagents.push({
      ...item, title: data.title ?? "Subagent",
      ...(data.spawnedAt !== undefined && { spawnedAt: data.spawnedAt }),
      ...(data.childItem && resolveChild(data.childItem) && { childItem: data.childItem }),
    });
    else background.push({ ...item, title: data.name ?? "Background command" });
  }
  if (invalidTurn) return null;
  const startedAt = turn?.data.startedAt ?? canonical.data.startedAt;
  if (!progressTime(startedAt)) return null;
  const status = progressTerminal(canonical.status) ? canonical.status
    : turn && progressTerminal(turn.status) ? turn.status
    : turn?.data.waitingFor || canonical.status === "waiting" ? "waiting" : "running";
  const endedAt = progressTerminal(canonical.status)
    ? progressEnd({ type: "turn", startedAt }, progressTime(canonical.data.endedAt) ? canonical.data.endedAt : canonical.ts)
    : turn?.data.endedAt;
  return {
    runId: canonical.item, status, startedAt,
    ...(endedAt !== undefined && { endedAt }),
    ...(status === "waiting" && { waiting: true, ...(turn?.data.waitingFor && { waitingFor: turn.data.waitingFor }) }),
    ...(subagents.length && { subagents }),
    ...(background.length && { background }),
  };
}
