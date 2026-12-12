// Read-only sign-in check (`kiro-cli whoami --format json`) and upfront model probe
// (`kiro-cli chat --list-models --format json`) for Kiro CLI. Never reads credential files.
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { kiroLaunchEnv } from "./dialect.ts";

export async function checkKiroLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "whoami", "--format", "json"], {
    env: kiroLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut) return { state: "unknown", method: null, detail: "whoami timed out" };
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/not logged in|unauthenticated|no active session|please log in/i.test(combined)) {
    return { state: "logged_out", method: null, detail: "not logged in" };
  }
  if (res.exitCode !== 0) {
    return { state: "logged_out", method: null, detail: `whoami exited with ${res.exitCode}` };
  }
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    if (parsed.loggedIn === false || parsed.authenticated === false || parsed.status === "unauthenticated") {
      return { state: "logged_out", method: null, detail: "not logged in" };
    }
    return { state: "logged_in", method: "kiro", detail: "authenticated via kiro-cli whoami" };
  } catch {
    if (res.stdout.trim().length > 0) {
      return { state: "logged_in", method: "kiro", detail: "authenticated via kiro-cli whoami" };
    }
    return { state: "unknown", method: null, detail: "empty whoami output" };
  }
}

/** Parse `kiro-cli chat --list-models --format json` stdout into Bosun's model list. */
export function parseKiroModels(stdout: string): RuntimeModel[] | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.models)) return undefined;
  const defaultId = typeof parsed.default_model === "string" ? parsed.default_model : undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.models) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.model_id === "string" ? row.model_id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.model_name === "string" && row.model_name.trim() ? row.model_name.trim() : id;
    models.push({
      id,
      label: label.slice(0, 40),
      ...(defaultId ? (id === defaultId && { default: true }) : (models.length === 0 && { default: true })),
    });
    if (models.length >= 32) break;
  }
  if (models.length > 0 && !models.some(m => m.default)) models[0]!.default = true;
  return models.length > 0 ? models : undefined;
}

export async function probeKiroModels(ctx: LoginContext): Promise<RuntimeModel[] | undefined> {
  const res = await ctx.run([ctx.binary, "chat", "--list-models", "--format", "json"], {
    env: kiroLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut || res.exitCode !== 0) return undefined;
  return parseKiroModels(res.stdout);
}
