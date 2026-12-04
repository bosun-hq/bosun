import type { InteractivePreviewPort } from "./preview-bridge";
import type { ConnectionState, MachineId, ThreadId } from "./types";

export type DiscoveredListener = {
  listener: string;
  port: number;
  expiresAt: number;
};

export type VerifiedServerSnapshot = {
  threadId: ThreadId;
  machineId: MachineId;
  /** Freshness of the discovery reply, including an empty inventory. */
  expiresAt: number;
  listeners: readonly DiscoveredListener[];
};

export type DevelopmentPortTarget = { threadId: ThreadId; machineId: MachineId };

export interface DevelopmentPorts {
  /** Optional: a listener-scoped stream lease plus a loopback host, which make the preview tab
   * interactive. Without it the tab shows the text snapshot. */
  readonly interactive?: InteractivePreviewPort | undefined;
  watch(target: DevelopmentPortTarget, publish: (snapshot: VerifiedServerSnapshot | undefined) => void): () => void;
  preview(target: DevelopmentPortTarget, listener: DiscoveredListener): Promise<string>;
  stop(target: DevelopmentPortTarget, listener: DiscoveredListener): Promise<void>;
}

export interface ServerDiscoverySource {
  readonly developmentPorts?: DevelopmentPorts | undefined;
  /** Reactive read of a reply verified against the current thread writer. The source clears
   * its reply on disconnect or writer change and waits for a new authenticated response. */
  serverSnapshot?(threadId: ThreadId): VerifiedServerSnapshot | undefined;
}

export type ServerDiscovery =
  | { state: "offline" | "unavailable" | "stale" | "empty" }
  | { state: "discovered"; listeners: readonly DiscoveredListener[] };

export function serverDiscovery(
  snapshot: VerifiedServerSnapshot | undefined,
  selected: { threadId: ThreadId; machineId: MachineId; online: boolean | undefined },
  connection: ConnectionState,
  now: number,
): ServerDiscovery {
  if (connection !== "connected" || selected.online === false) return { state: "offline" };
  if (!snapshot || snapshot.threadId !== selected.threadId || snapshot.machineId !== selected.machineId) {
    return { state: "unavailable" };
  }
  if (!(snapshot.expiresAt > now)) return { state: "stale" };
  if (snapshot.listeners.length === 0) return { state: "empty" };

  const listeners = snapshot.listeners.filter((listener) => listener.expiresAt > now);
  return listeners.length ? { state: "discovered", listeners } : { state: "stale" };
}
