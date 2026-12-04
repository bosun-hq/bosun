import { expect, test } from "bun:test";
import { fullDateTimeText, messageTimeParts } from "../../apps/client/src/data/reset-time";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { messageQuoteLabel } from "../../apps/client/src/data/messageText";
import type { RecordBody } from "@bosun/protocol";

const TOKYO = "Asia/Tokyo";
const tokyo = (year: number, month: number, day: number, hour: number, minute: number, second = 0) =>
  Date.UTC(year, month - 1, day, hour - 9, minute, second);

test("messageTimeParts formats today as HH:mm, earlier days with date, and full date/time for tooltips", () => {
  const now = tokyo(2026, 12, 1, 16, 30, 0);
  const today = tokyo(2026, 12, 1, 14, 5, 9);
  expect(messageTimeParts(today, now, TOKYO)).toEqual({
    compact: "14:05",
    full: "2026年12月1日 14:05:09",
  });

  const yesterday = tokyo(2026, 11, 30, 23, 59, 45);
  expect(messageTimeParts(yesterday, now, TOKYO)).toEqual({
    compact: "11月30日 23:59",
    full: "2026年11月30日 23:59:45",
  });
});

test("messageTimeParts omits missing or invalid timestamps completely", () => {
  expect(messageTimeParts(undefined)).toBeNull();
  expect(messageTimeParts(0)).toBeNull();
  expect(messageTimeParts(-1)).toBeNull();
  expect(messageTimeParts(Number.NaN)).toBeNull();
  expect(fullDateTimeText(0)).toBe("");
  expect(fullDateTimeText(Number.NaN)).toBe("");
});

test("timelineItem preserves valid timestamps on user and assistant records and omits zero/invalid ones", () => {
  const ts = 1_764_576_309_000;
  const user = timelineItem({
    item: "itm_u1",
    kind: "user_message",
    status: "completed",
    ts,
    data: { text: "hello" },
  } as unknown as RecordBody);
  expect(user?.kind).toBe("user");
  if (user?.kind === "user") expect(user.ts).toBe(ts);

  const assistant = timelineItem({
    item: "itm_a1",
    kind: "assistant_message",
    status: "completed",
    ts,
    data: { text: "world" },
  } as unknown as RecordBody);
  expect(assistant?.kind).toBe("assistant");
  if (assistant?.kind === "assistant") expect(assistant.ts).toBe(ts);

  const noTs = timelineItem({
    item: "itm_a2",
    kind: "assistant_message",
    status: "completed",
    ts: 0,
    data: { text: "no time" },
  } as unknown as RecordBody);
  expect(noTs?.kind).toBe("assistant");
  if (noTs?.kind === "assistant") expect(noTs.ts).toBeUndefined();
});

test("messageQuoteLabel strips leading markdown markers and truncates long lines cleanly", () => {
  expect(messageQuoteLabel("## 根因分析\n详情")).toBe("根因分析");
  expect(messageQuoteLabel("> 引用第一行")).toBe("引用第一行");
  expect(messageQuoteLabel("   \n\n")).toBe("引用消息");
  const long = "这是一段明显超过三十六个字符的长消息正文用于验证引用标签的截断效果会不会太长末尾还有更多字";
  expect(long.length).toBeGreaterThan(36);
  expect(messageQuoteLabel(long)).toBe(`${long.slice(0, 36)}…`);

  // Non-BMP emoji at the 36th code point must never split a UTF-16 surrogate pair
  const withEmoji = `${"a".repeat(35)}🚀extra`;
  const quoted = messageQuoteLabel(withEmoji);
  expect(quoted).toBe(`${"a".repeat(35)}🚀…`);
  expect(/[\uD800-\uDFFF]/.test(quoted.replace(/🚀/g, ""))).toBe(false);
});
