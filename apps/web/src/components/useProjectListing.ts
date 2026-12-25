import { useCallback, useEffect, useState } from "react";
import { LISTING_TTL_MS, projectKey, type BosunDataSource, type MachineId } from "@bosun/client-core";
import type { ProjectWorkspaces } from "@bosun/protocol";

interface Entry { listing?: ProjectWorkspaces; failed: boolean; at: number }

const known = new WeakMap<BosunDataSource, Map<string, Entry>>();
const entriesOf = (source: BosunDataSource) => known.get(source) ?? known.set(source, new Map()).get(source)!;

/** The working trees, branches and commits of a project. Asked for when it is chosen and when the window gets the focus again. */
export function useProjectListing(source: BosunDataSource, target: { machineId: MachineId; projectId: string } | null) {
  const { machineId, projectId } = target ?? {};
  const key = machineId && projectId ? projectKey(machineId, projectId) : null;
  const [, setAnswers] = useState(0);

  const ask = useCallback(async (again: boolean) => {
    if (!key || !source.machineTools) return;
    const entries = entriesOf(source);
    const last = entries.get(key);
    if (!again && last?.listing && Date.now() - last.at < LISTING_TTL_MS) return;
    const answer = await source.machineTools.projectWorkspaces(machineId!, projectId!).then(
      listing => ({ listing, failed: false }),
      () => ({ ...(last?.listing && { listing: last.listing }), failed: true }),
    );
    entries.set(key, { ...answer, at: Date.now() });
    setAnswers(n => n + 1);
  }, [source, key, machineId, projectId]);

  useEffect(() => {
    void ask(false);
    const again = () => void ask(true);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [ask]);

  const entry = key ? entriesOf(source).get(key) : undefined;
  return { listing: entry?.listing, failed: entry?.failed ?? false, recheck: () => void ask(true) };
}
