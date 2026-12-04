// A live thread that hit a usage limit, drawn from the signed records bosund writes (§5.7): the failed
// `run`, the `limit` record and the `usage_limited` notice. The run becomes the board's one-line notice, the
// `limit` record the thread's pause (the strip), and neither shows as a generic row.
//   nsh test LiveLimitRecords.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { limitNoticeLine, type LimitNoticeItem, threadPause } from "./src/data/limits";
import { summarize, timelineItem } from "./src/data/record-view";

const RESET = new Date(2026, 10, 27, 18, 0).getTime();
const PAUSED_AT = new Date(2026, 10, 27, 16, 19).getTime();
const NOW = PAUSED_AT + 60_000;

const record = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"], ts = PAUSED_AT, run?: string): RecordBody =>
  ({ item, kind, data, status, ts, ...(run && { run }) });

/** What the daemon writes for a Claude five-hour limit: the failed run, the waiting `limit`, the notice. */
const paused = (resetAt: number | null, autoResume: boolean) => {
  const window = { kind: "five_hour", bucket: "five_hour" };
  const failure = { class: "usage_limit", retryable: true, message: "You've hit your limit · resets 6pm", window, account: "acct_7f2c", resetAt };
  return {
    run: record("run", "run_7", { trigger: "user", startedAt: PAUSED_AT - 90_000, endedAt: PAUSED_AT, failure }, "failed", PAUSED_AT, "run_7"),
    limit: record("limit", "itm_limit", {
      pauseId: "pause_n8rg", account: "acct_7f2c", window, resetAt, autoResume,
      resumeAt: autoResume ? resetAt! + 42_000 : null, postponed: 0,
    }, "waiting", PAUSED_AT, "run_7"),
    notice: record("notice", "ntc_1", { level: "warning", code: "usage_limited", text: "A thread paused at its usage limit" }, "completed", PAUSED_AT, "run_7"),
  };
};

const noticeOf = (body: RecordBody): LimitNoticeItem => {
  const item = timelineItem(body);
  if (item?.kind !== "limit_notice") throw new Error("not a limit notice");
  return item;
};

test("a failed usage_limit run is the paused notice, with the reset time the provider gave", () => {
  const { run, limit } = paused(RESET, false);
  const item = noticeOf(run);
  expect(item).toMatchObject({
    id: "run_7", run: "run_7", at: PAUSED_AT,
    failure: { class: "usage_limit", window: "five_hour", account: "acct_7f2c", resetAt: RESET, raw: "You've hit your limit · resets 6pm" },
  });
  const live = threadPause(limit);
  expect(limitNoticeLine(item, "Claude Code", live, NOW)).toBe("16:19 因 Claude 用量上限暂停 · 18:00 重置");
  // Scheduled: the line says when it continues by itself.
  const scheduled = threadPause(paused(RESET, true).limit);
  expect(limitNoticeLine(item, "Claude Code", scheduled, NOW)).toBe("16:19 因 Claude 用量上限暂停 · 已排定 18:00 自动继续");
});

test("with no reset time the notice says so and that nothing continues by itself", () => {
  const { run, limit } = paused(null, false);
  const item = noticeOf(run);
  expect(item.failure.resetAt).toBeNull();
  expect(limitNoticeLine(item, "Claude Code", threadPause(limit), NOW)).toBe("16:19 因 Claude 用量上限暂停 · 重置时间未知，不会自动继续");
  // Once the pause is over (no live `limit`), the record alone still tells why the reply stopped.
  expect(limitNoticeLine(item, "Claude Code", undefined, NOW)).toBe("16:19 因 Claude 用量上限暂停 · 重置时间未知，不会自动继续");
});

test("the limit record and the usage_limited notice are no generic rows", () => {
  const { limit, notice } = paused(RESET, false);
  expect(timelineItem(limit)).toBeUndefined();
  expect(timelineItem(notice)).toBeUndefined();
});

test("other runs and other failures keep their old projection", () => {
  const ok = record("run", "run_8", { trigger: "user", startedAt: 1, endedAt: 2 }, "completed", 2, "run_8");
  expect(timelineItem(ok)).toBeUndefined();
  const running = record("run", "run_9", { trigger: "user", startedAt: 1 }, "running", 2, "run_9");
  expect(timelineItem(running)).toBeUndefined();
  const failed = record("run", "run_10", { trigger: "user", startedAt: 1, endedAt: 2,
    failure: { class: "provider_error", retryable: true, message: "500" } }, "failed", 2, "run_10");
  expect(timelineItem(failed)).toBeUndefined();
  // A usage_limit failure missing a required field is not drawn as a pause.
  const bad = record("run", "run_11", { failure: { class: "usage_limit", retryable: true, message: "x" } }, "failed", 2, "run_11");
  expect(timelineItem(bad)).toBeUndefined();
});

test("the continue run's notice is the divider between the paused and the continued reply", () => {
  const resumed = record("notice", "ntc_2", { level: "warning", code: "limit_resumed", text: "Continued the paused run" }, "completed", RESET + 42_000, "run_8");
  expect(timelineItem(resumed)).toMatchObject({ kind: "limit_divider", id: "ntc_2", at: RESET + 42_000 });
});

test("the thread summary carries the pause from the same records", () => {
  const { run, limit, notice } = paused(RESET, true);
  const header = record("thread", "itm_thread", { title: "Fix signature check", runtime: "claude" }, "completed", PAUSED_AT - 100_000);
  expect(summarize("thr_live", "mac", [header, run, limit, notice]).usagePause).toMatchObject({
    run: "run_7", pauseId: "pause_n8rg", window: "five_hour", resetAt: RESET, autoResume: true, resumeAt: RESET + 42_000,
  });
  const unknown = paused(null, false);
  expect(summarize("thr_live", "mac", [header, unknown.run, unknown.limit, unknown.notice]).usagePause).toMatchObject({
    run: "run_7", resetAt: null, autoResume: false,
  });
});
