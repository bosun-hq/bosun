import { writeSync } from "node:fs";

type Configuration = { heartbeat: Int32Array; thresholdMs: number; period: number; phases: readonly string[] };

function log(message: string): void {
  // Write from the worker so diagnostics do not wait for the stalled loop.
  try { writeSync(1, `${new Date().toISOString()} ${message}\n`); }
  catch { /* The daemon's log stream may be gone. */ }
}

self.addEventListener("message", ({ data }: MessageEvent<Configuration>) => {
  const { heartbeat, thresholdMs, period, phases } = data;
  let previous = Atomics.load(heartbeat, 0);
  let changedAt = performance.now();
  let reported = false;
  let ready = false;
  setInterval(() => {
    const value = Atomics.load(heartbeat, 0);
    const now = performance.now();
    if (value !== previous) {
      if (!ready) {
        ready = true;
        self.postMessage("ready");
      }
      if (reported) log(`main event loop recovered duration_ms=${Math.round(now - changedAt)}`);
      previous = value;
      changedAt = now;
      reported = false;
    } else if (!reported && now - changedAt >= thresholdMs) {
      reported = true;
      const phase = phases[Atomics.load(heartbeat, 1)] ?? "unobserved";
      log(`main event loop stalled threshold_ms=${thresholdMs} phase=${phase}`);
    }
  }, period);
}, { once: true });
