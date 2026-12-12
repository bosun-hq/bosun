import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../../config.ts";
import { object, type Peer } from "../acp/peer.ts";
import { AGY_DIALECT } from "../agy/dialect.ts";
import type { AgyState } from "../agy/state.ts";
import { openPeer } from "../dsh/launch.ts";
import { catalogOptions, type ManagedAcpCatalog } from "./catalog.ts";
import { openManagedAcpPeer } from "./launch.ts";

/** A discovery session has no client capabilities, tools, or prompt. */
export async function probeCatalog(catalog: ManagedAcpCatalog, version: string, binary: string, env: Env,
  timeoutMs: number, agy?: AgyState) {
  const cached = catalog.models(version);
  if (cached) return cached;
  const cwd = await mkdtemp(join(tmpdir(), "bosun-catalog-"));
  const abort = new AbortController();
  let peer: Peer | undefined;
  const timer = setTimeout(() => abort.abort(new Error("catalog timeout")), timeoutMs);
  const expired = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(abort.signal.reason)));
  void expired.catch(() => {});
  try {
    const launch = { binary, env, cwd, signal: abort.signal, onExit() {},
      onMessage(message: Record<string, unknown>) {
        if (typeof message.id === "string" || typeof message.id === "number") peer?.reject(message.id, -32601, "Unsupported ACP request");
      } };
    agy?.beforeOpen();
    peer = await (agy ? openManagedAcpPeer(AGY_DIALECT, launch) : openPeer(launch));
    const request = async (method: string, params: object) => object(await Promise.race([peer!.request(method, params), expired]));
    const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "bosun", version: "0.1.0" } });
    if (initialized.protocolVersion !== 1 || (agy && (object(initialized.agentInfo).version !== version || agy.versionGate(version)))) return;
    const result = await request("session/new", { cwd, mcpServers: [] });
    if (typeof result.sessionId !== "string") return;
    const capabilities = object(object(initialized.agentCapabilities).sessionCapabilities);
    const method = capabilities.delete ? "session/delete" : capabilities.close ? "session/close" : undefined;
    if (method) await request(method, { sessionId: result.sessionId }).catch(() => {});
    if (abort.signal.aborted || agy?.versionGate(version)) return;
    catalog.observe(version, "new", catalogOptions(result));
    return catalog.models(version);
  } catch { return undefined; }
  finally {
    clearTimeout(timer);
    try { await peer?.close(); } finally { await rm(cwd, { recursive: true, force: true }); }
  }
}
