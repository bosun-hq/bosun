// Read-only sign-in check for Muse Code CLI using `muse usage` (never reads credential files).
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
