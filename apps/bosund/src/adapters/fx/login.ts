// Read-only sign-in check (`fx status --json`) and upfront model probe (`fx models --json`) for fx CLI.
// Never reads credential files.
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { fxLaunchEnv } from "./dialect.ts";

export interface FxStatusInfo {
  login: LoginInfo;
  defaultModel?: string;
}

export async function readFxStatus(ctx: LoginContext): Promise<FxStatusInfo> {
  const res = await ctx.run([ctx.binary, "status", "--json"], {
    env: fxLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut) return { login: { state: "unknown", method: null, detail: "status check timed out" } };
  if (res.exitCode !== 0) return { login: { state: "unknown", method: null, detail: `status exited with ${res.exitCode}` } };
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    const auth = parsed.auth;
    const defaultModel = typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : undefined;
    if (auth === "missing" || auth === null || auth === "") {
      return { login: { state: "logged_out", method: null, detail: "no provider credentials configured" }, ...(defaultModel && { defaultModel }) };
    }
    if (typeof auth === "string") {
      return { login: { state: "logged_in", method: auth, detail: `authenticated via ${auth}` }, ...(defaultModel && { defaultModel }) };
    }
  } catch {
    return { login: { state: "unknown", method: null, detail: "unparsable fx status output" } };
  }
  return { login: { state: "unknown", method: null, detail: "unknown fx auth state" } };
}

export async function checkFxLogin(ctx: LoginContext): Promise<LoginInfo> {
  return (await readFxStatus(ctx)).login;
}

/** Parse `fx models --json` (`{ ids: string[] }`) into Bosun's model list. */
export function parseFxModels(stdout: string, defaultModel?: string): RuntimeModel[] | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.ids)) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.ids) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: id.slice(0, 40),
      ...(defaultModel ? (id === defaultModel && { default: true }) : (models.length === 0 && { default: true })),
    });
    if (models.length >= 32) break;
  }
  if (models.length > 0 && !models.some(m => m.default)) models[0]!.default = true;
  return models.length > 0 ? models : undefined;
}

export async function probeFxModels(ctx: LoginContext, defaultModel?: string): Promise<RuntimeModel[] | undefined> {
  const res = await ctx.run([ctx.binary, "models", "--json"], {
    env: fxLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut || res.exitCode !== 0) return undefined;
  return parseFxModels(res.stdout, defaultModel);
}
