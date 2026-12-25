import { useState } from "react";
import type { BosunDataSource, MachineId } from "@bosun/client-core";

/** Lets a machine look again whether its agents are signed in. `run` is missing where that cannot be asked for. */
export function useRecheck(source: BosunDataSource, machineId: MachineId): { busy: boolean; failed: boolean; run: (() => Promise<void>) | undefined } {
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const run = async () => {
    setState("busy");
    try {
      await source.refreshRuntimes!(machineId);
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return { busy: state === "busy", failed: state === "failed", run: source.refreshRuntimes ? run : undefined };
}
