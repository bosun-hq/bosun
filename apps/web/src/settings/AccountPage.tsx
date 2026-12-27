import React, { useState } from "react";
import {
  maskEmail, removalNote, shortDate, SOCIAL_NAMES, validateRelayUrl,
  type BosunDataSource, type ConnectionState, type DeviceRosterItem, type LoginMethod,
} from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Field, Modal, MoreMenu, TextButton, type MenuEntry } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { BottomSheet } from "../components/Primitives.tsx";
import { useMachineRoster } from "../state/machine-roster.ts";
import { OldDevices, splitDevices, UNNAMED } from "../components/AccountDevices.tsx";
import { Section, StateDot } from "./parts.tsx";
import { Group, ValueRow } from "./phone-kit.tsx";
import { RemoveDialog, RenameDialog, useRemovals } from "./device-dialogs.tsx";
import type { RemovalState } from "./removal.ts";
import "../styles/settings.css";

const CONNECTION: Record<ConnectionState, string> = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
};

/** "邮箱、GitHub、通行密钥" */
export function methodsLine(methods: readonly LoginMethod[]): string {
  const names = methods.map(method => method.kind === "email" ? "邮箱" : method.kind === "passkey" ? "通行密钥" : SOCIAL_NAMES[method.kind]);
  return [...new Set(names)].join("、");
}

type Overlay = { kind: "rename" | "security" | "remove"; device: DeviceRosterItem } | { kind: "signout" | "server" };

/** 账号与设备: who is signed in, the server, and every device of the account. */
export function AccountPage({ source, onSignOut, onAddDevice, onOpenLoginMethods, onServerChange, unfinishedSignIn, allowInsecureServer = false, phone = false }: {
  source: BosunDataSource;
  onSignOut: () => unknown;
  onAddDevice?: (() => void) | undefined;
  onOpenLoginMethods: () => void;
  /** Keeps the address that the sign-in page starts with. Absent where this client's address cannot be changed here. */
  onServerChange?: ((address: string) => void) | undefined;
  /** A sign-in that still waits for the account's keys: how it is going, and the dialog about it. */
  unfinishedSignIn?: { summary: string; onOpen: () => void } | undefined;
  allowInsecureServer?: boolean;
  phone?: boolean;
}) {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const demo = source.mode === "demo";
  // The desktop app without an account: this computer only.
  const localUse = !demo && !source.accountId;
  const profile = source.account?.() ?? {};
  const devices = source.devices();
  const machines = source.machines();
  const connection = source.connection();
  const close = () => setOverlay(null);
  const name = profile.name || profile.email?.split("@")[0]?.trim() || (demo ? "Demo" : localUse ? "没有登录" : "Bosun 账号");

  const { removalOf, remove } = useRemovals(source);

  const { shown, old } = splitDevices(devices.filter(d => d.revokedAt === undefined), useMachineRoster(source).replaced);
  const groups = [
    { id: "clients", title: "客户端", items: shown.filter(d => d.role === "client") },
    { id: "machines", title: "机器", items: shown.filter(d => d.role === "machine") },
    // What a removed device wrote is no longer taken, its name included.
    { id: "removed", title: "已移除", items: devices.filter(d => d.revokedAt !== undefined).map(d => (d.name === UNNAMED ? { ...d, name: "已移除的设备" } : d)) },
  ].filter(group => group.items.length > 0);

  const deviceRow = (device: DeviceRosterItem) => (
    <DeviceRow
      key={device.device}
      phone={phone}
      device={device}
      lastSeen={machines.find(machine => machine.id === device.device)?.lastSeen}
      removal={removalOf(device.device)}
      onRename={source.renameMachine && device.role === "machine" ? (() => setOverlay({ kind: "rename", device })) : undefined}
      onSecurityCode={device.securityCode.length > 0 ? () => setOverlay({ kind: "security", device }) : undefined}
      onRemove={source.removeDevice && !device.current ? () => setOverlay({ kind: "remove", device }) : undefined}
    />
  );
  const signsIn = demo || localUse;
  const signOutLabel = signsIn ? "登录账号" : "退出登录";
  const signOut = signsIn ? onSignOut : () => setOverlay({ kind: "signout" });

  const phonePage = () => <>
    <Group>
      <div className="settings-row settings-account">
        <span aria-hidden>{name.slice(0, 1).toUpperCase()}</span>
        <div>
          <b data-testid="settings-account-name">{name}</b>
          {(profile.email || source.accountId) && (
            <small className="truncate" data-testid="settings-account-email">{profile.email ? maskEmail(profile.email) : source.accountId}</small>
          )}
        </div>
      </div>
      {unfinishedSignIn && <ValueRow testId="settings-account-handover" label={unfinishedSignIn.summary} onClick={unfinishedSignIn.onOpen} />}
      {!signsIn && (
        <div className="settings-row" data-testid="settings-sync-card">
          <span className="settings-row__title">云端加密同步</span><span className="settings-row__value" data-testid="settings-sync-status">已开启</span>
        </div>
      )}
    </Group>
    {groups.map(group => (
      <Group key={group.id} label={group.title} action={group.id === "machines" && onAddDevice && (
        <button type="button" data-testid="settings-add-device" onClick={onAddDevice}>添加</button>
      )}>{group.items.map(deviceRow)}</Group>
    ))}
    <OldDevices count={old.length}><Group>{old.map(deviceRow)}</Group></OldDevices>
    {!signsIn && (
      <Group label="服务器" note="中继只转发加密后的数据，看不到对话内容">
        <div className="settings-row settings-server">
          <span className="settings-row__title mono" data-testid="settings-server-address">{source.relayUrl ?? "—"}</span>
          <span className="set-row__state" data-testid="settings-relay-state"><StateDot on={connection === "connected"} />{CONNECTION[connection]}</span>
          {onServerChange && <TextButton testId="settings-relay-change" label="更改" onClick={() => setOverlay({ kind: "server" })} />}
        </div>
      </Group>
    )}
    {source.loginMethods && (
      <Group><ValueRow testId="settings-manage-login" label="管理登录方式" onClick={onOpenLoginMethods} /></Group>
    )}
    <Group><ValueRow testId="switch-signin-btn" label={signOutLabel} danger={!signsIn} onClick={signOut} /></Group>
  </>;

  return (
    <div className={phone ? "settings-account-page" : "set-page"} data-testid="settings-account-page">
      {phone ? phonePage() : <>
        <div className="set-profile">
          <span className="set-profile__avatar" aria-hidden>{name.slice(0, 1).toUpperCase()}</span>
          <div className="set-profile__who">
            <strong data-testid="settings-account-name">{name}</strong>
            {profile.email
              ? <span data-testid="settings-account-email">{maskEmail(profile.email)}</span>
              : source.accountId && <span className="mono" title={source.accountId}>{source.accountId}</span>}
            {profile.methods && profile.methods.length > 0 && (
              <small data-testid="settings-account-methods">登录方式：{methodsLine(profile.methods)}</small>
            )}
          </div>
          {source.loginMethods && <TextButton testId="settings-manage-login" label="管理登录方式" onClick={onOpenLoginMethods} />}
        </div>

        {unfinishedSignIn && (
          <Section title="登录">
            <div className="set-row">
              <div className="set-row__text"><b>{unfinishedSignIn.summary}</b><span>完成之前，这里的会话只在这台电脑上。</span></div>
              <TextButton testId="settings-account-handover" label="查看" onClick={unfinishedSignIn.onOpen} />
            </div>
          </Section>
        )}

        {!localUse && <Section title="服务器">
          <div className="set-row">
            <Icon name="server-thin" size={20} />
            <div className="set-row__text">
              <b className="mono" data-testid="settings-server-address">{demo ? "演示模式" : source.relayUrl ?? "—"}</b>
              <span>{demo ? "数据只在这台设备上，不会发送到服务器" : "中继只转发加密后的数据，看不到对话内容"}</span>
            </div>
            {!demo && (
              <span className="set-row__state" data-testid="settings-relay-state">
                <StateDot on={connection === "connected"} />{CONNECTION[connection]}
              </span>
            )}
            {onServerChange && <TextButton testId="settings-relay-change" label="更改" onClick={() => setOverlay({ kind: "server" })} />}
          </div>
        </Section>}

        {!signsIn && (
          <Section title="云端同步">
            <div className="set-row set-row--sync" data-testid="settings-sync-card">
              <span className="set-sync-icon"><Icon name="circle-check-thin" size={20} /></span>
              <div className="set-row__text">
                <b data-testid="settings-sync-status">已开启云端加密同步</b>
                <span>在任意新设备使用邮箱或第三方账号登录，即可自动同步你的工作区与对话记录。</span>
              </div>
            </div>
          </Section>
        )}

        <Section
          title="设备"
          action={onAddDevice && <Button testId="settings-add-device" label="添加设备" compact variant="primary" leading={<Icon name="plus" size={14} />} onClick={onAddDevice} />}
        >
          {groups.map(group => (
            <div key={group.id} className="set-devices">
              <h3>{group.title}</h3>
              {group.items.map(deviceRow)}
            </div>
          ))}
          <OldDevices count={old.length}>{old.map(deviceRow)}</OldDevices>
          <p className="set-hint" data-testid="settings-pairing-guidance">
            Mac / iPhone：在新设备上登录同一账号即可使用。Linux 机器：点「添加设备」，在那台机器上运行给出的命令。
          </p>
        </Section>

        <div className="set-signout">
          <Button testId="switch-signin-btn" label={signOutLabel} variant="tertiary" onClick={signOut} />
        </div>
      </>}

      {overlay?.kind === "rename" && <RenameDialog name={overlay.device.name} onClose={close} rename={next => source.renameMachine!(overlay.device.device, next)} />}
      {overlay?.kind === "security" && (
        <Modal id="settings-security-dialog" title={`${overlay.device.name} 的安全码`} onClose={close}
          footer={request => <Button testId="settings-security-close" label="完成" variant="primary" onClick={request} />}>
          <div className="set-code" data-testid="settings-security-code">
            <span>{overlay.device.securityCode.slice(0, 4).join(" ")}</span>
            <span>{overlay.device.securityCode.slice(4).join(" ")}</span>
          </div>
        </Modal>
      )}
      {overlay?.kind === "remove" && (
        <RemoveDialog name={overlay.device.name} machine={overlay.device.role === "machine"} note={removalNote(source.subtasks(), overlay.device.device)} onClose={close} onConfirm={() => void remove(overlay.device.device)} />
      )}
      {overlay?.kind === "signout" && (
        <Modal id="settings-signout-dialog" title="退出登录？" onClose={close}
          footer={request => <>
            <Button testId="settings-signout-cancel" label="取消" variant="tertiary" onClick={request} />
            <Button testId="settings-signout-confirm" label="退出登录" variant="danger-soft" onClick={onSignOut} />
          </>}>
          <Bullets lines={[
            "这台设备上的登录信息和密钥会被清除",
            "还没有发送的草稿和附件会被清除",
            "请先留一台设备登录着这个账号。没有其他设备登录时，下次登录会打不开以前的会话",
          ]} />
        </Modal>
      )}
      {overlay?.kind === "server" && onServerChange && (
        <ServerDialog insecure={allowInsecureServer} onClose={close} change={address => { onServerChange(address); onSignOut(); }} />
      )}
    </div>
  );
}

function glyphOf(device: DeviceRosterItem): string {
  if (device.role === "machine") return "server-thin";
  if (/iOS|iPhone|iPad|Android/i.test(`${device.platform} ${device.name}`)) return "phone";
  return /mini/i.test(device.name) ? "mini" : "notebook";
}

const PHONE_GLYPHS: Record<string, string> = { "server-thin": "server", phone: "smartphone", mini: "monitor", notebook: "laptop" };

function DeviceRow({ phone, device, lastSeen, removal, onRename, onSecurityCode, onRemove }: {
  phone: boolean; device: DeviceRosterItem; lastSeen?: string | undefined; removal: RemovalState | undefined;
  onRename?: (() => void) | undefined; onSecurityCode?: (() => void) | undefined; onRemove?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const removed = device.revokedAt !== undefined;
  const pending = !removed && removal?.state === "pending";
  const failed = !removed && removal?.state === "failed" ? removal : undefined;
  const detail = [
    !phone && (device.role === "machine" ? "机器" : "客户端"),
    device.platform,
    removed ? `已于 ${shortDate(device.revokedAt!)}移除` : device.addedAt > 0 ? `添加于 ${shortDate(device.addedAt)}` : "",
  ].filter(Boolean).join(" · ");
  const status = removed ? "已移除" : pending ? "正在移除…"
    : device.online === true ? "在线" : device.online === false ? (lastSeen ? `${lastSeen}在线` : "离线") : undefined;
  const entries: MenuEntry[] = removed || pending ? [] : [
    ...(onRename ? [{ id: `settings-device-rename:${device.device}`, label: "重命名", onSelect: onRename }] : []),
    ...(onSecurityCode ? [{ id: `settings-device-security:${device.device}`, label: "查看安全码", onSelect: onSecurityCode }] : []),
    ...(onRemove ? [{ id: `settings-device-remove:${device.device}`, label: "移除设备", danger: true, onSelect: onRemove }] : []),
  ];
  if (phone) {
    const face = <>
      <span className="settings-glyph"><Icon name={PHONE_GLYPHS[glyphOf(device)]!} size={18} /></span>
      <span className="settings-runtime">
        <b><span className="truncate">{device.name}</span>{device.current && <em>这台设备</em>}</b>
        <span className="settings-device">
          {status && <span>{!removed && !pending && <StateDot on={device.online === true} />}{status}</span>}
          <small>{detail}</small>
        </span>
        {failed && <span className="set-row__failure" role="alert">{failed.text}</span>}
      </span>
    </>;
    const row = { className: "settings-row settings-row--icon", "data-removed": removed || undefined };
    const id = `settings-${removed ? "removed" : "active"}-device:${device.device}`;
    if (entries.length === 0) return <div {...row} data-testid={id}>{face}</div>;
    return <div className="settings-device-row" data-testid={id}>
      <button type="button" {...row} data-testid={`settings-device-menu:${device.device}`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {face}<Icon name="chevron-right" size={14} color="var(--helper)" />
      </button>
      <BottomSheet open={open} title={device.name} onClose={() => setOpen(false)}>
        <div className="settings-actions">
          {entries.map(entry => (
            <button key={entry.id} type="button" data-testid={entry.id} data-danger={entry.danger || undefined}
              onClick={() => { setOpen(false); void entry.onSelect?.(); }}>{entry.label}</button>
          ))}
        </div>
      </BottomSheet>
    </div>;
  }
  return (
    <div className="set-row" data-removed={removed || undefined} data-testid={`settings-${removed ? "removed" : "active"}-device:${device.device}`}>
      <Icon name={glyphOf(device)} size={20} />
      <div className="set-row__text">
        <b>{device.name}{device.current && <em>这台设备</em>}</b>
        <span>{detail}</span>
        {failed && <span className="set-row__failure" role="alert">{failed.text}</span>}
      </div>
      {failed?.retry && onRemove && <Button testId={`settings-device-retry:${device.device}`} label="重试" variant="tertiary" compact onClick={onRemove} />}
      {status && (
        <span className="set-row__state">
          {!removed && !pending && <StateDot on={device.online === true} />}{status}
        </span>
      )}
      {entries.length > 0
        ? <MoreMenu testId={`settings-device-menu:${device.device}`} label={`${device.name} 的更多操作`} items={entries} />
        : <span className="set-row__gap" />}
    </div>
  );
}

function ServerDialog({ insecure, change, onClose }: { insecure: boolean; change: (address: string) => void; onClose: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState(false);
  const confirm = () => {
    if (!value.trim()) return;
    try {
      change(validateRelayUrl(value.trim(), insecure).socketUrl);
    } catch {
      setError(true);
    }
  };
  return (
    <Modal id="settings-relay-dialog" title="更改服务器？" onClose={onClose} dirty={value.trim() !== ""} discardTitle="放弃服务器地址?"
      footer={request => <>
        <Button testId="settings-relay-cancel" label="取消" variant="tertiary" onClick={request} />
        <Button testId="settings-relay-confirm" label="更改并退出登录" variant="danger-soft" disabled={!value.trim()} onClick={confirm} />
      </>}>
      <Field id="settings-relay-input" label="服务器地址" type="url" mono autoFocus value={value} onSubmit={confirm} onChange={next => { setValue(next); setError(false); }} />
      <Bullets lines={["这台设备上的登录信息和密钥会被清除", "之后用新服务器重新登录；原服务器上的账号不受影响"]} />
      {error && <ErrorLine testId="settings-relay-error">服务器地址不正确，请检查后重试。</ErrorLine>}
    </Modal>
  );
}
