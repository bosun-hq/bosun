// Read-only sign-in check for Kiro CLI using `kiro-cli whoami --format json` (never reads credential files).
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
