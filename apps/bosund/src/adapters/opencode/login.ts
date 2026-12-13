// Read-only sign-in check (`opencode auth list`) and passive model catalog probe (`opencode models`) for OpenCode CLI.
// Never reads credential files.
import type { RuntimeModel } from "../../inventory/types.ts";
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { opencodeLaunchEnv } from "./server.ts";

export async function checkOpencodeLogin(ctx: LoginContext): Promise<LoginInfo> {
  const env = opencodeLaunchEnv(ctx.env);
  const res = await ctx.run([ctx.binary, "auth", "list"], { env, timeoutMs: ctx.timeoutMs });
  if (res.timedOut) return { state: "unknown", method: null, detail: "auth list timed out" };
  if (res.exitCode !== 0) return { state: "unknown", method: null, detail: `auth list exited with ${res.exitCode}` };
  const lines = res.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.some(line => /no authenticated integrations|no credentials|not logged in/i.test(line))) {
    return { state: "logged_out", method: null, detail: "no authenticated integrations" };
  }
  return { state: "logged_in", method: "opencode", detail: `${lines.length} authenticated integration(s)` };
}

const MODEL_ID_LINE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*$/i;

/**
 * Parse `opencode models` stdout (`provider/model` lines) into Bosun's 32-model picker budget.
 * Interleaves across providers (putting `opencode` first) so a single verbose provider never crowds out others.
 */
export function parseOpencodeModels(stdout: string): RuntimeModel[] | undefined {
  const byProvider = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const raw of stdout.split("\n")) {
    const id = raw.trim();
    if (!id || !MODEL_ID_LINE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const provider = id.slice(0, id.indexOf("/"));
    let bucket = byProvider.get(provider);
    if (!bucket) {
      bucket = [];
      byProvider.set(provider, bucket);
    }
    bucket.push(id);
  }
  if (byProvider.size === 0) return undefined;

  const providers = [...byProvider.keys()].sort((a, b) => (a === "opencode" ? -1 : b === "opencode" ? 1 : a.localeCompare(b)));
  const ordered: string[] = [];
  let round = 0;
  while (ordered.length < 32) {
    let added = false;
    for (const provider of providers) {
      const bucket = byProvider.get(provider)!;
      if (round < bucket.length) {
        ordered.push(bucket[round]!);
        added = true;
        if (ordered.length >= 32) break;
      }
    }
    if (!added) break;
    round++;
  }

  // OpenCode lists its models alphabetically. Keep a native -free option selectable
  // when truncation would hide every one, without changing the default or other providers' slots.
  const free = byProvider.get("opencode")?.find(id => id.endsWith("-free"));
  if (free && !ordered.includes(free)) {
    const slot = ordered.findLastIndex(id => id.startsWith("opencode/"));
    if (slot > 0) ordered[slot] = free;
  }

  return ordered.map((id, index) => {
    const slash = id.indexOf("/");
    const shortName = slash > 0 ? id.slice(slash + 1) : id;
    return {
      id,
      label: shortName.slice(0, 40),
      ...(index === 0 && { default: true }),
    };
  });
}

export async function probeOpencodeModels(ctx: LoginContext): Promise<RuntimeModel[] | undefined> {
  const env = opencodeLaunchEnv(ctx.env);
  const res = await ctx.run([ctx.binary, "models"], { env, timeoutMs: ctx.timeoutMs });
  if (res.timedOut || res.exitCode !== 0) return undefined;
  return parseOpencodeModels(res.stdout);
}
