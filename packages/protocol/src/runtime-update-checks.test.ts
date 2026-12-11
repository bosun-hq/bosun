import { expect, test } from "bun:test";
import { parseRuntimeUpdateChecksSet, readRuntimeUpdateChecks, RUNTIME_UPDATE_CHECKS_SET } from "./runtime-update-checks.ts";

const body = { op: RUNTIME_UPDATE_CHECKS_SET, ckpt: {}, enabled: true, ifRevision: 0, expiresAt: 1 };

test("the command body is closed and every key is required", () => {
  expect(parseRuntimeUpdateChecksSet(body)).toEqual({ enabled: true, ifRevision: 0, expiresAt: 1 });
  const { enabled: _enabled, ...missing } = body;
  for (const invalid of [
    missing, { ...body, extra: 1 }, { ...body, enabled: 1 }, { ...body, enabled: "true" }, { ...body, ifRevision: -1 },
    { ...body, ifRevision: 1.5 }, { ...body, expiresAt: "1" }, { ...body, op: "other" },
  ]) expect(() => parseRuntimeUpdateChecksSet(invalid)).toThrow("Invalid runtime update check command");
});

test("the advertisement is closed and every key is required", () => {
  const value = { v: 1, enabled: false, revision: 0, localOff: false };
  expect(readRuntimeUpdateChecks(value)).toEqual(value as ReturnType<typeof readRuntimeUpdateChecks>);
  const { localOff: _localOff, ...missing } = value;
  for (const invalid of [missing, { ...value, extra: 1 }, { ...value, v: 2 }, { ...value, enabled: 0 }, { ...value, revision: -1 }, null, []]) {
    expect(readRuntimeUpdateChecks(invalid)).toBeUndefined();
  }
});
