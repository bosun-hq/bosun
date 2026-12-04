import { expect, test } from "bun:test";
import { foldReasoningDuration, measureReasoningDuration, parseRecordBody, type RecordBody } from "./index.ts";

const thought = (status: RecordBody["status"], data: RecordBody["data"] = {}): RecordBody => ({
  item: "reasoning-fixture", kind: "reasoning", ts: 1, status, data: { text: null, summary: [], ...data },
});

test("reasoning duration requires a bounded correlated interval", () => {
  expect(measureReasoningDuration(1, 1)).toBe(0);
  expect(measureReasoningDuration(1, 604_800_001)).toBe(604_800_000);
  expect(measureReasoningDuration(1, 604_800_001.1)).toBeUndefined();
  expect(measureReasoningDuration(1, 0)).toBeUndefined();
  expect(measureReasoningDuration(undefined, 1)).toBeUndefined();
  expect(measureReasoningDuration(1, undefined)).toBeUndefined();
  for (const status of ["completed", "failed", "cancelled", "interrupted"] as const) {
    expect(parseRecordBody(thought(status, { durationMs: 0 })).data.durationMs).toBe(0);
  }
  for (const status of ["pending", "running", "waiting", "declined"] as const) {
    expect(parseRecordBody(thought(status, { durationMs: 5 })).data.durationMs).toBeUndefined();
  }
  for (const durationMs of [-1, 0.1, Number.NaN, Infinity, "7", null, 604_800_001]) {
    const parsed = parseRecordBody(thought("completed", { text: "Visible", durationMs }));
    expect(parsed.data).toEqual({ text: "Visible", summary: [] });
  }
});

test("first terminal version fixes timing even when a later version brings new text", () => {
  const late = thought("completed", { summary: ["Later text"], durationMs: 12 });
  expect(foldReasoningDuration(late, thought("cancelled", { durationMs: 0 })).data)
    .toEqual({ text: null, summary: ["Later text"], durationMs: 0 });
  expect(foldReasoningDuration(late, thought("cancelled")).data)
    .toEqual({ text: null, summary: ["Later text"] });
  expect(foldReasoningDuration(thought("running"), thought("interrupted", { durationMs: 4 })).status).toBe("interrupted");
});
