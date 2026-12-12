// Read-only sign-in check for Grok Build CLI using `grok models` (never reads credential files).
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { grokLaunchEnv } from "./dialect.ts";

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
