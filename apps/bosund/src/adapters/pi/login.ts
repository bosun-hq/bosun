// Read-only sign-in check and model catalog probe for Pi CLI (never reads ~/.pi/agent/auth.json).
import type { Env } from "../../config.ts";
import { userHome } from "../../config.ts";
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo, LoginState } from "../../runtimes/registry.ts";
import { PiRpcPeer, piLaunchEnv } from "./rpc.ts";

export async function checkPiLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "--list-models"], {
    env: piLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut) return { state: "unknown", method: null, detail: "--list-models timed out" };
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/no models available/i.test(combined)) {
    return { state: "logged_out", method: null, detail: "no models available" };
  }
  if (res.exitCode === 0 && res.stdout.trim().length > 0) {
    return { state: "logged_in", method: "pi", detail: "models available via pi --list-models" };
  }
  return { state: "unknown", method: null, detail: `--list-models exited with ${res.exitCode}` };
}

export interface PiProbeResult {
  login: LoginState;
  models?: RuntimeModel[];
}

export function normalizePiModels(raw: unknown): RuntimeModel[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const provider = typeof row.provider === "string" ? row.provider : "";
    const modelId = typeof row.id === "string" ? row.id : "";
    if (!modelId) continue;
    const id = provider ? `${provider}/${modelId}` : modelId;
    if (seen.has(id)) continue;
    seen.add(id);
    const rawLabel = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
    models.push({
      id,
      label: rawLabel.slice(0, 40),
      ...(models.length === 0 && { default: true }),
    });
    if (models.length >= 32) break;
  }
  return models.length > 0 ? models : undefined;
}

/** Short-lived `pi --mode rpc --no-session` probe for login state and available models. */
export async function probePiRpc(binary: string, env: Env, timeoutMs: number): Promise<PiProbeResult> {
  let peer: PiRpcPeer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("pi rpc probe timed out")), timeoutMs);
  });
  void expired.catch(() => {});
  try {
    peer = await Promise.race([
      PiRpcPeer.open({
        binary,
        cwd: userHome(env),
        env,
        noSession: true,
        withApprovalGate: false,
        onEvent: () => {},
        onExit: () => {},
      }),
      expired,
    ]);
    const data = await Promise.race([peer.request({ type: "get_available_models" }), expired]) as Record<string, unknown> | undefined;
    const list = Array.isArray(data?.models) ? data.models : [];
    if (list.length === 0) return { login: "logged_out" };
    const models = normalizePiModels(list);
    return { login: "logged_in", ...(models && { models }) };
  } catch {
    return { login: "unknown" };
  } finally {
    clearTimeout(timer);
    await peer?.close().catch(() => {});
  }
}
