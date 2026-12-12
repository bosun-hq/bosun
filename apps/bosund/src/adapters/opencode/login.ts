// Read-only sign-in check for OpenCode CLI using `opencode auth list` (never reads credential files).
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";

export async function checkOpencodeLogin(ctx: LoginContext): Promise<LoginInfo> {
  const env = runtimeEnv(scrubRuntimeLaunchEnv(ctx.env)) as Record<string, string>;
  const res = await ctx.run([ctx.binary, "auth", "list"], { env, timeoutMs: ctx.timeoutMs });
  if (res.timedOut) return { state: "unknown", method: null, detail: "auth list timed out" };
  if (res.exitCode !== 0) return { state: "unknown", method: null, detail: `auth list exited with ${res.exitCode}` };
  const lines = res.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.some(line => /no authenticated integrations|no credentials|not logged in/i.test(line))) {
    return { state: "logged_out", method: null, detail: "no authenticated integrations" };
  }
  return { state: "logged_in", method: "opencode", detail: `${lines.length} authenticated integration(s)` };
}
