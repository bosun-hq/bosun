import { describe, expect, test } from "bun:test";
import { readRuntimeSummaries } from "@bosun/identity";
import { AGY, AGY_USAGE_TIMEOUT_MS, agyLaunchEnv } from "../../runtimes/agy.ts";
import { AGY_NOT_STARTED_SLACK_MS, agyQuotaGroups, agyUsageReadings, agyUsageTurned } from "./usage.ts";

const AT = Date.parse("2026-11-20T16:10:51Z");
const FIVE_HOURS_MS = 5 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;

/** Sample `agy usage --json` fixture payload. */
function sampleEnvelope() {
  return {
    conversation_id: "",
    status: "SUCCESS",
    duration_seconds: 0,
    num_turns: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.9999524354934692,
                reset_time: "2026-11-26T12:10:55Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 1,
                reset_time: new Date(AT + FIVE_HOURS_MS).toISOString(),
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: new Date(AT + SEVEN_DAYS_MS).toISOString(),
              },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 1,
                reset_time: new Date(AT + FIVE_HOURS_MS).toISOString(),
              },
            ],
          },
        ],
      },
    },
  };
}

describe("agyQuotaGroups", () => {
  test("normalizes Gemini and 3p groups, window order, notStarted flags, and round-trips wire validation", () => {
    const groups = agyQuotaGroups(sampleEnvelope(), AT);
    expect(groups).toEqual([
      {
        key: "gemini",
        label: "Gemini 模型",
        windows: [
          {
            window: "five_hour",
            remaining: 1,
            resetAt: AT + FIVE_HOURS_MS,
            observedAt: AT,
            limited: false,
            notStarted: true,
          },
          {
            window: "weekly",
            remaining: 0.9999524354934692,
            resetAt: Date.parse("2026-11-26T12:10:55Z"),
            observedAt: AT,
            limited: false,
          },
        ],
      },
      {
        key: "3p",
        label: "Claude & GPT 模型",
        windows: [
          {
            window: "five_hour",
            remaining: 1,
            resetAt: AT + FIVE_HOURS_MS,
            observedAt: AT,
            limited: false,
            notStarted: true,
          },
          {
            window: "weekly",
            remaining: 1,
            resetAt: AT + SEVEN_DAYS_MS,
            observedAt: AT,
            limited: false,
            notStarted: true,
          },
        ],
      },
    ]);

    const parsed = readRuntimeSummaries([{ id: "agy", version: "1.5.25", login: "logged_in", accountCount: 1, limits: [], quotaGroups: groups }]);
    expect(parsed?.[0]?.quotaGroups).toEqual(groups);
  });

  test("marks limited when remaining_fraction is 0 and normalizes window aliases & unknown groups", () => {
    const raw = {
      command: {
        data: {
          groups: [
            {
              name: "  Custom Research Pool!!  ",
              buckets: [
                { window: "session", remaining_fraction: 0, reset_time: new Date(AT + 3_600_000).toISOString() },
                { window: "7d", remaining_fraction: 0.42, reset_time: new Date(AT + 3 * 86_400_000).toISOString() },
                { window: "primary", remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    };
    const groups = agyQuotaGroups(raw, AT);
    expect(groups).toEqual([
      {
        key: "custom-research-pool",
        label: "Custom Research Pool!!",
        windows: [
          { window: "five_hour", remaining: 0, resetAt: AT + 3_600_000, observedAt: AT, limited: true },
          { window: "weekly", remaining: 0.42, resetAt: AT + 3 * 86_400_000, observedAt: AT, limited: false },
          { window: "primary", remaining: 0.5, resetAt: null, observedAt: AT, limited: false },
        ],
      },
    ]);
  });

  test("notStarted requires both ~100% remaining and resetAt within 120s of observedAt + windowLength", () => {
    const make = (fraction: number, offsetMs: number) => agyQuotaGroups({
      command: {
        data: {
          groups: [{
            name: "Gemini Models",
            buckets: [{ window: "five_hour", remaining_fraction: fraction, reset_time: new Date(AT + FIVE_HOURS_MS + offsetMs).toISOString() }],
          }],
        },
      },
    }, AT)[0]!.windows[0]!;

    expect(make(1, AGY_NOT_STARTED_SLACK_MS).notStarted).toBe(true);
    expect(make(1, -AGY_NOT_STARTED_SLACK_MS).notStarted).toBe(true);
    expect(make(1, AGY_NOT_STARTED_SLACK_MS + 1).notStarted).toBeUndefined();
    expect(make(0.98, 0).notStarted).toBeUndefined();
  });

  test("zero-turn circuit breaker refuses any non-zero or malformed turn/token counters", () => {
    const clean = sampleEnvelope();
    expect(agyUsageTurned(clean)).toBeNull();
    // Unrelated token-named fields inside command.data never trip the circuit breaker.
    const withExtraField = {
      ...clean,
      command: { ...clean.command, data: { ...clean.command.data, tokens_left: 500 } },
    };
    expect(agyUsageTurned(withExtraField)).toBeNull();
    expect(agyQuotaGroups(withExtraField, AT)).toHaveLength(2);

    const trippedCases: unknown[] = [
      { ...clean, num_turns: 1 },
      { ...clean, num_turns: "0" },
      { ...clean, usage: { ...clean.usage, input_tokens: 10 } },
      { ...clean, usage: { ...clean.usage, output_tokens: 1 } },
      { ...clean, usage: { ...clean.usage, thinking_tokens: 5 } },
      { ...clean, usage: { ...clean.usage, cache_read_tokens: 100 } },
      { ...clean, usage: { ...clean.usage, total_tokens: 12 } },
      { ...clean, usage: "invalid" },
    ];
    for (const bad of trippedCases) {
      expect(agyUsageTurned(bad)).not.toBeNull();
      expect(agyQuotaGroups(bad, AT)).toEqual([]);
      expect(agyUsageReadings(bad, AT)).toEqual([]);
    }
  });

  test("refuses ERROR status and skips out-of-range drifted fractions", () => {
    expect(agyQuotaGroups({ ...sampleEnvelope(), status: "ERROR", error: "auth failed" }, AT)).toEqual([]);
    expect(agyUsageReadings({ ...sampleEnvelope(), status: "ERROR", error: "auth failed" }, AT)).toEqual([]);

    const drifted = {
      command: {
        data: {
          groups: [{
            name: "Gemini Models",
            buckets: [
              { window: "5h", remaining_fraction: 1.5, reset_time: new Date(AT + FIVE_HOURS_MS).toISOString() },
              { window: "weekly", remaining_fraction: 0.75, reset_time: new Date(AT + 86_400_000).toISOString() },
            ],
          }],
        },
      },
    };
    const groups = agyQuotaGroups(drifted, AT);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.windows).toHaveLength(1);
    expect(groups[0]!.windows[0]!.window).toBe("weekly");
  });

  test("AGY descriptor wires structured quotaGroups, agyLaunchEnv, and 30s timeout", () => {
    expect(AGY.usageCommand.args).toEqual(["usage", "--json"]);
    expect(AGY.usageCommand.timeoutMs).toBe(AGY_USAGE_TIMEOUT_MS);
    expect(AGY_USAGE_TIMEOUT_MS).toBe(30_000);
    expect(AGY.usageCommand.env({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "secret" })).toEqual(
      agyLaunchEnv({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "secret" }),
    );
    expect(AGY.usageCommand.env({ PATH: "/usr/bin" }).AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(AGY.usageCommand.parseQuotaGroups(sampleEnvelope(), AT)).toHaveLength(2);
  });
});
