import { expect, test } from "bun:test";
import { parseResult } from "../../apps/client/src/commands/result";
import {
  quotaClientBackoffMs,
  quotaErrorText,
  quotaGapMessage,
  retryCountdownText,
  statusBarQuotaFallback,
} from "../../apps/client/src/data/loading-copy";
import { runtimeQuota } from "../../apps/client/src/data/runtime-labels";
import { hasFresherQuota, hasMissingLiveQuota, quotaObservationDigest } from "../../apps/client/src/data/usage-quota";
import type { Machine } from "../../apps/client/src/data/types";
import { limitsView } from "../../apps/client/src/ui/mobile/usageLimitsModel";

const NOW = 1_796_074_800_000;

test("quotaGapMessage never uses 未知 for loading or failure states, shows slow wait after 10s, and includes retry countdown on failure", () => {
  const loading = quotaGapMessage("no_figures", { loading: true, phase: "loading" }, NOW);
  expect(loading.text).toBe("正在获取额度…");
  expect(loading.text).not.toContain("未知");
  expect(loading.retryable).toBe(false);

  const slow = quotaGapMessage("no_figures", { loading: true, phase: "slow" }, NOW);
  expect(slow.text).toContain("超过 10 秒");
  expect(slow.text).not.toContain("未知");

  const failed = quotaGapMessage("no_figures", {
    loading: false,
    phase: "error",
    error: quotaErrorText("rate_limited"),
    nextRetryAt: NOW + 60_000,
    failures: 1,
  }, NOW);
  expect(failed.text).toContain("上游请求受限");
  expect(failed.text).toContain("将于 1 分钟后自动重试");
  expect(failed.text).not.toContain("未知");
  expect(failed.retryable).toBe(true);

  const idle = quotaGapMessage("no_figures", undefined, NOW);
  expect(idle.text).toBe("暂未获取到额度数据");
  expect(idle.text).not.toContain("未知");
  expect(idle.retryable).toBe(true);

  expect(quotaGapMessage("logged_out", { loading: true, phase: "loading" }, NOW).text).toBe("未登录");
});

test("statusBarQuotaFallback shows loading, slow, error+countdown, and unavailable copy without 未知", () => {
  expect(statusBarQuotaFallback({ loading: true, phase: "loading" }, { compact: true })).toBe("获取额度…");
  expect(statusBarQuotaFallback({ loading: true, phase: "slow" }, { compact: true })).toBe("等待额度…");
  expect(statusBarQuotaFallback({ loading: false, phase: "error", error: "获取额度失败，请重试" }, { compact: true })).toBe("额度获取失败");
  const detailErr = statusBarQuotaFallback({ loading: false, phase: "error", error: "获取额度失败，请重试", nextRetryAt: NOW + 15_000 }, { now: NOW });
  expect(detailErr).toContain("将于 15 秒后自动重试");
  expect(statusBarQuotaFallback(undefined)).toBe("暂未获取额度");
});

test("quotaClientBackoffMs follows 5s -> 15s -> 60s -> 20m -> 40m -> 60m and enforces >= 60s for 429 rate limits", () => {
  expect(quotaClientBackoffMs(1)).toBe(5_000);
  expect(quotaClientBackoffMs(2)).toBe(15_000);
  expect(quotaClientBackoffMs(3)).toBe(60_000);
  expect(quotaClientBackoffMs(4)).toBe(20 * 60_000);
  expect(quotaClientBackoffMs(5)).toBe(40 * 60_000);
  expect(quotaClientBackoffMs(6)).toBe(60 * 60_000);
  expect(quotaClientBackoffMs(1, true)).toBe(60_000);
});

test("retryCountdownText formats seconds, minutes, hours cleanly and omits elapsed times", () => {
  expect(retryCountdownText(NOW + 5_000, NOW)).toBe("将于 5 秒后自动重试");
  expect(retryCountdownText(NOW + 15_000, NOW)).toBe("将于 15 秒后自动重试");
  expect(retryCountdownText(NOW + 120_000, NOW)).toBe("将于 2 分钟后自动重试");
  expect(retryCountdownText(NOW - 1, NOW)).toBe("");
  expect(retryCountdownText(null, NOW)).toBe("");
});

test("mobile limitsView reflects loading, slow wait, and error+retry countdown instead of 当前额度未知", () => {
  const machines = [{
    id: "m1",
    name: "Mac mini",
    state: "reported" as const,
    runtimes: [{ runtime: "Codex" as const, accountCount: 1, login: "logged_in" as const, windows: [] }],
  }];
  const loadingView = limitsView(machines, "connected", NOW, { loading: true, phase: "loading" });
  expect(loadingView.sections[0]!.silent[0]!.text).toBe("正在获取额度…");

  const errorView = limitsView(machines, "connected", NOW, {
    loading: false,
    phase: "error",
    error: "获取额度失败，请重试",
    nextRetryAt: NOW + 15_000,
  });
  expect(errorView.sections[0]!.silent[0]!.text).toBe("获取额度失败，请重试 · 将于 15 秒后自动重试");
  expect(errorView.sections[0]!.silent[0]!.retryable).toBe(true);
});

test("parseResult preserves rate_limited for quota_refresh while keeping unrelated ops strict", () => {
  const body = { op: "command_result", replyTo: "cmd_quota_1", outcome: "rejected", reason: "rate_limited", at: NOW };
  const quotaRes = parseResult(body, "quota_refresh");
  expect(quotaRes).toMatchObject({ outcome: "rejected", reason: "rate_limited" });
  if (quotaRes.outcome === "rejected") {
    expect(quotaErrorText(quotaRes.reason)).toBe("上游请求受限，请稍后再试");
  }

  // Unrelated operations still normalize unrecognized reasons like rate_limited to internal_error.
  const sendRes = parseResult(body, "send");
  expect(sendRes).toMatchObject({ outcome: "rejected", reason: "internal_error" });
});

test("hasMissingLiveQuota and quotaObservationDigest gate tab-mount probes and detect fresh discovery quota", () => {
  const freshLimit = { window: "five_hour" as const, remaining: 0.8, limited: false, resetAt: NOW + 3_600_000, observedAt: NOW - 1_000 };
  const newerLimit = { window: "five_hour" as const, remaining: 0.75, limited: false, resetAt: NOW + 3_600_000, observedAt: NOW };
  const machine = (limits: typeof freshLimit[], login: "logged_in" | "logged_out" = "logged_in", online = true): Machine => ({
    id: "m1",
    name: "Mac mini",
    online,
    lastSeen: "刚刚",
    runtimes: [
      { id: "codex", version: "0.172.0", login, accountCount: login === "logged_in" ? 1 : 0, healthy: true, limits },
      { id: "dsh", version: "1.0.0", login: "logged_in", accountCount: 1, healthy: true, limits: [] },
    ],
  });

  // Online logged-in Codex with no limits needs a live probe; DSH alone does not.
  expect(hasMissingLiveQuota([machine([])], NOW)).toBe(true);
  expect(hasMissingLiveQuota([machine([freshLimit])], NOW)).toBe(false);
  expect(hasMissingLiveQuota([machine([], "logged_out")], NOW)).toBe(false);
  expect(hasMissingLiveQuota([machine([], "logged_in", false)], NOW)).toBe(false);

  // Fresh quota detection: empty -> populated and older -> newer return true; identical does not.
  const d0 = quotaObservationDigest([machine([])], NOW);
  const d1 = quotaObservationDigest([machine([freshLimit])], NOW);
  const d2 = quotaObservationDigest([machine([newerLimit])], NOW);
  expect(hasFresherQuota(d0, d1)).toBe(true);
  expect(hasFresherQuota(d1, d1)).toBe(false);
  expect(hasFresherQuota(d1, d2)).toBe(true);
});

test("runtimeQuota avoids 未知 wording for missing or null-remaining windows", () => {
  const empty = runtimeQuota({ id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, healthy: true, limits: [] }, NOW);
  expect(empty).toEqual(["暂未获取到额度数据"]);
  expect(empty.join("")).not.toContain("未知");

  const nullRem = runtimeQuota({
    id: "claude",
    version: "2.1.0",
    login: "logged_in",
    accountCount: 1,
    healthy: true,
    limits: [{ window: "five_hour", remaining: null, limited: false, resetAt: NOW + 60_000, observedAt: NOW }],
  }, NOW);
  expect(nullRem).toEqual(["5 小时额度 · 暂未获取剩余额度"]);
  expect(nullRem.join("")).not.toContain("未知");
});
