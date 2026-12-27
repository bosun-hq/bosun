import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, MonitorSmartphone } from "lucide-react";
import { removalNote, type BosunDataSource, type DeviceRosterItem } from "@bosun/client-core";
import { RemoveDialog, useRemovals } from "../settings/device-dialogs.tsx";
import { newComputer, useNewDevices } from "../state/new-devices.ts";
import { ActionButton } from "./kit.tsx";

export const UNNAMED = "未命名设备";

/**
 * Splits what the account lists into the devices a person knows, and leftovers of earlier sign-ins:
 * enrollments of a machine that has a newer one,
 * clients that are not there and have no name, or the name of a newer entry. Nothing is removed.
 */
export function splitDevices(active: readonly DeviceRosterItem[], replaced: Pick<ReadonlySet<string>, "has"> = new Set()): { shown: DeviceRosterItem[]; old: DeviceRosterItem[] } {
  const shown: DeviceRosterItem[] = [];
  const old: DeviceRosterItem[] = [];
  for (const dev of active) {
    const leftover =
      dev.role === "client" &&
      !dev.current &&
      dev.online !== true &&
      (dev.name === UNNAMED ||
        active.some(
          other =>
            other !== dev &&
            other.role === "client" &&
            other.name === dev.name &&
            other.platform === dev.platform &&
            (other.current || other.online === true || other.addedAt > dev.addedAt),
        ));
    (leftover || replaced.has(dev.device) ? old : shown).push(dev);
  }
  return { shown, old };
}

/** Folded away: the person may look through them, and nobody has to. */
export function OldDevices({ count, children }: { count: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  if (count === 0) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="bosun-old-devices">
      <button
        type="button"
        className="bosun-old-devices__toggle"
        data-testid="old-devices-toggle"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <Chevron size={14} strokeWidth={1.8} aria-hidden="true" />
        <span>旧设备</span>
        <span className="tabular">{count}</span>
      </button>
      {open && children}
    </div>
  );
}

/** Long enough to read, and it is on the account page afterwards. */
export const NEW_DEVICE_NOTICE_MS = 12_000;
/** Right after connecting, the background service of this very computer is not known as such yet. */
export const NEW_COMPUTER_WAIT_MS = 5_000;

/** Tells the person that a device got into the account, since nobody had to agree to it. One notice for each computer. */
export function NewDeviceNotice({ source }: { source: BosunDataSource }) {
  const { devices, acknowledge } = useNewDevices(source);
  const { removalOf, remove } = useRemovals(source);
  const [asking, setAsking] = useState(false);
  const [held, setHeld] = useState(false);
  const roster = source.devices();
  const entries = newComputer(devices, roster, UNNAMED);
  const device = entries.find(d => d.role === "machine") ?? entries[0];
  const ids = entries.map(d => d.device).join(" ");
  const removal = entries.map(d => removalOf(d.device)).find(Boolean);
  const joined = device?.role === "machine" ? device.device : undefined;
  const [known, setKnown] = useState<string>();
  useEffect(() => {
    if (!joined) return;
    const timer = setTimeout(() => setKnown(joined), NEW_COMPUTER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [joined]);
  const early = joined !== undefined && known !== joined;
  const waits = Boolean(ids) && !early && !asking && !held && !removal;
  useEffect(() => {
    if (!waits) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Only the time in which somebody could read it counts.
    const start = () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") timer = setTimeout(() => acknowledge(ids.split(" ")), NEW_DEVICE_NOTICE_MS);
    };
    start();
    document.addEventListener("visibilitychange", start);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", start);
    };
  }, [waits, ids, acknowledge]);
  if (!device || early) return null;
  const removing = entries.some(d => removalOf(d.device)?.state === "pending");
  const name = device.name === UNNAMED ? "" : [device.name, device.platform].filter(Boolean).join(" · ");
  return (
    <div className="bosun-notify-banners bosun-notify-banners--device" role="region" aria-label="新设备" aria-live="polite" data-testid="new-device-notice"
      onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)}>
      <div className="bosun-notify-banner" key={device.device}>
        <div className="bosun-notify-banner__head">
          <div className="bosun-notify-banner__icon">
            <MonitorSmartphone size={14} strokeWidth={1.8} aria-hidden="true" />
          </div>
          <div className="bosun-notify-banner__copy">
            <div className="bosun-notify-banner__title truncate">
              {device.role === "machine" ? "有一台电脑加入了你的账号" : "有新设备登录了你的账号"}
            </div>
            <div className="bosun-notify-banner__body">
              {name && `${name}。`}不是你的话，请移除它。
            </div>
            {removal?.state === "failed" && <div role="alert" className="bosun-notify-banner__error">{removal.text}</div>}
          </div>
        </div>
        <div className="bosun-notify-banner__actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            data-testid="new-device-ok"
            disabled={removing}
            onClick={() => acknowledge(entries.map(d => d.device))}
          >
            是我的
          </button>
          {source.removeDevice && (
            <ActionButton
              type="button"
              className="btn btn--ghost btn--sm"
              data-testid="new-device-remove"
              disabled={removing}
              busy={removing}
              onClick={() => setAsking(true)}
            >
              {removing ? "正在移除…" : removal ? "重试" : "移除"}
            </ActionButton>
          )}
        </div>
      </div>
      {asking && (
        <RemoveDialog
          name={device.name}
          machine={device.role === "machine"}
          note={removalNote(source.subtasks(), device.device)}
          onClose={() => setAsking(false)}
          onConfirm={() => entries.forEach(d => void remove(d.device))}
        />
      )}
    </div>
  );
}
