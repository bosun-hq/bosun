// Read-only sign-in check for Cursor Agent CLI using `agent status --format json` (never reads credential files).
import type { LoginContext, LoginInfo } from "../../runtimes/registry.ts";
import { cursorLaunchEnv } from "./dialect.ts";

export async function checkCursorLogin(ctx: LoginContext): Promise<LoginInfo> {
  const res = await ctx.run([ctx.binary, "status", "--format", "json"], {
    env: cursorLaunchEnv(ctx.env),
    timeoutMs: ctx.timeoutMs,
  });
  if (res.timedOut) return { state: "unknown", method: null, detail: "status check timed out" };
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    if (parsed.isAuthenticated === true || parsed.status === "authenticated") {
      return { state: "logged_in", method: "cursor", detail: "authenticated via agent status" };
    }
    if (parsed.isAuthenticated === false || parsed.status === "unauthenticated") {
      return { state: "logged_out", method: null, detail: "not logged in" };
    }
  } catch {
    // Fall back to text output if an older CLI ignored `--format json`.
    const text = `${res.stdout}\n${res.stderr}`.toLowerCase();
    if (text.includes("not logged in") || text.includes("unauthenticated")) {
      return { state: "logged_out", method: null, detail: "not logged in" };
    }
    if (text.includes("logged in")) {
      return { state: "logged_in", method: "cursor", detail: "authenticated via agent status" };
    }
  }
  return { state: "unknown", method: null, detail: `status exited with ${res.exitCode}` };
}
