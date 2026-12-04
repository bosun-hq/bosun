import { describe, expect, test } from "bun:test";
import { relayRetryDelay } from "../../apps/client/src/net/relay-backoff.ts";
import {
  devicePageEnd, type RelayMessage, type RelayRecord, ThreadPages, ZERO_HASH,
} from "../../apps/client/src/net/relay-pages.ts";

const thread = "thr_test";
const hash = "B".repeat(42) + "A";
const cursor = (epoch = 0, seq = 0, headHash = ZERO_HASH) => ({ epoch, seq, headHash });
const rec = (epoch: number, seq: number, prev: string): RelayRecord => ({ v: 0, t: "rec", thread, epoch, seq, prev });
const page = (fields: Record<string, unknown>): RelayMessage => ({ v: 0, t: "page_end", thread, ...fields });

describe("client relay retry", () => {
  test("backs off on 1013 across short sessions and caps the jittered delay", () => {
    expect([0, 1, 2, 3, 10].map(n => relayRetryDelay(n, 1013, 1, 100, 800))).toEqual([100, 200, 400, 800, 800]);
    expect(relayRetryDelay(0, 1013, 0)).toBe(500);
    expect(relayRetryDelay(4, 1006, 0)).toBe(4_000);
    expect(relayRetryDelay(0, 4401, 1)).toBe(60_000);
  });
});

describe("client relay paging", () => {
  test("tracks a short, pressured page and a subsequent empty page at a closed epoch", () => {
    const pages = new ThreadPages(thread, cursor());
    const one = rec(0, 1, ZERO_HASH);
    expect(pages.accept(one)).toBe(true);
    pages.applied(one, cursor(0, 1, hash));
    const head = { epoch: 1, seq: 1, hash: ZERO_HASH };
    pages.end(page({ epoch: 0, after: 0, count: 1, more: true, head }));
    expect(pages.live).toBe(false);
    pages.end(page({ epoch: 0, after: 1, count: 0, more: true, head }));
    const snapshot = rec(1, 1, hash);
    expect(pages.accept(snapshot)).toBe(true);
    pages.applied(snapshot, cursor(1, 1));
    pages.end(page({ epoch: 1, after: 0, count: 1, more: false, head }));
    expect(pages.live).toBe(true);
    expect(pages.accept(snapshot)).toBe(false);
    expect(() => pages.accept(rec(1, 3, ZERO_HASH))).toThrow("record_gap");
    expect(pages.accept(rec(1, 2, ZERO_HASH))).toBe(true);
  });

  test("detects missing records, wrong counts, head rollback, and a same-sequence fork", () => {
    const pages = new ThreadPages(thread, cursor(0, 1, hash));
    expect(() => pages.accept(rec(0, 3, hash))).toThrow("record_gap");
    expect(() => pages.accept(rec(0, 2, ZERO_HASH))).toThrow("chain_break");
    const end = { epoch: 0, after: 1, count: 0, more: false };
    expect(() => pages.end(page({ ...end, count: 1, head: null }))).toThrow("invalid_message");
    expect(() => pages.end(page({ ...end, head: null }))).toThrow("chain_break");
    expect(() => pages.end(page({ ...end, head: { epoch: 0, seq: 1, hash: ZERO_HASH } }))).toThrow("chain_break");
  });

  test("follows device next after a short page and accepts pressure at the current head", () => {
    const end = (fields: Record<string, unknown>): RelayMessage =>
      ({ v: 0, t: "devs_end", after: 1, count: 1, next: 2, more: true, head: { seq: 2, hash }, ...fields });
    expect(devicePageEnd(end({}), 1, 1)).toEqual({ next: 2, more: true, head: { seq: 2, hash } });
    expect(devicePageEnd(end({ after: 2, count: 0, more: false }), 2, 0).more).toBe(false);
    expect(devicePageEnd(end({ after: 2, count: 0, more: false, head: null }), 2, 0).head).toBeNull();
    expect(() => devicePageEnd(end({ next: 3 }), 1, 1)).toThrow("invalid_message");
    expect(() => devicePageEnd(end({ count: 0, next: 1 }), 1, 0)).toThrow("invalid_message");
  });
});
