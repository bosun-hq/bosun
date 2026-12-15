import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppendConflictError, SqliteEventLog, jsonPayload, parseJsonPayload } from "./eventlog.ts";

let dir: string;
let log: SqliteEventLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-eventlog-"));
  log = new SqliteEventLog(join(dir, "state.db"));
});

afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

const p = (n: number) => jsonPayload({ n });

function conflict(fn: () => unknown): AppendConflictError {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppendConflictError) return error;
    throw error;
  }
  throw new Error("expected AppendConflictError");
}

test("uses WAL journal mode", () => {
  expect(log.journalMode()).toBe("wal");
  expect(log.db.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-8000);
  expect(log.db.query<{ journal_size_limit: number }, []>("PRAGMA journal_size_limit").get()?.journal_size_limit).toBe(33554432);
  expect(log.db.query<{ temp_store: number }, []>("PRAGMA temp_store").get()?.temp_store).toBe(2);
});

test("appends consecutive seqs and reports the head", () => {
  expect(log.head("thr_a")).toBeNull();
  for (let seq = 1; seq <= 3; seq++) {
    expect(log.appendRecord({ thread: "thr_a", epoch: 0, seq, payload: p(seq) })).toEqual({
      thread: "thr_a",
      epoch: 0,
      seq,
    });
  }
  expect(log.head("thr_a")).toEqual({ thread: "thr_a", epoch: 0, seq: 3 });
  expect(log.stats()).toEqual({ threads: 1, records: 3 });
});

test("rejects a first record that is not seq 1", () => {
  const err = conflict(() => log.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(2) }));
  expect(err.reason).toBe("seq_mismatch");
  expect(err.head).toBeNull();
  expect(log.stats().records).toBe(0);
});

test("rejects gaps and duplicates with the current head", () => {
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 1, payload: p(1) });
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(2) });

  const gap = conflict(() => log.appendRecord({ thread: "thr_a", epoch: 0, seq: 4, payload: p(4) }));
  expect(gap.reason).toBe("seq_mismatch");
  expect(gap.head).toEqual({ thread: "thr_a", epoch: 0, seq: 2 });

  const dup = conflict(() => log.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(99) }));
  expect(dup.reason).toBe("seq_mismatch");
  expect(parseJsonPayload(log.readRecords("thr_a")[1]!.payload)).toEqual({ n: 2 });
});

test("a new epoch starts at seq 1 and older epochs are closed", () => {
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 1, payload: p(1) });
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(2) });

  const bad = conflict(() => log.appendRecord({ thread: "thr_a", epoch: 1, seq: 3, payload: p(3) }));
  expect(bad.reason).toBe("seq_mismatch");

  log.appendRecord({ thread: "thr_a", epoch: 1, seq: 1, payload: p(10) });
  expect(log.head("thr_a")).toEqual({ thread: "thr_a", epoch: 1, seq: 1 });
  expect(log.head("thr_a", 0)).toEqual({ thread: "thr_a", epoch: 0, seq: 2 });

  const stale = conflict(() => log.appendRecord({ thread: "thr_a", epoch: 0, seq: 3, payload: p(3) }));
  expect(stale.reason).toBe("stale_epoch");
  expect(stale.head).toEqual({ thread: "thr_a", epoch: 1, seq: 1 });
});

test("threads are independent", () => {
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 1, payload: p(1) });
  log.appendRecord({ thread: "thr_b", epoch: 0, seq: 1, payload: p(1) });
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(2) });
  expect(log.listThreads().map((t) => [t.thread, t.head?.seq])).toEqual([
    ["thr_a", 2],
    ["thr_b", 1],
  ]);
});

test("reads pages after a seq, payload bytes intact", () => {
  for (let seq = 1; seq <= 5; seq++) {
    log.appendRecord({ thread: "thr_a", epoch: 0, seq, payload: new Uint8Array([seq, 0, 255]) });
  }
  const page = log.readRecords("thr_a", { afterSeq: 2, limit: 2 });
  expect(page.map((r) => r.seq)).toEqual([3, 4]);
  expect([...page[0]!.payload]).toEqual([3, 0, 255]);
  expect(log.readRecords("thr_missing")).toEqual([]);
});

test("validates input shape", () => {
  expect(() => log.appendRecord({ thread: "", epoch: 0, seq: 1, payload: p(1) })).toThrow(TypeError);
  expect(() => log.appendRecord({ thread: "t", epoch: -1, seq: 1, payload: p(1) })).toThrow(TypeError);
  expect(() => log.appendRecord({ thread: "t", epoch: 0, seq: 0, payload: p(1) })).toThrow(TypeError);
  expect(() => log.appendRecord({ thread: "t", epoch: 0, seq: 1.5, payload: p(1) })).toThrow(TypeError);
});

test("persists across reopen", () => {
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 1, payload: p(1) });
  log.close();
  log = new SqliteEventLog(join(dir, "state.db"));
  expect(log.head("thr_a")).toEqual({ thread: "thr_a", epoch: 0, seq: 1 });
  log.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(2) });
  expect(log.stats().records).toBe(2);
});

test("two connections cannot both append the same seq", () => {
  const other = new SqliteEventLog(join(dir, "state.db"));
  try {
    log.appendRecord({ thread: "thr_a", epoch: 0, seq: 1, payload: p(1) });
    expect(() => other.appendRecord({ thread: "thr_a", epoch: 0, seq: 1, payload: p(1) })).toThrow(
      AppendConflictError,
    );
    other.appendRecord({ thread: "thr_a", epoch: 0, seq: 2, payload: p(2) });
    expect(log.head("thr_a")?.seq).toBe(2);
  } finally {
    other.close();
  }
});
