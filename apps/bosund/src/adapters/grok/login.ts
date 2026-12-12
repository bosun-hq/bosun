// Read-only sign-in check and session-free ACP model probe for Grok Build CLI.
// Reads `initialize._meta.modelState` (with `x.ai/models/list` fallback) without opening a session
// and never reads credential files.
import type { Env } from "../../config.ts";
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { object } from "../acp/peer.ts";
import { probeAcpInitialize } from "../managed-acp/probe-init.ts";
import { GROK_DIALECT, grokLaunchEnv } from "./dialect.ts";

export async function checkGrokLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "models"], { env: grokLaunchEnv(ctx.env), timeoutMs: ctx.timeoutMs });
  if (res.timedOut) return { state: "unknown", method: null, detail: "models check timed out" };
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/not authenticated|not logged in|authentication required/i.test(combined)) {
    return { state: "logged_out", method: null, detail: "not authenticated" };
  }
  if (res.exitCode === 0 && res.stdout.trim().length > 0) {
    return { state: "logged_in", method: "grok", detail: "authenticated via grok models" };
  }
  return { state: "unknown", method: null, detail: `models exited with ${res.exitCode}` };
}

/** Parse Grok's ACP `modelState` (`availableModels`, `currentModelId`) into Bosun's model list. */
export function parseGrokModelState(raw: unknown): RuntimeModel[] | undefined {
  const state = object(raw);
  const list = state.availableModels;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const current = typeof state.currentModelId === "string" ? state.currentModelId : undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const row = object(entry);
    const id = typeof row.modelId === "string" ? row.modelId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
    models.push({
      id,
      label: label.slice(0, 40),
      ...(current ? (id === current && { default: true }) : (models.length === 0 && { default: true })),
    });
    if (models.length >= 32) break;
  }
  if (models.length > 0 && !models.some(m => m.default)) models[0]!.default = true;
  return models.length > 0 ? models : undefined;
}

export async function probeGrokModels(binary: string, env: Env, timeoutMs: number): Promise<RuntimeModel[] | undefined> {
  return probeAcpInitialize(GROK_DIALECT, binary, env, Math.min(timeoutMs, 8_000), async (initialized, peer) => {
    const fromInit = parseGrokModelState(object(initialized._meta).modelState);
    if (fromInit) return fromInit;
    const reply = await peer.request("x.ai/models/list", {}).catch(() => undefined);
    return parseGrokModelState(object(reply).result ?? reply);
  });
}
