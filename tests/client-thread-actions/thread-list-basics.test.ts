// Pure rules behind rename, pin and the unread dot of the thread list: the menu entries, the §6 title bound, and the read
// position (`readUpTo`) that drives 新结果. The modules have no UI imports; apps/client is ignored by `bun test`, so this
// file lives here.
import { describe, expect, test } from "bun:test";
import {
  pinnedTarget, shouldSendPin, threadMenuEntries, threadMenuProgress, TITLE_MAX, TITLE_TOO_LONG, titleCounter, titleEdit, titleLength,
} from "../../apps/client/src/data/thread-actions";
import { hasNewResult, markerPosition, readEdit, seesLatest } from "../../apps/client/src/data/read-position";
import { threadActivity } from "../../apps/client/src/data/sidebar-rows";

describe("rename and pin entries", () => {
  const on = { archived: false, canArchive: true, canDelete: false, connected: true };

  test("rename and pin come before archive, and pin says which way it goes", () => {
    expect(threadMenuEntries({ ...on, canRename: true, canPin: true }).map(entry => entry.label)).toEqual(["重命名", "置顶", "归档"]);
    expect(threadMenuEntries({ ...on, canRename: true, canPin: true, pinned: true }).map(entry => entry.id)).toEqual(["rename", "unpin", "archive"]);
  });

  test("a thread that cannot take the edit has no entry for it", () => {
    expect(threadMenuEntries({ ...on, canRename: false, canPin: false }).map(entry => entry.id)).toEqual(["archive"]);
    expect(threadMenuEntries({ ...on, canArchive: false })).toEqual([]);
  });

  test("a disconnected client keeps rename and pin but disables them, like archive", () => {
    const entries = threadMenuEntries({ ...on, canRename: true, canPin: true, connected: false });
    expect(entries.every(entry => entry.disabled)).toBe(true);
  });

  test("pin targets and progress words", () => {
    expect(pinnedTarget("pin")).toBe(true);
    expect(pinnedTarget("unpin")).toBe(false);
    expect(threadMenuProgress("pin")).toBe("正在置顶…");
    expect(threadMenuProgress("unpin")).toBe("正在取消置顶…");
    expect(threadMenuProgress("rename")).toBe("正在重命名…");
  });

  test("one pin edit at a time, none for the value already shown", () => {
    expect(shouldSendPin({ current: undefined, target: true, busy: false })).toBe(true);
    expect(shouldSendPin({ current: true, target: true, busy: false })).toBe(false);
    expect(shouldSendPin({ current: false, target: true, busy: true })).toBe(false);
  });
});

describe("title", () => {
  test("trimmed, never empty", () => {
    expect(titleEdit("  支付回调  ", "旧标题")).toEqual({ ok: true, title: "支付回调" });
    expect(titleEdit("   ", "旧标题")).toEqual({ ok: false, reason: "empty" });
  });

  test("an unchanged title sends nothing", () => {
    expect(titleEdit(" 旧标题", "旧标题")).toEqual({ ok: false, reason: "unchanged" });
    expect(titleEdit("旧标题")).toEqual({ ok: true, title: "旧标题" });
  });

  test("at most 200 Unicode code points, counted as code points (an emoji is one)", () => {
    const emoji = "😀".repeat(TITLE_MAX);
    expect(emoji.length).toBe(400);
    expect(titleLength(emoji)).toBe(200);
    expect(titleEdit(emoji, "")).toEqual({ ok: true, title: emoji });
    expect(titleEdit(`${emoji}a`, "")).toEqual({ ok: false, reason: "too_long" });
    expect(titleEdit(`  ${"字".repeat(200)}  `, "").ok).toBe(true);
    expect(TITLE_TOO_LONG).toBe("标题最多 200 个字");
  });

  test("the counter appears only near the limit", () => {
    expect(titleCounter("短标题")).toBeUndefined();
    expect(titleCounter("字".repeat(181))).toBe("181 / 200");
    expect(titleCounter("字".repeat(201))).toBe("201 / 200");
  });
});

describe("new result from the read position", () => {
  const base = { resultAt: { epoch: 1, seq: 42 }, readUpTo: { epoch: 1, seq: 40 }, open: false, imported: false, readOnly: false };

  test("a result past the read position is new", () => {
    expect(hasNewResult(base)).toBe(true);
    expect(hasNewResult({ ...base, readUpTo: { epoch: 1, seq: 42 } })).toBe(false);
    expect(hasNewResult({ ...base, readUpTo: { epoch: 2, seq: 1 } })).toBe(false);
    expect(hasNewResult({ ...base, resultAt: { epoch: 2, seq: 1 }, readUpTo: { epoch: 1, seq: 900 } })).toBe(true);
  });

  test("never read anywhere: the latest result is new; no result: nothing is", () => {
    expect(hasNewResult({ ...base, readUpTo: undefined })).toBe(true);
    expect(hasNewResult({ ...base, resultAt: undefined, readUpTo: undefined })).toBe(false);
  });

  test("a never-read thread is new only for a change after this device began tracking", () => {
    const never = { ...base, readUpTo: undefined, since: 1_000 };
    expect(hasNewResult({ ...never, updatedAt: 999 })).toBe(false);
    expect(hasNewResult({ ...never, updatedAt: 1_000 })).toBe(false);
    expect(hasNewResult({ ...never, updatedAt: 1_001 })).toBe(true);
    expect(hasNewResult({ ...never, since: Number.POSITIVE_INFINITY, updatedAt: 5_000 })).toBe(false);
    // A read position decides on its own, whatever the tracking time.
    expect(hasNewResult({ ...base, since: 9_999, updatedAt: 1, resultAt: { epoch: 1, seq: 43 }, readUpTo: { epoch: 1, seq: 42 } })).toBe(true);
  });

  test("the open thread, imported history and a read-only thread never show it", () => {
    expect(hasNewResult({ ...base, open: true })).toBe(false);
    expect(hasNewResult({ ...base, imported: true })).toBe(false);
    expect(hasNewResult({ ...base, readOnly: true })).toBe(false);
  });

  test("running and waiting keep priority over a new result", () => {
    expect(threadActivity({ badge: "new_result", waiting: [] })).toBe("new");
    expect(threadActivity({ badge: "running", waiting: [] })).toBe("running");
    expect(threadActivity({ badge: "new_result", waiting: ["approval"] })).toBe("waiting");
  });
});

describe("writing the read position", () => {
  const result = { epoch: 1, seq: 42 };

  test("only once the latest result is seen", () => {
    expect(readEdit({ seen: false, resultAt: result, readUpTo: undefined, sent: undefined })).toBeNull();
    expect(readEdit({ seen: true, resultAt: undefined, readUpTo: undefined, sent: undefined })).toBeNull();
    expect(readEdit({ seen: true, resultAt: result, readUpTo: undefined, sent: undefined })).toEqual(result);
  });

  test("one edit per new position: nothing again for what was already sent or what the account already shows", () => {
    expect(readEdit({ seen: true, resultAt: result, readUpTo: undefined, sent: result })).toBeNull();
    expect(readEdit({ seen: true, resultAt: result, readUpTo: result, sent: undefined })).toBeNull();
    expect(readEdit({ seen: true, resultAt: { epoch: 1, seq: 50 }, readUpTo: result, sent: result })).toEqual({ epoch: 1, seq: 50 });
  });

  test("never backwards", () => {
    expect(readEdit({ seen: true, resultAt: result, readUpTo: { epoch: 1, seq: 60 }, sent: undefined })).toBeNull();
    expect(readEdit({ seen: true, resultAt: result, readUpTo: undefined, sent: { epoch: 2, seq: 1 } })).toBeNull();
  });

  test("the edit carries only epoch and seq", () => {
    expect(readEdit({ seen: true, resultAt: { epoch: 1, seq: 42, itemId: "itm_a" } as never, readUpTo: undefined, sent: undefined }))
      .toEqual({ epoch: 1, seq: 42 });
  });

  test("seen means: app in front, the thread view, loaded, nothing newer to page in, the last row in view", () => {
    const at = { active: true, threadView: true, loaded: true, hasNewer: false, lastVisible: 9, rowCount: 10 };
    expect(seesLatest(at)).toBe(true);
    expect(seesLatest({ ...at, active: false })).toBe(false);
    expect(seesLatest({ ...at, threadView: false })).toBe(false);
    expect(seesLatest({ ...at, loaded: false })).toBe(false);
    expect(seesLatest({ ...at, hasNewer: true })).toBe(false);
    expect(seesLatest({ ...at, lastVisible: 7 })).toBe(false);
    expect(seesLatest({ ...at, rowCount: 0, lastVisible: 0 })).toBe(false);
  });

  test("已读至此 stays where the thread was read to when it was opened, while something newer follows", () => {
    expect(markerPosition({ epoch: 1, seq: 40 }, result)).toEqual({ epoch: 1, seq: 40 });
    expect(markerPosition(result, result)).toBeUndefined();
    expect(markerPosition(undefined, result)).toBeUndefined();
  });
});
