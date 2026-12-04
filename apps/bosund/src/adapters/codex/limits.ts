import type { LimitWindow } from "@bosun/protocol";
import { activeCodexAccount, matchedCodexQuota, type CodexAccountResponse } from "../../inventory/runtimes-probe.ts";
import { codexRateLimitObservations, codexSpendControl } from "../../inventory/ratelimits.ts";
import { usageLimit } from "../failures.ts";
import type { QuotaProbe } from "../types.ts";
import { object } from "./rpc.ts";

function select(response: CodexAccountResponse, bucket: string | undefined, now: number) {
  const account = activeCodexAccount(response.account);
  const limits = matchedCodexQuota(response);
  if (!limits || !account) return { account };
  const keyed = object(limits.rateLimitsByLimitId);
  const legacy = object(limits.rateLimits);
  const selected = bucket ? object(keyed?.[bucket]) ?? (legacy?.limitId === bucket ? legacy : undefined) : undefined;
  const observations = codexRateLimitObservations(account, selected, now, "probe", bucket);
  const blocks = observations.filter(o => o.status === "rejected" && (o.resetAt === null || o.resetAt > now));
  const blocking = blocks.reduce<(typeof blocks)[number] | undefined>((latest, current) =>
    !latest || (latest.resetAt !== null && (current.resetAt === null || current.resetAt >= latest.resetAt))
      ? current : latest, undefined);
  return { account, limits, selected, blocking };
}

export function codexLimitFailure(response: CodexAccountResponse, hint: string | undefined, now: number) {
  const snapshot = matchedCodexQuota(response);
  const keyed = object(snapshot?.rateLimitsByLimitId);
  const legacy = object(snapshot?.rateLimits);
  const candidates = keyed && Object.keys(keyed).length > 0 ? Object.keys(keyed)
    : typeof legacy?.limitId === "string" ? [legacy.limitId] : [];
  const blocked = hint ? [] : candidates.filter(bucket => select(response, bucket, now).blocking);
  const bucket = hint ?? (blocked.length === 1 ? blocked[0] : undefined);
  const { account, limits, blocking } = select(response, bucket, now);
  if (limits && codexSpendControl(limits) === true) return usageLimit(account);
  const minutes = blocking?.windowMinutes;
  const slot = blocking?.native?.endsWith(":secondary") ? "secondary" : "primary";
  const window: LimitWindow = typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes > 0
    ? { kind: minutes === 300 ? "five_hour" : minutes === 10_080 ? "weekly" : "other", minutes, ...(bucket && { bucket }), slot }
    : { kind: "unknown", ...(bucket && { bucket }), ...(blocking && { slot }) };
  return usageLimit(account, window, blocking?.resetAt ?? null);
}

export function codexQuotaProbe(response: CodexAccountResponse, window: LimitWindow, now: number): QuotaProbe {
  const { account, limits, selected, blocking } = select(response, window.bucket, now);
  if (limits && codexSpendControl(limits) === true) {
    return { account, quota: { state: "limited", resetAt: null } };
  }
  if (blocking) return { account, quota: { state: "limited", resetAt: blocking.resetAt } };
  if (limits?.ordinaryUsageAllowed === false) return { account, quota: { state: "limited", resetAt: null } };
  const available = selected && limits?.ordinaryUsageAllowed === true && !selected.rateLimitReachedType;
  return { account, quota: { state: available ? "available" : "unknown" } };
}
