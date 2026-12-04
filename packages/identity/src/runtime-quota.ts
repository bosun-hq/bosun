import { hmacSha256 } from "@bosun/crypto";
import { base32 } from "./ids.ts";
import type { UsageRuntime } from "./usage-summary.ts";

const encoder = new TextEncoder();

/** The account-key-scoped alias shared by usage history and current quota (§11.5.1). */
export function runtimeQuotaAccountAlias(secret: Uint8Array, runtime: UsageRuntime, localAccount: string): string {
  return "use_" + base32(hmacSha256(secret, encoder.encode(`bosun/usage-account/v1\0${runtime}\0${localAccount}`))).slice(0, 26);
}

/** A stable, non-provider window identifier scoped to the active account key (§11.5.4). */
export function runtimeQuotaWindowId(secret: Uint8Array, alias: string, localIdentity: string): string {
  return "qw_" + base32(hmacSha256(secret, encoder.encode(`bosun/runtime-quota-window/v1\0${alias}\0${localIdentity}`))).slice(0, 26);
}
