import { describe, expect, test } from "bun:test";
import { AGY_UPDATE_MINIMUM_VERSION, compareCanonical, RUNTIME_UPDATE_DOCS_RUNTIMES, runtimeVersion } from "@bosun/identity";
import { AgyQuarantine } from "../adapters/agy/quarantine.ts";
import { AGY_MINIMUM_VERSION } from "../adapters/agy/versions.ts";
import type { Detection } from "./detect.ts";
import { type RuntimeUpdateFields, type UpdateSource } from "./sources.ts";
import { RUNTIME_UPDATE_FIELDS } from "./testkit.ts";
import { runtimeUpdateStatus, type StatusInput } from "./status.ts";

const NOW = 1_800_000_000_000;
const route = (runtime: keyof typeof RUNTIME_UPDATE_FIELDS, kind: UpdateSource["kind"]) =>
  RUNTIME_UPDATE_FIELDS[runtime].updates.find(row => row.kind === kind)!;
const detected = (kind: Detection["kind"], row?: UpdateSource, reason?: Detection["reason"]): Detection =>
  ({ kind, ...(row && { row }), ...(reason && { reason }), real: "/x", chain: ["/x"] });

function input(runtime: keyof typeof RUNTIME_UPDATE_FIELDS, kind: UpdateSource["kind"], latest: string | null,
  patch: Partial<StatusInput> = {}): StatusInput {
  return {
    runtime, version: "2.0.0", fields: RUNTIME_UPDATE_FIELDS[runtime], detection: detected(kind, route(runtime, kind)),
    eligible: true, block: () => undefined, disabled: false, now: NOW,
    ...(latest !== null && { cached: { latest, okAt: NOW - 1_000, failures: 0 } }), ...patch,
  };
}

test("the reader's copies match the writer's rows, apart from Devin, which only the Rust writer runs", () => {
  expect(AGY_UPDATE_MINIMUM_VERSION).toBe(AGY_MINIMUM_VERSION);
  const documented = Object.entries(RUNTIME_UPDATE_FIELDS).filter(([, fields]) => fields.docs).map(([id]) => id);
  expect(documented.sort()).toEqual([...RUNTIME_UPDATE_DOCS_RUNTIMES].filter(id => id !== "devin").sort());
});

test("versions compare as numbers", () => {
  expect(compareCanonical("1.10.0", "1.9.9")).toBe(1);
  expect(compareCanonical("2.0.0", "10.0.0")).toBe(-1);
  expect(compareCanonical("3.0.0", "3.0.0")).toBe(0);
});

describe("offers", () => {
  test.each(["claude", "codex"] as const)("%s: newer with a command, or current", runtime => {
    expect(runtimeUpdateStatus(input(runtime, "npm_global", "2.1.0"))).toEqual({
      v: 1, kind: "npm_global", source: "npm", channel: "latest", status: "newer", latest: "2.1.0", offer: "2.1.0",
      hint: "command", checkedAt: NOW - 1_000,
    });
    expect(runtimeUpdateStatus(input(runtime, "homebrew", "2.1.0"))).toMatchObject({ source: "homebrew", hint: "command" });
    for (const latest of ["2.0.0", "1.9.9"]) {
      expect(runtimeUpdateStatus(input(runtime, "npm_global", latest))).toMatchObject({ status: "current", latest, hint: "none" });
    }
  });

  test.each(["ambiguous_copy", "needs_elevation", "manager_unverified"] as const)("%s keeps the offer and shows docs", block => {
    expect(runtimeUpdateStatus(input("claude", "npm_global", "2.1.0", { block: () => block })))
      .toMatchObject({ status: "newer", offer: "2.1.0", hint: "docs", reason: block });
  });

  test("disabled updates show the version and nothing to do", () => {
    expect(runtimeUpdateStatus(input("claude", "npm_global", "2.1.0", { disabled: true })))
      .toMatchObject({ status: "newer", hint: "none", reason: "updates_disabled" });
    expect(runtimeUpdateStatus(input("claude", "npm_global", null, { disabled: true })))
      .toMatchObject({ status: "unchecked", hint: "none", reason: "updates_disabled" });
  });

  const clear = () => "clear" as const;
  const agy = (latest: string, patch: Partial<StatusInput> = {}) =>
    runtimeUpdateStatus(input("agy", "homebrew", latest, { quarantine: clear, version: "1.5.25", ...patch }));

  test("a gated route that cannot pin is documentation only", () => {
    expect(agy("1.6.0")).toMatchObject({ status: "newer", offer: "1.6.0", hint: "docs", reason: "unpinnable_gated" });
  });

  test("agy holds a quarantined or below-minimum release, and offers nothing without readable records", () => {
    expect(agy("1.6.0", { quarantine: () => "quarantined" })).toMatchObject({ status: "held", reason: "quarantined", hint: "docs" });
    expect(agy("1.6.0", { quarantine: () => "quarantine_unsaved" })).toMatchObject({ status: "held", reason: "quarantined" });
    expect(agy("1.5.20", { version: "1.5.0" })).toMatchObject({ status: "held", reason: "below_minimum" });
    // A records file that cannot be read stops every version.
    const unreadable = new AgyQuarantine({ file: "/dev/null/records.json", clears: [], now: () => NOW });
    expect(agy("1.6.0", { quarantine: version => unreadable.state(version) })).toMatchObject({ status: "held" });
  });

  test("a quarantine after the check withdraws the offer at the next reading", () => {
    const quarantine = new AgyQuarantine({ file: null, clears: [], now: () => NOW });
    const read = () => agy("1.6.0", { quarantine: version => quarantine.state(version) });
    expect(read()).toMatchObject({ status: "newer" });
    quarantine.quarantine("1.6.0", { name: "tool", kind: "execute" });
    expect(read()).toMatchObject({ status: "held", reason: "quarantined" });
    expect(read()).not.toHaveProperty("offer");
  });

  test("an exact-tested runtime offers its greatest tested version, and only where the command pins it", () => {
    const tested: RuntimeUpdateFields = { ...RUNTIME_UPDATE_FIELDS.codex, version: { exactTested: ["2.0.0", "2.1.0", "2.10.0", "2.9.0", "3.0.0"] } };
    const read = (kind: "npm_global" | "homebrew", latest: string) =>
      runtimeUpdateStatus(input("codex", kind, latest, { fields: tested }));
    expect(read("npm_global", "2.12.0")).toMatchObject({ status: "newer", latest: "2.12.0", offer: "2.10.0", hint: "command" });
    expect(read("homebrew", "2.12.0")).toMatchObject({ status: "newer", offer: "2.10.0", hint: "docs", reason: "unpinnable_gated" });
    expect(read("npm_global", "2.0.5")).toMatchObject({ status: "held", reason: "untested" });
  });
});

describe("unchecked rows", () => {
  const cases: [string, Partial<StatusInput>, object][] = [
    ["an application bundle", { detection: detected("app_bundle") }, { reason: "app_managed", hint: "app", source: "none" }],
    ["a system package", { detection: detected("system_package") }, { reason: "system_managed", hint: "docs" }],
    ["a version manager", { detection: detected("unknown", undefined, "version_managed") }, { reason: "version_managed" }],
    ["an unrecognised copy", { detection: detected("unknown") }, { reason: "no_source", source: "none" }],
    ["a native install", { detection: detected("native", route("claude", "native")) }, { reason: "no_source", channel: null }],
    ["an unknown source", { eligible: false }, { reason: "unknown_source", source: "none" }],
    ["an unparsable version", { version: "2.0.0-beta.1" }, { reason: "unparsable" }],
    ["a failed first check", { cached: { latest: null, okAt: null, failures: 1 } }, { reason: "check_failed", source: "npm" }],
    ["a result older than 7 days", { cached: { latest: "9.0.0", okAt: NOW - 7 * 86_400_000 - 1, failures: 0 } }, { reason: "check_failed" }],
    ["a cached result more than 5 minutes ahead of now", { cached: { latest: "9.0.0", okAt: NOW + 5 * 60_000 + 1, failures: 0 } }, { reason: "check_failed", hint: "docs" }],
  ];

  test.each(cases)("%s", (_name, patch, expected) => {
    const update = runtimeUpdateStatus(input("claude", "npm_global", "9.0.0", patch));
    expect(update).toMatchObject({ status: "unchecked", ...expected });
    expect(update).not.toHaveProperty("latest");
  });

  test("a result 7 days old is still used, and nothing is published before the first answer", () => {
    expect(runtimeUpdateStatus(input("claude", "npm_global", "9.0.0",
      { cached: { latest: "9.0.0", okAt: NOW - 7 * 86_400_000, failures: 3 } }))).toMatchObject({ status: "newer" });
    expect(runtimeUpdateStatus(input("claude", "npm_global", null))).toBeUndefined();
  });

  test("a runtime with no documentation page hints at none", () => {
    expect(runtimeUpdateStatus(input("codex", "npm_global", "9.0.0", { eligible: false })))
      .toMatchObject({ reason: "unknown_source", hint: "none" });
    expect(runtimeUpdateStatus(input("claude", "npm_global", "9.0.0", { version: runtimeVersion("not a version") })))
      .toMatchObject({ reason: "unparsable" });
  });
});
