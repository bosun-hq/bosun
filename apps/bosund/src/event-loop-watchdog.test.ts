import { expect, test } from "bun:test";
import {
  DEFAULT_RSS_SAMPLE_INTERVAL_MS, DEFAULT_RSS_WARN_BYTES, startEventLoopWatchdog,
} from "./event-loop-watchdog.ts";

test("event-loop watchdog samples RSS, logs warning, triggers non-blocking GC & callback, and respects cooldown", async () => {
  expect(DEFAULT_RSS_WARN_BYTES).toBe(512 * 1024 * 1024);
  expect(DEFAULT_RSS_SAMPLE_INTERVAL_MS).toBe(30_000);

  const logs: string[] = [];
  const callbacks: Array<{ rssBytes: number; thresholdBytes: number }> = [];
  let gcCalls = 0;
  let rss = 100 * 1024 * 1024;
  let clock = 1_700_000_000_000;

  const stop = startEventLoopWatchdog(4_000, {
    rssSampleIntervalMs: 20,
    rssWarnBytes: 256 * 1024 * 1024,
    rssWarnCooldownMs: 5_000,
    readRssBytes: () => rss,
    now: () => clock,
    log: line => logs.push(line),
    triggerGc: () => { gcCalls++; },
    onHighMemory: sample => {
      callbacks.push(sample);
      if (callbacks.length === 1) throw new Error("callback failure must not disrupt watchdog");
    },
  });

  try {
    // Below threshold: silent, no GC.
    await Bun.sleep(60);
    expect(logs).toEqual([]);
    expect(gcCalls).toBe(0);
    expect(callbacks).toEqual([]);

    // Cross threshold: warns once, triggers non-blocking GC, invokes callback, and holds during cooldown.
    rss = 600 * 1024 * 1024;
    await Bun.sleep(70);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/high memory usage rss_mb=600 threshold_mb=256$/);
    expect(gcCalls).toBe(1);
    expect(callbacks).toEqual([{ rssBytes: 600 * 1024 * 1024, thresholdBytes: 256 * 1024 * 1024 }]);

    // After cooldown expires, fires again.
    clock += 6_000;
    await Bun.sleep(60);
    expect(logs).toHaveLength(2);
    expect(gcCalls).toBe(2);
    expect(callbacks).toHaveLength(2);
  } finally {
    stop();
  }

  // After stop(), no further samples or callbacks fire.
  clock += 60_000;
  await Bun.sleep(60);
  expect(logs).toHaveLength(2);
  expect(gcCalls).toBe(2);
});
