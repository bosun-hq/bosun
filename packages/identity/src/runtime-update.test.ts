import { describe, expect, test } from "bun:test";
import { canonicalBytes } from "@bosun/crypto";
import { readRuntimeSummaries } from "./runtime-inventory.ts";
import {
  MAX_RUNTIME_UPDATE_BYTES, readRuntimeUpdate, RUNTIME_UPDATE_REASONS, RUNTIME_UPDATE_TTL_MS, type RuntimeUpdate,
  runtimeUpdateView,
} from "./runtime-update.ts";

const NOW = 1_800_000_000_000;
const row = { id: "claude", version: "2.0.0" };
const newer: RuntimeUpdate = {
  v: 1, kind: "npm_global", source: "npm", channel: "latest", status: "newer", latest: "2.1.0", offer: "2.1.0",
  hint: "command", checkedAt: NOW,
};
const base = { v: 1, kind: "npm_global", source: "npm", channel: "latest", checkedAt: NOW } as const;
const current = { ...base, status: "current", latest: "2.0.0", hint: "none" } as const;
const held = { ...base, status: "held", latest: "2.1.0", hint: "docs", reason: "untested" } as const;
const unchecked = { v: 1, kind: "unknown", source: "none", channel: null, status: "unchecked", hint: "docs", reason: "no_source" } as const;
const read = (value: object, at: { id: string; version: string | null } = row) => readRuntimeUpdate(value, at);

test("each legal combination is read whole", () => {
  const legal = [
    newer, current, held, unchecked,
    ...["ambiguous_copy", "needs_elevation", "manager_unverified", "unpinnable_gated"]
      .map(reason => ({ ...newer, hint: "docs", reason })),
    { ...newer, hint: "none", reason: "updates_disabled" },
    { ...unchecked, kind: "app_bundle", hint: "app", reason: "app_managed" },
  ];
  for (const value of legal) expect(read(value)).toEqual(value as RuntimeUpdate);
});

const without = (value: object, field: string) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));

test.each<[string, object]>([
  ["an unknown key", { ...newer, path: "/x" }],
  ["another version of the object", { ...newer, v: 2 }],
  ["an unknown kind", { ...newer, kind: "snap" }],
  ["a command on a current row", { ...current, hint: "command" }],
  ["a current row with an offer", { ...current, offer: "2.1.0" }],
  ["a current row with a newer latest", { ...current, latest: "2.1.0" }],
  ["a held row with a command", { ...held, hint: "command" }],
  ["a held row that is not newer", { ...held, latest: "2.0.0" }],
  ["a held row for another reason", { ...held, reason: "no_source" }],
  ["a newer row without an offer", without(newer, "offer")],
  ["a newer row without a latest", without(newer, "latest")],
  ["a newer row without a time", without(newer, "checkedAt")],
  ["an offer that is not newer", { ...newer, offer: "2.0.0" }],
  ["an offer above the latest", { ...newer, offer: "2.2.0" }],
  ["a command with a reason", { ...newer, reason: "ambiguous_copy" }],
  ["docs without a reason", { ...newer, hint: "docs" }],
  ["docs for disabled updates", { ...newer, hint: "docs", reason: "updates_disabled" }],
  ["a newer row with an app hint", { ...newer, hint: "app" }],
  ["a command for an unknown kind", { ...newer, kind: "unknown" }],
  ["an app hint outside an application", { ...unchecked, hint: "app" }],
  ["no source on a checked row", { ...newer, source: "none" }],
  ["an unchecked row with a version", { ...unchecked, latest: "2.1.0" }],
  ["an unchecked row with a time", { ...unchecked, checkedAt: NOW }],
  ["an unchecked row without a reason", without(unchecked, "reason")],
  ["an unchecked row for a held reason", { ...unchecked, reason: "quarantined" }],
  ["a non-canonical latest", { ...newer, latest: "02.1.0" }],
  ["a fractional time", { ...newer, checkedAt: 1.5 }],
])("%s drops the object", (_name, value) => {
  expect(read(value)).toBeUndefined();
});

test("a version comparison needs a canonical installed version", () => {
  for (const version of [null, "2.0", "2.0.0-beta.1"]) expect(read(newer, { id: "claude", version })).toBeUndefined();
  expect(read(unchecked, { id: "claude", version: null })).toBeDefined();
});

test("an Antigravity offer below the reader's minimum is dropped", () => {
  const value = { ...newer, latest: "1.5.24", offer: "1.5.24" };
  expect(read(value, { id: "agy", version: "1.5.0" })).toBeUndefined();
  expect(read({ ...value, latest: "1.5.25", offer: "1.5.25" }, { id: "agy", version: "1.5.0" })).toBeDefined();
});

test("a dropped object leaves the row", () => {
  const rows = readRuntimeSummaries([{ id: "claude", version: "2.0.0", login: "logged_in", update: { ...newer, extra: 1 } }], NOW);
  expect(rows).toHaveLength(1);
  expect(rows![0]).toMatchObject({ id: "claude", version: "2.0.0", login: "logged_in" });
  expect(rows![0]).not.toHaveProperty("update");
  expect(readRuntimeSummaries([{ id: "claude", version: "2.0.0", update: newer }], NOW)![0]!.update).toEqual(newer);
});

test("the longest legal object fits the bound", () => {
  const version = "99999999.99999999.99999999";
  const longest = {
    v: 1, kind: "system_package", source: "homebrew", channel: "stable", status: "newer", latest: version, offer: version,
    hint: "command", reason: [...RUNTIME_UPDATE_REASONS].sort((a, b) => b.length - a.length)[0], checkedAt: Number.MAX_SAFE_INTEGER,
  };
  expect(canonicalBytes(longest).byteLength).toBeLessThanOrEqual(MAX_RUNTIME_UPDATE_BYTES);
});

describe("time", () => {
  test("a check from more than 5 minutes ahead of the inventory reads as failed", () => {
    expect(readRuntimeUpdate(newer, row, NOW - 5 * 60_000)).toEqual(newer);
    expect(readRuntimeUpdate(newer, row, NOW - 5 * 60_000 - 1)).toEqual({
      v: 1, kind: "npm_global", source: "npm", channel: "latest", status: "unchecked", hint: "docs", reason: "check_failed",
    });
  });

  test("a check from more than 5 minutes ahead of the reader reads as failed", () => {
    expect(runtimeUpdateView(newer, "claude", NOW - 5 * 60_000).update).toEqual(newer);
    expect(runtimeUpdateView(newer, "claude", NOW - 5 * 60_000 - 1).update).toMatchObject({ status: "unchecked", reason: "check_failed" });
  });

  test("a result expires after 7 days: no version and no command", () => {
    const fresh = runtimeUpdateView(newer, "claude", NOW + RUNTIME_UPDATE_TTL_MS);
    expect(fresh).toEqual({ update: newer, expiresAt: NOW + RUNTIME_UPDATE_TTL_MS + 1 });
    const { update, expiresAt } = runtimeUpdateView(newer, "claude", NOW + RUNTIME_UPDATE_TTL_MS + 1);
    expect(expiresAt).toBeUndefined();
    expect(update).toMatchObject({ status: "unchecked", hint: "docs", reason: "check_failed" });
    for (const field of ["latest", "offer", "checkedAt"]) expect(update).not.toHaveProperty(field);
    expect(runtimeUpdateView(newer, "codex", NOW + RUNTIME_UPDATE_TTL_MS + 1).update.hint).toBe("none");
  });
});
