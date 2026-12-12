// Read-only sign-in check (`cursor-agent status --format json`) and session-free ACP model probe
// (`cursor/list_available_models`) for Cursor Agent CLI. Never reads credential files.
import type { Env } from "../../config.ts";
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { object } from "../acp/peer.ts";
import { probeAcpInitialize } from "../managed-acp/probe-init.ts";
import { CURSOR_DIALECT, cursorLaunchEnv } from "./dialect.ts";

export async function checkCursorLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "status", "--format", "json"], {
    env: cursorLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut) return { state: "unknown", method: null, detail: "status check timed out" };
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    if (parsed.isAuthenticated === true || parsed.status === "authenticated") {
      return { state: "logged_in", method: "cursor", detail: "authenticated via status" };
    }
    if (parsed.isAuthenticated === false || parsed.status === "unauthenticated") {
      return { state: "logged_out", method: null, detail: "not logged in" };
    }
  } catch {
    const text = `${res.stdout}\n${res.stderr}`.toLowerCase();
    if (text.includes("not logged in") || text.includes("unauthenticated")) {
      return { state: "logged_out", method: null, detail: "not logged in" };
    }
    if (text.includes("logged in")) {
      return { state: "logged_in", method: "cursor", detail: "authenticated via status" };
    }
  }
  return { state: "unknown", method: null, detail: `status exited with ${res.exitCode}` };
}

/** Parse Cursor's session-free `cursor/list_available_models` response into Bosun's model list. */
export function parseCursorModels(raw: unknown): RuntimeModel[] | undefined {
  const list = object(raw).models;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const row = object(entry);
    const id = typeof row.value === "string" ? row.value.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
    models.push({
      id,
      label: name.slice(0, 40),
      ...(models.length === 0 && { default: true }),
    });
    if (models.length >= 32) break;
  }
  return models.length > 0 ? models : undefined;
}

export async function probeCursorModels(binary: string, env: Env, timeoutMs: number): Promise<RuntimeModel[] | undefined> {
  return probeAcpInitialize(CURSOR_DIALECT, binary, env, Math.min(timeoutMs, 8_000), async (_initialized, peer) => {
    const reply = await peer.request("cursor/list_available_models", {});
    return parseCursorModels(reply);
  });
}
