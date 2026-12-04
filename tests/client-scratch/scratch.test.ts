// Pure rules of the scratch-directory settings (#586, §5.2.1 and §5.2.2). The module has no UI imports and apps/client is
// ignored by `bun test` (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import {
  canRetryRemoval, isLowerBound, countUnchanged, mergeScratchRows, needsRefresh, refreshDelay, SCRATCH_REFRESH_LIMIT, parseScratchDirectories, refreshesList, removalDeadline, SCRATCH_BYTE_LIMIT,
  SCRATCH_DEADLINE_MAX_MS, SCRATCH_DEADLINE_MS, SCRATCH_LIST_MAX, scratchAction, scratchListBody, scratchRemoveBody,
  scratchRemoveFailure, scratchRemoveMessages, scratchSizeText, scratchStateLabels, type ScratchDirectory,
} from "../../apps/client/src/data/scratch";

describe("size", () => {
  test("the lower bound limit is the 1 GiB budget of §5.2.1", () => {
    expect(SCRATCH_BYTE_LIMIT).toBe(1_073_741_824);
  });

  test("a measured size is plain, the limit and above are a lower bound, null is a dash", () => {
    expect(scratchSizeText(0)).toBe("0 KB");
    expect(scratchSizeText(10)).toBe("< 1 KB");
    expect(scratchSizeText(2048)).toBe("2 KB");
    expect(scratchSizeText(5 * 1024 ** 2 + 300_000)).toBe("5.3 MB");
    expect(scratchSizeText(64 * 1024 ** 2)).toBe("64 MB");
    expect(scratchSizeText(SCRATCH_BYTE_LIMIT)).toBe("≥ 1 GB");
    expect(scratchSizeText(SCRATCH_BYTE_LIMIT + 5)).toBe("≥ 1 GB");
    expect(scratchSizeText(null)).toBe("—");
  });

  test("a size just under the limit never reads as the limit", () => {
    expect(scratchSizeText(SCRATCH_BYTE_LIMIT - 1)).toBe("1023 MB");
    expect(isLowerBound(SCRATCH_BYTE_LIMIT - 1)).toBe(false);
    expect(isLowerBound(SCRATCH_BYTE_LIMIT)).toBe(true);
    expect(isLowerBound(null)).toBe(false);
  });
});

describe("state", () => {
  test("labels", () => {
    expect(scratchStateLabels).toEqual({ busy: "忙碌", removing: "移除中" });
  });

  test("busy never offers removal, idle does, removing resumes, a running local removal blocks all", () => {
    expect(scratchAction("idle", false)).toMatchObject({ kind: "remove" });
    expect(scratchAction("busy", false)).toMatchObject({ kind: "none" });
    expect(scratchAction("removing", false)).toMatchObject({ kind: "resume" });
    for (const state of ["idle", "busy", "removing"] as const) expect(scratchAction(state, true).kind).toBe("none");
  });

  test("only a removing row makes the page ask again", () => {
    const row = (state: ScratchDirectory["state"]): ScratchDirectory => ({ thread: "thr_a", bytes: 0, state });
    expect(needsRefresh(null)).toBe(false);
    expect(needsRefresh([row("idle"), row("busy")])).toBe(false);
    expect(needsRefresh([row("idle"), row("removing")])).toBe(true);
  });
});

describe("re-reading", () => {
  const a: ScratchDirectory = { thread: "thr_a", bytes: 1, state: "idle" };
  const b: ScratchDirectory = { thread: "thr_b", bytes: 2, state: "removing" };

  test("an unchanged answer keeps the very same rows, so open menus and dialogs stay put", () => {
    const prev = [a, b];
    expect(mergeScratchRows(prev, [{ ...a }, { ...b }])).toBe(prev);
  });

  test("only changed or new rows are replaced, a vanished row is dropped", () => {
    const changed = { ...b, state: "idle" as const };
    const merged = mergeScratchRows([a, b], [{ ...a }, changed]);
    expect(merged[0]).toBe(a);
    expect(merged[1]).toBe(changed);
    expect(mergeScratchRows([a, b], [{ ...a }])).toEqual([a]);
    expect(mergeScratchRows(null, [a])).toEqual([a]);
  });
});

describe("deadline", () => {
  test("is an integer, in the future, and inside the writer's 300 000 ms window", () => {
    expect(SCRATCH_DEADLINE_MS).toBeLessThan(SCRATCH_DEADLINE_MAX_MS);
    expect(SCRATCH_DEADLINE_MS).toBeGreaterThan(0);
    expect(removalDeadline(1_800_000_000_000)).toBe(1_800_000_000_000 + SCRATCH_DEADLINE_MS);
    expect(Number.isInteger(removalDeadline(1_800_000_000_000.7))).toBe(true);
  });

  test("every body gets the deadline of its own send time", () => {
    const a = scratchRemoveBody("thr_a", 1_000);
    const b = scratchRemoveBody("thr_a", 500_000);
    expect(b.expiresAt - a.expiresAt).toBe(499_000);
    expect(a).toEqual({ op: "scratch_remove", thread: "thr_a", expiresAt: 1_000 + SCRATCH_DEADLINE_MS });
  });
});

describe("closed bodies", () => {
  test("list has no fields and remove has exactly thread and expiresAt", () => {
    expect(scratchListBody()).toEqual({ op: "scratch_list" });
    expect(Object.keys(scratchRemoveBody("thr_a", 1)).sort()).toEqual(["expiresAt", "op", "thread"]);
  });

  test("a path or malformed thread is refused before anything is built", () => {
    for (const thread of ["/var/x", "../thr", "a b", "", "x".repeat(129)]) {
      expect(() => scratchRemoveBody(thread, 1)).toThrow();
    }
    expect(() => scratchRemoveBody(undefined as never, 1)).toThrow();
  });
});

describe("list result", () => {
  const good = { thread: "thr_a", bytes: 10, state: "idle" };

  test("reads the closed entries", () => {
    expect(parseScratchDirectories([good, { thread: "thr_b", bytes: null, state: "busy" }])).toEqual([good, { thread: "thr_b", bytes: null, state: "busy" }]);
    expect(parseScratchDirectories([])).toEqual([]);
  });

  test("refuses anything outside the closed shape", () => {
    const bad: unknown[] = [
      undefined, null, {}, "x", [null], [[]], [{ ...good, path: "/x" }], [{ thread: "thr_a", bytes: 1 }],
      [{ ...good, bytes: -1 }], [{ ...good, bytes: 1.5 }], [{ ...good, bytes: "1" }], [{ ...good, bytes: Infinity }],
      [{ ...good, state: "gone" }], [{ ...good, thread: "/x" }], [{ ...good, thread: 3 }], [good, good],
      Array.from({ length: SCRATCH_LIST_MAX + 1 }, (_, n) => ({ ...good, thread: `thr_${n}` })),
    ];
    for (const value of bad) expect(() => parseScratchDirectories(value)).toThrow();
  });

  test("accepts the 64 entries a writer may keep", () => {
    expect(parseScratchDirectories(Array.from({ length: SCRATCH_LIST_MAX }, (_, n) => ({ ...good, thread: `thr_${n}` })))).toHaveLength(64);
  });
});

describe("outcomes", () => {
  const rejected = (reason: string) => ({ result: { outcome: "rejected", reason } });

  test("every writer rejection of §5.2.2 maps to its own outcome", () => {
    expect(scratchRemoveFailure(rejected("busy"))).toEqual({ kind: "busy" });
    expect(scratchRemoveFailure(rejected("unavailable"))).toEqual({ kind: "unavailable" });
    expect(scratchRemoveFailure(rejected("unknown_thread"))).toEqual({ kind: "unknown_thread" });
    expect(scratchRemoveFailure(rejected("not_target"))).toEqual({ kind: "not_target" });
    expect(scratchRemoveFailure(rejected("expired"))).toEqual({ kind: "expired" });
    expect(scratchRemoveFailure(rejected("unsupported_op"))).toEqual({ kind: "unsupported" });
    expect(scratchRemoveFailure(rejected("invalid"))).toEqual({ kind: "invalid" });
    expect(scratchRemoveFailure(rejected("internal_error"))).toEqual({ kind: "failed" });
  });

  test("an indeterminate result, a local timeout, a closed client and an unreadable reply are unknown once the command was signed", () => {
    expect(scratchRemoveFailure({ result: { outcome: "indeterminate", reason: "delivery_unknown" } })).toEqual({ kind: "unknown" });
    expect(scratchRemoveFailure({ code: "expired" })).toEqual({ kind: "unknown" });
    expect(scratchRemoveFailure({ code: "closed" })).toEqual({ kind: "unknown" });
    expect(scratchRemoveFailure({ code: "invalid" })).toEqual({ kind: "unknown" });
    expect(scratchRemoveFailure(new Error("boom"))).toEqual({ kind: "unknown" });
    expect(scratchRemoveFailure(undefined)).toEqual({ kind: "unknown" });
  });

  test("before signing, nothing was sent; a fork and a device list still catching up are told apart", () => {
    expect(scratchRemoveFailure({ code: "fork" }, false)).toEqual({ kind: "paused" });
    expect(scratchRemoveFailure({ code: "list_behind" }, false)).toEqual({ kind: "behind" });
    expect(scratchRemoveFailure({ code: "closed" }, false)).toEqual({ kind: "not_sent" });
    expect(scratchRemoveFailure(new Error("boom"), false)).toEqual({ kind: "not_sent" });
  });

  test("a command the connection or relay refused never left", () => {
    expect(scratchRemoveFailure({ code: "not_sent" })).toEqual({ kind: "not_sent" });
  });

  test("retry is offered only where a new signed command can change the answer, and every failure has words", () => {
    for (const kind of ["busy", "unavailable", "expired", "unknown", "not_sent", "behind", "invalid", "failed"] as const) expect(canRetryRemoval(kind)).toBe(true);
    for (const kind of ["unknown_thread", "not_target", "unsupported", "paused"] as const) expect(canRetryRemoval(kind)).toBe(false);
    for (const kind of Object.keys(scratchRemoveMessages)) expect(scratchRemoveMessages[kind as keyof typeof scratchRemoveMessages].length).toBeGreaterThan(0);
  });

  test("no message claims files are untouched: a removal can resume a fence, and unknown_thread says no more than the writer did", () => {
    for (const message of Object.values(scratchRemoveMessages)) expect(message).not.toContain("没有移除任何文件");
    expect(scratchRemoveMessages.busy).toContain("命令没有执行");
    expect(scratchRemoveMessages.unavailable).toContain("命令没有执行");
    expect(scratchRemoveMessages.expired).toContain("命令没有执行");
    expect(scratchRemoveMessages.unknown_thread).toBe("这台机器没有找到这个临时目录。");
    expect(scratchRemoveMessages.invalid).toContain("时钟");
  });

  test("the list is re-read when the machine's state differs from the row", () => {
    for (const kind of ["removed", "unknown_thread", "unknown", "busy"] as const) expect(refreshesList(kind)).toBe(true);
    for (const kind of ["not_target", "unsupported", "expired", "not_sent"] as const) expect(refreshesList(kind)).toBe(false);
  });
});

describe("follow-up reads", () => {
  test("back off from 4 s to 60 s and then stop", () => {
    expect([0, 1, 2, 3, 4, 5, 11].map(refreshDelay)).toEqual([4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    expect(refreshDelay(SCRATCH_REFRESH_LIMIT - 1)).toBe(60_000);
    expect(refreshDelay(SCRATCH_REFRESH_LIMIT)).toBeNull();
    expect(refreshDelay(500)).toBeNull();
  });

  test("failed reads count toward the stop, so a failing list is not asked every few seconds forever", () => {
    let unchanged = 0;
    let reads = 0;
    // Every read fails: none changes the rows.
    while (refreshDelay(unchanged) !== null) {
      reads += 1;
      unchanged = countUnchanged(unchanged, false);
    }
    expect(reads).toBe(SCRATCH_REFRESH_LIMIT);
    // A read that changed the rows starts the count over.
    expect(countUnchanged(7, true)).toBe(0);
    expect(countUnchanged(7, false)).toBe(8);
  });

  test("the whole run of follow-up reads is bounded", () => {
    let total = 0;
    for (let unchanged = 0; refreshDelay(unchanged) !== null; unchanged++) total += refreshDelay(unchanged)!;
    expect(total).toBeLessThan(15 * 60_000);
  });
});
