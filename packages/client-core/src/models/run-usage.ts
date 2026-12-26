import type { RecordBody } from "@bosun/protocol";
import type { Machine, ThreadId } from "../types.ts";

/** What one run used, as its agent reported it. */
export interface RunUsage {
  id: string;
  ts: number;
  /** All input tokens. `cachedInput` is the part of them that was read from the cache. */
  input: number;
  cachedInput: number;
  output: number;
  /** Absent when the agent reports no cost, as with most subscriptions. */
  costUsd?: number;
}

export interface UsageTotal {
  input: number;
  cachedInput: number;
  output: number;
  costUsd?: number;
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/** The numbers in a `usage` record, or null when it has no token counts. */
export function readRunUsage(body: Pick<RecordBody, "item" | "ts" | "data">): RunUsage | null {
  const data = (body.data ?? {}) as Record<string, unknown>;
  const input = count(data.input);
  const output = count(data.output);
  if (input === undefined && output === undefined) return null;
  const costUsd = count(data.costUsd);
  return {
    id: body.item,
    ts: body.ts,
    input: input ?? 0,
    cachedInput: count(data.cachedInput) ?? 0,
    output: output ?? 0,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** How full the context was at the end of a run. */
export function readRunContext(body: Pick<RecordBody, "data">): { used: number; size: number } | null {
  const context = ((body.data ?? {}) as { context?: Record<string, unknown> }).context;
  const used = count(context?.used);
  const size = count(context?.size);
  return used !== undefined && size ? { used, size } : null;
}

/** A run's record is written again while its numbers grow. The newest version counts. */
export function withRunUsage(runs: readonly RunUsage[], run: RunUsage): RunUsage[] {
  return [...runs.filter(r => r.id !== run.id), run].sort((a, b) => a.ts - b.ts);
}

/** What the latest run and all runs of a thread used. */
export function threadUsage(runs: readonly RunUsage[] | undefined): { last: UsageTotal; total: UsageTotal } | null {
  const last = runs?.at(-1);
  if (!runs || !last) return null;
  const total = runs.reduce<UsageTotal>(
    (sum, run) => ({
      input: sum.input + run.input,
      cachedInput: sum.cachedInput + run.cachedInput,
      output: sum.output + run.output,
      ...(run.costUsd !== undefined || sum.costUsd !== undefined ? { costUsd: (sum.costUsd ?? 0) + (run.costUsd ?? 0) } : {}),
    }),
    { input: 0, cachedInput: 0, output: 0 },
  );
  return { last, total };
}

/** The same numbers as the thread's machine reports them, for a thread whose run records carry none. */
export function reportedThreadUsage(
  threadId: ThreadId,
  machine: Pick<Machine, "runtimes"> | null | undefined,
): { last: UsageTotal; total: UsageTotal } | null {
  const row = (machine?.runtimes ?? []).flatMap(rt => rt.threadUsages ?? [])
    .filter(usage => usage.threadId === threadId)
    .sort((a, b) => b.at - a.at)[0];
  const read = ({ input, output, cached, costUsd }: { input: number; output: number; cached: number; costUsd: number | null }): UsageTotal =>
    ({ input, output, cachedInput: cached, ...(costUsd !== null ? { costUsd } : {}) });
  return row ? { last: read(row.turn), total: read(row.total) } : null;
}
