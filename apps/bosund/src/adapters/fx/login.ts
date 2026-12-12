// Read-only sign-in check for fx CLI using `fx status --json` (never reads credential files).
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { fxLaunchEnv } from "./dialect.ts";

export async function checkFxLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "status", "--json"], {
    env: fxLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut) return { state: "unknown", method: null, detail: "status check timed out" };
  if (res.exitCode !== 0) return { state: "unknown", method: null, detail: `status exited with ${res.exitCode}` };
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    const auth = parsed.auth;
    if (auth === "missing" || auth === null || auth === "") {
      return { state: "logged_out", method: null, detail: "no provider credentials configured" };
    }
    if (typeof auth === "string") {
      return { state: "logged_in", method: auth, detail: `authenticated via ${auth}` };
    }
  } catch {
    return { state: "unknown", method: null, detail: "unparsable fx status output" };
  }
  return { state: "unknown", method: null, detail: "unknown fx auth state" };
}
