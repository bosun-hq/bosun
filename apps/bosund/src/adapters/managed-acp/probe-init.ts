// Passive session-free ACP `initialize` probe helper for managed-ACP runtimes that advertise models
// on `initialize` or via a session-free extension RPC (never opens a session or triggers login).
import type { Env } from "../../config.ts";
import { userHome } from "../../config.ts";
import { object, type Peer } from "../acp/peer.ts";
import type { ManagedAcpDialect } from "./dialect.ts";
import { openManagedAcpPeer } from "./launch.ts";

type Json = Record<string, unknown>;

export async function probeAcpInitialize<T>(
  dialect: ManagedAcpDialect<unknown>,
  binary: string,
  env: Env,
  timeoutMs: number,
  read: (initialized: Json, peer: Peer) => Promise<T>,
): Promise<T | undefined> {
  const abort = new AbortController();
  let peer: Peer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${dialect.displayName} ACP probe timed out`);
      abort.abort(err);
      reject(err);
    }, timeoutMs);
  });
  void expired.catch(() => {});
  try {
    peer = await Promise.race([
      openManagedAcpPeer(dialect, {
        binary,
        env,
        cwd: userHome(env),
        signal: abort.signal,
        close: dialect.launch.close,
        onMessage: () => {},
        onExit: () => {},
      }),
      expired,
    ]);
    const initialized = object(await Promise.race([
      peer.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "bosun", version: "0.1.0" },
      }),
      expired,
    ]));
    return await Promise.race([read(initialized, peer), expired]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    await peer?.close().catch(() => {});
  }
}
