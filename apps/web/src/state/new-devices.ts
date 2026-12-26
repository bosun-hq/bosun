import { useCallback, useEffect, useMemo, useState } from "react";
import type { BosunDataSource, DeviceRosterItem } from "@bosun/client-core";

interface Seen {
  since: number;
  devices: string[];
}

/** The app and the background service of one computer join one after the other. */
const SAME_COMPUTER_MS = 10 * 60_000;
/** Clocks of two devices may differ by this much. */
const CLOCK_SKEW_MS = 3_600_000;
const slotFor = (accountId: string) => `bosun:seen-devices:v1:${accountId}`;

function load(accountId: string): Seen | null {
  try {
    const seen = JSON.parse(window.localStorage.getItem(slotFor(accountId)) ?? "null") as Seen | null;
    return seen && typeof seen.since === "number" && Array.isArray(seen.devices) ? seen : null;
  } catch {
    return null;
  }
}

function save(accountId: string, seen: Seen): void {
  try {
    window.localStorage.setItem(slotFor(accountId), JSON.stringify(seen));
  } catch {
    // The notice then comes back after a reload.
  }
}

/** Devices that got into the account since this one is in it, until the person has seen them. */
export function useNewDevices(source: BosunDataSource): { devices: DeviceRosterItem[]; acknowledge: (devices: readonly string[]) => void } {
  const accountId = source.mode === "live" ? source.accountId : undefined;
  const roster = source.devices();
  const synced = roster.some(d => d.current);
  const [seen, setSeen] = useState<{ accountId: string; seen: Seen } | null>(null);

  useEffect(() => {
    if (!accountId || !synced || seen?.accountId === accountId) return;
    const known = load(accountId) ?? { since: Date.now(), devices: roster.map(d => d.device) };
    save(accountId, known);
    setSeen({ accountId, seen: known });
    // The first list of an account counts as seen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, synced, seen]);

  const local = source.machines().find(m => m.isLocal)?.id;
  // Its background service joins a moment before the app hears that it is on the same computer.
  const own = roster.find(d => d.current);
  const devices = useMemo(() => {
    if (!accountId || seen?.accountId !== accountId) return [];
    return roster.filter(
      d =>
        d.revokedAt === undefined &&
        !d.current &&
        d.device !== local &&
        !(local === undefined && d.role === "machine" && d.name === own?.name && Math.abs(d.addedAt - own.addedAt) <= SAME_COMPUTER_MS) &&
        d.addedAt > seen.seen.since - CLOCK_SKEW_MS &&
        !seen.seen.devices.includes(d.device),
    );
  }, [accountId, roster, seen, local, own]);

  const acknowledge = useCallback(
    (added: readonly string[]) => {
      if (!accountId) return;
      setSeen(prev => {
        if (prev?.accountId !== accountId) return prev;
        // Another window may have added to it.
        const devices = new Set([...prev.seen.devices, ...(load(accountId)?.devices ?? []), ...added]);
        const next = { ...prev.seen, devices: [...devices] };
        save(accountId, next);
        return { accountId, seen: next };
      });
    },
    [accountId],
  );
  return { devices, acknowledge };
}

/** The first of the new devices, with the other entry of the same computer when there is one. */
export function newComputer(fresh: readonly DeviceRosterItem[], roster: readonly DeviceRosterItem[], unnamed: string): DeviceRosterItem[] {
  const [first] = fresh;
  if (!first) return [];
  const partner = first.name === unnamed ? undefined : roster.find(d =>
    d.device !== first.device && d.role !== first.role && d.revokedAt === undefined && !d.current
    && d.name === first.name && Math.abs(d.addedAt - first.addedAt) <= SAME_COMPUTER_MS);
  return partner ? [first, partner] : [first];
}
