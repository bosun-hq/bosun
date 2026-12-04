// Which icon a notice draws (Desktop-Interactions, 状态与错误). Pure TypeScript.
import { expect, test } from "bun:test";
import { noticeIcon } from "../../apps/client/src/ui/cards/noticeIcon";

test("an offline machine draws the slashed wifi, an interruption or a compaction the info circle", () => {
  expect(noticeIcon("offline")).toEqual({ glyph: "wifiOff" });
  expect(noticeIcon("stop")).toEqual({ glyph: "infoCircle" });
});

test("an alert keeps the triangle and a reconnect the spinner", () => {
  expect(noticeIcon("alert")).toEqual({ icon: "alert" });
  expect(noticeIcon("spinner")).toEqual({ icon: "spinner" });
});
