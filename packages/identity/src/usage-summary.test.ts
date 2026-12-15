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
