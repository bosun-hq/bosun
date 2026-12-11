// Discovery's sign-in check for a managed ACP runtime (protocol §10.5). It never creates a session and never reads the
// CLI's credential files: a short-lived process answers `initialize`, the reported version passes the version gate
// first, and only then does `session/list` tell signed in (a result) from signed out (`-32000`). The listed rows are
// discarded unread and never logged.
import type { Env } from "../../config.ts";
import { object } from "../acp/peer.ts";
import type { ManagedAcpDialect } from "./dialect.ts";
import { openManagedAcpPeer } from "./launch.ts";
import type { ManagedAcpLogin, ManagedAcpState, VersionGate } from "./state.ts";

export type LoginDialect = Pick<ManagedAcpDialect, "displayName" | "launch" | "authenticationRequired">;

export interface ManagedAcpLoginResult {
  login: ManagedAcpLogin;
  /** The version `initialize` reported, when it answered. */
  version: string | null;
  /** Set when the reported version may not run; `session/list` was then never sent. */
  gate?: VersionGate;
}

/** One check; callers cache it (`ManagedAcpState.cachedLogin`). */
export async function checkManagedAcpLogin(dialect: LoginDialect, options: {
  binary: string;
  env: Env;
  cwd: string;
  state: ManagedAcpState;
  timeoutMs: number;
  close?: { termAfterMs: number; killAfterMs: number };
}): Promise<ManagedAcpLoginResult> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort(new Error(`${dialect.displayName} sign-in check timed out`));
      reject(new Error("timeout"));
    }, options.timeoutMs);
  });
  void expired.catch(() => {});
  let peer: Awaited<ReturnType<typeof openManagedAcpPeer>> | undefined;
  // The saved quarantine is read again before every process open.
  options.state.beforeOpen();
  try {
    peer = await Promise.race([openManagedAcpPeer(dialect, {
      binary: options.binary, env: options.env, cwd: options.cwd, signal: abort.signal,
      ...(options.close && { close: options.close }),
      onMessage: message => {
        // The check answers no request: a permission or file request here is refused.
        if (typeof message.id === "number" || typeof message.id === "string") peer?.reject(message.id, -32601, "Unsupported ACP request");
      },
      onExit: () => {},
    }), expired]);
    const initialized = object(await Promise.race([peer.request("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "bosun", version: "0.1.0" },
    }), expired]));
    const reported = object(initialized.agentInfo).version;
    const version = typeof reported === "string" ? reported : null;
    const gate = initialized.protocolVersion === 1 ? options.state.versionGate(version) : options.state.versionGate(null);
    if (gate) return { login: "unknown", version, gate };
    try {
      await Promise.race([peer.request("session/list", { cwd: options.cwd }), expired]);
      return { login: "logged_in", version };
    } catch (error) {
      return { login: dialect.authenticationRequired(error) ? "logged_out" : "unknown", version };
    }
  } catch {
    return { login: "unknown", version: null };
  } finally {
    clearTimeout(timer);
    await peer?.close().catch(() => {});
  }
}
