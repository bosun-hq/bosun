// Read-only sign-in check and model catalog probe for Pi CLI (never reads ~/.pi/agent/auth.json).
import type { Env } from "../../config.ts";
import { userHome } from "../../config.ts";
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo, LoginState } from "../../runtimes/registry.ts";
import { PiRpcPeer, piLaunchEnv } from "./rpc.ts";

export interface PiReportedModel {
  provider: string;
  id: string;
  name?: string;
}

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

export function extractReportedPiModels(raw: unknown): PiReportedModel[] {
  if (!Array.isArray(raw)) return [];
  const out: PiReportedModel[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const provider = typeof row.provider === "string" ? row.provider : "";
    const id = typeof row.id === "string" ? row.id : "";
    if (!id) continue;
    out.push({
      provider,
      id,
      ...(typeof row.name === "string" && row.name.trim() && { name: row.name.trim() }),
    });
  }
  return out;
}

/**
 * Resolve a `provider/modelId` slug using the exact `{ provider, id }` pairs reported by Pi's
 * `get_available_models`, falling back to splitting on the first `/` when not in the list.
 */
export function resolvePiModelSlug(
  slug: string,
  reported: readonly PiReportedModel[],
): { provider?: string; modelId: string } {
  for (const entry of reported) {
    const full = entry.provider ? `${entry.provider}/${entry.id}` : entry.id;
    if (full === slug || (!entry.provider && entry.id === slug)) {
      return { ...(entry.provider && { provider: entry.provider }), modelId: entry.id };
    }
  }
  const slash = slug.indexOf("/");
  if (slash > 0 && slash < slug.length - 1) {
    return { provider: slug.slice(0, slash), modelId: slug.slice(slash + 1) };
  }
  return { modelId: slug };
}

export function normalizePiModels(raw: unknown): RuntimeModel[] | undefined {
  const reported = extractReportedPiModels(raw);
  if (reported.length === 0) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const row of reported) {
    const id = row.provider ? `${row.provider}/${row.id}` : row.id;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: (row.name ?? id).slice(0, 40),
      ...(models.length === 0 && { default: true }),
    });
    if (models.length >= 32) break;
  }
  return models.length > 0 ? models : undefined;
}

/** Best-effort parser for `pi --list-models` tabular/line fallback output. */
export async function parsePiListModels(ctx: LoginContext): Promise<RuntimeModel[] | undefined> {
  const res = await ctx.run([ctx.binary, "--list-models"], {
    env: piLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut || res.exitCode !== 0) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const raw of res.stdout.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed || /^provider\b/i.test(trimmed) || /^-+$/.test(trimmed) || /no models available/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    const id = cols.length >= 2 && !cols[0]!.includes("/")
      ? `${cols[0]}/${cols[1]}`
      : cols[0]!;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: id.slice(0, 40), ...(models.length === 0 && { default: true }) });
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
