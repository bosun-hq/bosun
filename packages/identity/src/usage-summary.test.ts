import { describe, expect, test } from "bun:test";
import { isUsageLogSourceId, isUsageModelId, readUsageSummary, shiftUsageDay, USAGE_DAYS } from "./usage-summary.ts";

describe("isUsageModelId", () => {
  test("accepts standard public Antigravity model IDs (gemini-*, claude-*, gpt-*)", () => {
    for (const model of [
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3-pro",
      "gemini-3.1-pro-preview",
      "gemini-3-flash",
      "gemini-3.8-flash",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen-tiered-high",
      "gemini-pro-orchestrator-argon",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
      "gpt-5.4",
    ]) {
      expect(isUsageModelId("agy", model)).toBe(true);
    }
  });

  test("rejects private, malformed, and overly long Antigravity model IDs", () => {
    for (const bad of [
      "",
      "unknown",
      "gemini-",
      "claude-",
      "gpt-",
      "Gemini-2.5-Pro",
      "tenant/gemini-2.5-pro",
      "ft:gemini-2.5-pro:private",
      "/fixture/private-model",
      "gemini-2.5-pro[1m]",
      "gemini-2.5--pro",
      "private-deployment",
      `gemini-${"a".repeat(95)}`,
    ]) {
      expect(isUsageModelId("agy", bad)).toBe(false);
    }
  });

  test("accepts standard public Codex model IDs including codex-auto-review", () => {
    for (const model of ["gpt-6-astra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-5.6-terra", "codex-mini", "codex-auto-review", "o3-pro"]) {
      expect(isUsageModelId("codex", model)).toBe(true);
    }
    expect(isUsageModelId("codex", "private-custom-model")).toBe(false);
  });
});

test("the names of the other agents' public models, and no private one", () => {
  for (const [runtime, model] of [["grok", "grok-4.7-build"], ["grok", "grok-5"], ["dsh", "deepseek-v4.1-flash"], ["devin", "swe-1.7"], ["devin", "claude-opus-5-5"]] as const) {
    expect(isUsageModelId(runtime, model)).toBe(true);
  }
  for (const runtime of ["grok", "dsh", "devin"] as const) {
    for (const model of ["private-deployment", "tenant/grok-5", "deepseek-", '["deepseek","deepseek-v4"]']) expect(isUsageModelId(runtime, model)).toBe(false);
  }
});

test("the runtimes added later are read from a part of their own", () => {
  const at = Date.UTC(2026, 11, 14, 18);
  const through = "2026-12-14";
  const row = (runtime: string) => ({ day: through, runtime, account: null, input: 700, output: 50, requests: 1, unpriced: 1, costUsd: 0 });
  const report = (...runtimes: string[]) => ({
    v: 1, accounts: [], history: { at, from: shiftUsageDay(through, 1 - USAGE_DAYS), through, foldedAccounts: false, days: runtimes.map(row) },
  });
  const read = (parts: object) => readUsageSummary({ ...report("claude"), ...parts }, at)?.history?.days.map(day => day.runtime);
  expect(read({ native: report("agy"), more: report("grok", "dsh", "devin") })).toEqual(["claude", "agy", "grok", "dsh", "devin"]);
  expect(read({ more: report("devin") })).toEqual(["claude", "devin"]);
  // A part that is broken, or that repeats a runtime, adds nothing.
  expect(read({ native: report("agy"), more: report("agy", "grok") })).toEqual(["claude", "agy"]);
  expect(read({ native: report("agy"), more: report("codex") })).toEqual(["claude", "agy"]);
  expect(read({ native: report("agy"), more: report("newer") })).toEqual(["claude", "agy"]);
});

describe("readUsageSummary authenticated sources", () => {
  test("parses valid logsrc_* per-runtime sources, merges native.sources, and rejects malformed source IDs", () => {
    const validCodex = "logsrc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const validAgy = "logsrc_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    expect(isUsageLogSourceId(validCodex)).toBe(true);
    expect(isUsageLogSourceId("logsrc_UPPERCASE_NOT_ALLOWED")).toBe(false);
    expect(isUsageLogSourceId("logsrc_tooshort")).toBe(false);
    expect(isUsageLogSourceId("use_aaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);

    const now = Date.UTC(2026, 11, 14, 18, 0, 0);
    const through = "2026-12-14";
    const from = shiftUsageDay(through, 1 - USAGE_DAYS);
    const parsed = readUsageSummary({
      v: 1,
      accounts: [],
      sources: {
        codex: validCodex,
      },
      history: { at: now, from, through, foldedAccounts: false, days: [] },
      native: {
        v: 1,
        accounts: [],
        sources: {
          agy: validAgy,
          codex: "logsrc_cccccccccccccccccccccccccc",
        },
        history: { at: now, from, through, foldedAccounts: false, days: [] },
      },
    }, now);
    expect(parsed?.sources).toEqual({
      codex: validCodex,
      agy: validAgy,
    });

    // Any malformed entry in `sources` fails closed (drops the untrusted `sources` map cleanly).
    const malformed = readUsageSummary({
      v: 1,
      accounts: [],
      sources: {
        codex: validCodex,
        claude: "not-a-valid-source-id",
      },
      history: { at: now, from, through, foldedAccounts: false, days: [] },
    }, now);
    expect(malformed?.sources).toBeUndefined();
  });
});
