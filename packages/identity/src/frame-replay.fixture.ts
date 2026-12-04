import { FRAME_BOOT_LIMIT, FRAME_FRESHNESS_MS, FRAME_FUTURE_MS } from "@bosun/protocol";
import type { AcceptFrame } from "./records.ts";

/** In-memory stand-in for the native replay store in tests without SQLCipher. */
export function testFrameReplayStore(): AcceptFrame {
  let floor = 0;
  const streams = new Map<string, Map<string, { n: number; at: number }>>();
  return ({ thread, author, boot, n, at, now }) => {
    floor = Math.max(floor, now);
    const stream = JSON.stringify([thread, author]);
    const boots = streams.get(stream) ?? new Map();
    for (const [id, high] of boots) if (floor - high.at > FRAME_FRESHNESS_MS) boots.delete(id);
    if (floor - at > FRAME_FRESHNESS_MS || at - floor > FRAME_FUTURE_MS) return "stale_frame";
    const high = boots.get(boot);
    if (high && (n <= high.n || at < high.at)) return "replay";
    if (!high && boots.size >= FRAME_BOOT_LIMIT) return "too_many_boots";
    boots.set(boot, { n, at });
    streams.set(stream, boots);
    return "accepted";
  };
}
