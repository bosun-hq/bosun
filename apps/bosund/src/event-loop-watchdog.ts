export const WATCHDOG_CHECK_ARG = "__check-event-loop-watchdog";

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

/** Sample the daemon heartbeat on a separate thread. */
export function startEventLoopWatchdog(thresholdMs = 4_000): () => void {
  const unavailable = () => console.log(`${new Date().toISOString()} event loop watchdog unavailable`);
  try {
    const { worker, heartbeat, stop } = launchWatchdog(thresholdMs);
    activeWatchdog = { heartbeat, thresholdMs };
    const finish = () => {
      if (activeWatchdog?.heartbeat === heartbeat) activeWatchdog = undefined;
      stop();
    };
    worker.addEventListener("error", () => { finish(); unavailable(); }, { once: true });
    return finish;
  } catch {
    unavailable();
    return () => {};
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
