export const WATCHDOG_CHECK_ARG = "__check-event-loop-watchdog";
export const DEFAULT_RSS_WARN_BYTES = 512 * 1024 * 1024;
export const DEFAULT_RSS_SAMPLE_INTERVAL_MS = 30_000;
export const DEFAULT_RSS_WARN_COOLDOWN_MS = 60_000;

export interface EventLoopWatchdogOptions {
  /** Interval between RSS checks in ms. Defaults to 30_000 (30 s). Set 0 to disable. */
  rssSampleIntervalMs?: number;
  /** RSS warning threshold in bytes. Defaults to 512 MiB. Set 0 to disable. */
  rssWarnBytes?: number;
  /** Minimum ms between consecutive high-memory warnings and GC hints. Defaults to 60_000 (60 s). */
  rssWarnCooldownMs?: number;
  /** Optional callback triggered when RSS meets or exceeds `rssWarnBytes`. */
  onHighMemory?: (sample: { rssBytes: number; thresholdBytes: number }) => void;
  /** Optional log function (defaults to console.log). */
  log?: (line: string) => void;
  /** Test seam for reading RSS bytes (defaults to `() => process.memoryUsage().rss`). */
  readRssBytes?: () => number;
  /** Test seam for non-blocking GC (defaults to `() => Bun.gc(false)` when available). */
  triggerGc?: () => void;
  /** Test seam for clock (defaults to `Date.now`). */
  now?: () => number;
}

const phases = ["unobserved", "child_spawn", "directory_stat", "usage_parse", "usage_commit"] as const;
let activeWatchdog: { heartbeat: Int32Array; thresholdMs: number } | undefined;

/** Name synchronous work only. An async wait must not mask the work actually running. */
export function watchSynchronousPhase<T>(phase: Exclude<(typeof phases)[number], "unobserved">, run: () => T): T {
  if (!activeWatchdog) return run();
  const { heartbeat, thresholdMs } = activeWatchdog;
  const start = performance.now();
  const previous = Atomics.exchange(heartbeat, 1, phases.indexOf(phase));
  try { return run(); }
  finally {
    Atomics.store(heartbeat, 1, previous);
    const duration = performance.now() - start;
    if (duration >= thresholdMs) {
      console.log(`${new Date().toISOString()} main event loop slow phase=${phase} duration_ms=${Math.round(duration)}`);
    }
  }
}

function defaultTriggerGc(): void {
  if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
    Bun.gc(false);
  }
}

function startRssMonitor(options: EventLoopWatchdogOptions): () => void {
  const intervalMs = options.rssSampleIntervalMs ?? DEFAULT_RSS_SAMPLE_INTERVAL_MS;
  const thresholdBytes = options.rssWarnBytes ?? DEFAULT_RSS_WARN_BYTES;
  if (intervalMs <= 0 || thresholdBytes <= 0) return () => {};
  const cooldownMs = Math.max(0, options.rssWarnCooldownMs ?? DEFAULT_RSS_WARN_COOLDOWN_MS);
  const log = options.log ?? (line => console.log(line));
  const readRssBytes = options.readRssBytes ?? (() => process.memoryUsage().rss);
  const triggerGc = options.triggerGc ?? defaultTriggerGc;
  const now = options.now ?? Date.now;
  let lastWarnAt = -Infinity;
  let stopped = false;

  const sample = () => {
    if (stopped) return;
    let rssBytes: number;
    try { rssBytes = readRssBytes(); }
    catch { return; }
    if (!Number.isFinite(rssBytes) || rssBytes < thresholdBytes) return;
    const at = now();
    if (at - lastWarnAt < cooldownMs) return;
    lastWarnAt = at;
    const rssMb = Math.round(rssBytes / (1024 * 1024));
    const thresholdMb = Math.round(thresholdBytes / (1024 * 1024));
    try { log(`${new Date(at).toISOString()} high memory usage rss_mb=${rssMb} threshold_mb=${thresholdMb}`); }
    catch { /* ignore log errors */ }
    try { triggerGc(); }
    catch { /* never disrupt active turns */ }
    try { options.onHighMemory?.({ rssBytes, thresholdBytes }); }
    catch { /* never disrupt active turns */ }
  };

  const timer = setInterval(sample, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

function launchWatchdog(thresholdMs: number) {
  const heartbeat = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
  const entry = import.meta.dir.startsWith("/$bunfs/") ? "./event-loop-watchdog-worker.js" : "./event-loop-watchdog-worker.ts";
  const worker = new Worker(new URL(entry, import.meta.url), { ref: false });
  const period = Math.max(10, Math.floor(thresholdMs / 8));
  try { worker.postMessage({ heartbeat, thresholdMs, period, phases }); }
  catch (error) { worker.terminate(); throw error; }
  const timer = setInterval(() => Atomics.add(heartbeat, 0, 1), period);
  timer.unref();
  return { worker, heartbeat, stop: () => { clearInterval(timer); worker.terminate(); } };
}

/** Sample the daemon heartbeat on a separate thread and periodically sample RSS on the main thread. */
export function startEventLoopWatchdog(thresholdMs = 4_000, options: EventLoopWatchdogOptions = {}): () => void {
  const unavailable = () => console.log(`${new Date().toISOString()} event loop watchdog unavailable`);
  const stopRss = startRssMonitor(options);
  try {
    const { worker, heartbeat, stop } = launchWatchdog(thresholdMs);
    activeWatchdog = { heartbeat, thresholdMs };
    const stopWorker = () => {
      if (activeWatchdog?.heartbeat === heartbeat) activeWatchdog = undefined;
      stop();
    };
    worker.addEventListener("error", () => { stopWorker(); unavailable(); }, { once: true });
    return () => {
      stopRss();
      stopWorker();
    };
  } catch {
    unavailable();
    return stopRss;
  }
}

/** Verify the compiled worker starts and observes a heartbeat without starting the daemon. */
export async function checkEventLoopWatchdog(): Promise<number> {
  const { worker, stop } = launchWatchdog(4_000);
  try {
    return await new Promise<number>(resolve => {
      const done = (code: number) => { clearTimeout(deadline); resolve(code); };
      const deadline = setTimeout(() => done(1), 5_000);
      worker.addEventListener("message", ({ data }) => done(data === "ready" ? 0 : 1), { once: true });
      worker.addEventListener("error", () => done(1), { once: true });
      worker.addEventListener("close", () => done(1), { once: true });
    });
  } finally {
    stop();
  }
}
