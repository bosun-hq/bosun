import React, { useState } from "react";
import { ChevronDown, ChevronRight, Loader2, MonitorSmartphone } from "lucide-react";
import { removalNote, type BosunDataSource, type DeviceRosterItem } from "@bosun/client-core";
import { RemoveDialog, useRemovals } from "../settings/device-dialogs.tsx";
import { useNewDevices } from "../state/new-devices.ts";

export const UNNAMED = "未命名设备";

/**
 * Splits what the account lists into the devices a person knows, and leftovers of earlier sign-ins:
 * clients that are not there and have no name, or the name of a newer entry. Nothing is removed.
 */
export function splitDevices(active: readonly DeviceRosterItem[]): { shown: DeviceRosterItem[]; old: DeviceRosterItem[] } {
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
    (leftover ? old : shown).push(dev);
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

/** Tells the person that a device got into the account, since nobody had to agree to it. */
export function NewDeviceNotice({ source }: { source: BosunDataSource }) {
  const { devices, acknowledge } = useNewDevices(source);
  const { removalOf, remove } = useRemovals(source);
  const [asking, setAsking] = useState(false);
  const device = devices[0];
  if (!device) return null;
  const removal = removalOf(device.device);
  const removing = removal?.state === "pending";
  const name = device.name === UNNAMED ? "" : [device.name, device.platform].filter(Boolean).join(" · ");
  return (
    <div className="bosun-notify-banners bosun-notify-banners--device" role="region" aria-label="新设备" aria-live="polite" data-testid="new-device-notice">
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
            onClick={() => acknowledge(device.device)}
          >
            是我的
          </button>
          {source.removeDevice && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              data-testid="new-device-remove"
              disabled={removing}
              aria-busy={removing || undefined}
              onClick={() => setAsking(true)}
            >
              {removing && <Loader2 size={13} strokeWidth={2} className="bosun-spin" aria-hidden="true" />}
              {removing ? "正在移除…" : removal ? "重试" : "移除"}
            </button>
          )}
        </div>
      </div>
      {asking && (
        <RemoveDialog
          name={device.name}
          machine={device.role === "machine"}
          note={removalNote(source.subtasks(), device.device)}
          onClose={() => setAsking(false)}
          onConfirm={() => void remove(device.device)}
        />
      )}
    </div>
  );
}
