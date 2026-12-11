// Discovery's sign-in check for the Antigravity CLI (protocol §10.5): the managed-ACP session-list probe with the agy
// dialect. It never creates a session and never reads the CLI's credential files; the listed rows are discarded unread.
import type { Env } from "../../config.ts";
import { checkManagedAcpLogin, type ManagedAcpLoginResult } from "../managed-acp/login.ts";
import { AGY_DIALECT } from "./dialect.ts";
import type { AgyState } from "./state.ts";

export type AgyLoginResult = ManagedAcpLoginResult;

/** One check; callers cache it (`AgyState.cachedLogin`). */
export function checkAgyLogin(options: {
  binary: string;
  env: Env;
  cwd: string;
  state: AgyState;
  timeoutMs: number;
  close?: { termAfterMs: number; killAfterMs: number };
}): Promise<AgyLoginResult> {
  return checkManagedAcpLogin(AGY_DIALECT, options);
}
