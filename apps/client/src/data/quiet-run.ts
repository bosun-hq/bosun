// A running turn that has shown nothing for a long time says so in one quiet line near the working indicator. It states the fact
// and how long, and nothing more: no stop, no retry, no notice. Pure, so it is clocked by the caller with wall-clock times (record
// timestamps and the time an update arrived), never with a timer that counts up: after sleep or a while in the background the
// line reads the right length at once, and a thread opened in the middle of a long silence shows it straight away.

/** How long a run may show no visible progress before the line appears. */
export const QUIET_RUN_MS = 5 * 60_000;

const MINUTE = 60_000;

/**
 * When the run last showed something new: the latest of the times given that is a real time, or null when none is. A time ahead
 * of `now` (another machine's clock running fast) counts as now, so the line never claims less than nothing.
 */
export function lastProgressAt(times: Iterable<number | null | undefined>, now: number): number | null {
  let latest: number | null = null;
  for (const time of times) {
    if (typeof time !== "number" || !Number.isFinite(time) || time <= 0) continue;
    const at = Math.min(time, now);
    if (latest === null || at > latest) latest = at;
  }
  return latest;
}

/** Whole minutes the run has been quiet, from the threshold on; null while it is not (or nothing says since when). */
export function quietMinutes(since: number | null | undefined, now: number, threshold = QUIET_RUN_MS): number | null {
  if (typeof since !== "number" || !Number.isFinite(since) || !Number.isFinite(now)) return null;
  const quiet = now - since;
  return quiet >= threshold ? Math.floor(quiet / MINUTE) : null;
}

/** "已 5 分钟没有新的输出", "已 1 小时 12 分钟没有新的输出"; empty while the run is not quiet. */
export function quietRunText(since: number | null | undefined, now: number, threshold = QUIET_RUN_MS): string {
  const minutes = quietMinutes(since, now, threshold);
  if (minutes === null) return "";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const length = hours === 0 ? `${minutes} 分钟` : rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分钟`;
  return `已 ${length}没有新的输出`;
}
