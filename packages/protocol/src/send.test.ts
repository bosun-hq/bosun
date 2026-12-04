import { expect, test } from "bun:test";
import {
  checkSendNotAfterAdmission, isSendNotAfterExpired, parseRecordBody, parseSendNotAfter, ProtocolError,
  readSendNotAfter, sanitizeUserMessageNotAfter, SEND_CLOCK_SKEW_MS, SEND_NOT_AFTER_MAX_TTL_MS,
} from "./index.ts";

function errorCode(fn: () => unknown): string | undefined {
  try { fn(); return undefined; } catch (error) {
    if (error instanceof ProtocolError) return error.code;
    throw error;
  }
}

test("parseSendNotAfter preserves omission for old clients and rejects malformed values", () => {
  expect(parseSendNotAfter(undefined)).toBeUndefined();
  expect(parseSendNotAfter(0)).toBe(0);
  expect(parseSendNotAfter(1_800_000_000_000)).toBe(1_800_000_000_000);
  for (const bad of [null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1000", true, {}]) {
    expect(errorCode(() => parseSendNotAfter(bad))).toBe("invalid");
  }
});

test("checkSendNotAfterAdmission enforces strict expiry and 7d + 60s future horizon", () => {
  const now = 1_800_000_000_000;
  const maxHorizon = SEND_NOT_AFTER_MAX_TTL_MS + SEND_CLOCK_SKEW_MS;
  expect(maxHorizon).toBe(604_860_000);

  // Old clients omit notAfter.
  expect(() => checkSendNotAfterAdmission(undefined, now)).not.toThrow();

  // Exact expiry boundary (<= now) is expired; +1 ms is valid.
  expect(errorCode(() => checkSendNotAfterAdmission(now, now))).toBe("expired");
  expect(errorCode(() => checkSendNotAfterAdmission(now - 1, now))).toBe("expired");
  expect(() => checkSendNotAfterAdmission(now + 1, now)).not.toThrow();

  // Exact upper horizon boundary (now + 7d + 60s) is valid; +1 ms past is invalid.
  expect(() => checkSendNotAfterAdmission(now + maxHorizon, now)).not.toThrow();
  expect(errorCode(() => checkSendNotAfterAdmission(now + maxHorizon + 1, now))).toBe("invalid");

  expect(isSendNotAfterExpired(undefined, now)).toBe(false);
  expect(isSendNotAfterExpired(now + 1, now)).toBe(false);
  expect(isSendNotAfterExpired(now, now)).toBe(true);
  expect(isSendNotAfterExpired(now - 5_000, now)).toBe(true);
});

test("parseRecordBody preserves valid user_message.data.notAfter and drops malformed values", () => {
  const valid = parseRecordBody({
    item: "msg_1", kind: "user_message", ts: 100, status: "pending",
    data: { text: "hi", origin: "user", from: "dev_a", delivery: "queue", notAfter: 500 },
  });
  expect(readSendNotAfter(valid.data)).toBe(500);
  expect(valid.data.notAfter).toBe(500);

  for (const bad of [null, -1, 1.5, "500", false]) {
    const cleaned = parseRecordBody({
      item: "msg_2", kind: "user_message", ts: 100, status: "pending",
      data: { text: "hi", origin: "user", from: "dev_a", delivery: "queue", notAfter: bad },
    });
    expect(readSendNotAfter(cleaned.data)).toBeUndefined();
    expect(Object.hasOwn(cleaned.data, "notAfter")).toBe(false);
  }

  const nonUser = { item: "ntc_1", kind: "notice" as const, ts: 100, status: "completed" as const, data: { notAfter: "keep" } };
  expect(sanitizeUserMessageNotAfter(nonUser)).toBe(nonUser);
});
