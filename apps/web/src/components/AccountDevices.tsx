import React, { useState } from "react";
import { ChevronDown, ChevronRight, Loader2, MonitorSmartphone } from "lucide-react";
import type { BosunDataSource, DeviceRosterItem } from "@bosun/client-core";
import { useNewDevices } from "../state/new-devices.ts";

const UNNAMED = "未命名设备";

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

function removalError(err: unknown): string {
  const text = err instanceof Error ? err.message : "";
  return /\p{Script=Han}/u.test(text) && text.length < 60 ? text : "没能移除，请重试。";
}

/** Asks a second time in place, and keeps the button busy until the account has changed. */
export function RemoveDeviceButton({
  source,
  device,
  label = "移除",
  onRemoved,
}: {
  source: BosunDataSource;
  device: DeviceRosterItem;
  label?: string;
  onRemoved?: () => void;
}) {
  const [state, setState] = useState<"idle" | "sure" | "busy">("idle");
  const [error, setError] = useState<string | null>(null);
  if (!source.removeDevice || device.current) return null;
  const remove = async () => {
    setState("busy");
    setError(null);
    try {
      await source.removeDevice!(device.device);
      onRemoved?.();
    } catch (err) {
      setError(removalError(err));
      setState("idle");
    }
  };
  return (
    <span className="bosun-device-remove">
      {error && (
        <span role="alert" className="bosun-device-remove__error">
          {error}
        </span>
      )}
      {state === "sure" && (
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setState("idle")}>
          取消
        </button>
      )}
      <button
        type="button"
        className={`btn btn--sm ${state === "idle" ? "btn--ghost" : "btn--danger"}`}
        data-testid={`remove-device:${device.device}`}
        disabled={state === "busy"}
        aria-busy={state === "busy" || undefined}
        onClick={() => (state === "sure" ? void remove() : setState("sure"))}
      >
        {state === "busy" && <Loader2 size={13} strokeWidth={2} className="bosun-spin" aria-hidden="true" />}
        {state === "busy" ? "正在移除…" : state === "sure" ? "确认移除" : label}
      </button>
    </span>
  );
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
  const device = devices[0];
  if (!device) return null;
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
          </div>
        </div>
        <div className="bosun-notify-banner__actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            data-testid="new-device-ok"
            onClick={() => acknowledge(device.device)}
          >
            是我的
          </button>
          <RemoveDeviceButton source={source} device={device} onRemoved={() => acknowledge(device.device)} />
        </div>
      </div>
    </div>
  );
}
