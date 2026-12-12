// Read-only sign-in check (`muse usage`) and optional model probe (`muse models --json`) for Muse Code CLI.
// Runs with `MUSE_NO_AUTO_UPDATE=1` and never reads credential files.
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { museLaunchEnv } from "./dialect.ts";

export async function checkMuseLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "usage"], { env: museLaunchEnv(ctx.env), timeoutMs: ctx.timeoutMs });
  if (res.timedOut) return { state: "unknown", method: null, detail: "usage check timed out" };
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/not logged in|run `muse login`|log in to muse/i.test(combined)) {
    return { state: "logged_out", method: null, detail: "not logged in" };
  }
  if (res.exitCode === 0) {
    return { state: "logged_in", method: "muse", detail: "authenticated via muse usage" };
  }
  return { state: "unknown", method: null, detail: `usage exited with ${res.exitCode}` };
}

/** Parse `muse models --json` output when supported by the installed CLI. */
export function parseMuseModels(stdout: string): RuntimeModel[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).models))
      ? (parsed as Record<string, unknown>).models as unknown[]
      : undefined;
  if (!list || list.length === 0) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.modelId === "string" ? row.modelId.trim()
      : typeof row.id === "string" ? row.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.displayLabel === "string" && row.displayLabel.trim() ? row.displayLabel.trim()
      : typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
    models.push({
      id,
      label: label.slice(0, 40),
      ...(row.isDefault === true && { default: true }),
    });
    if (models.length >= 32) break;
  }
  if (models.length > 0 && !models.some(m => m.default)) models[0]!.default = true;
  return models.length > 0 ? models : undefined;
}

export async function probeMuseModels(ctx: LoginContext): Promise<RuntimeModel[] | undefined> {
  const res = await ctx.run([ctx.binary, "models", "--json"], { env: museLaunchEnv(ctx.env), timeoutMs: ctx.timeoutMs });
  if (res.timedOut || res.exitCode !== 0) return undefined;
  return parseMuseModels(res.stdout);
}
