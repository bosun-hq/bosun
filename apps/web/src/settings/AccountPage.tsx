import React, { useReducer, useState } from "react";
import {
  maskEmail, shortDate, SOCIAL_NAMES, validateRelayUrl,
  type BosunDataSource, type ConnectionState, type DeviceRosterItem, type LoginMethod,
} from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Field, Modal, MoreMenu, TextButton, type MenuEntry } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { Section, StateDot } from "./parts.tsx";
import { runRemoval, type RemovalState } from "./removal.ts";
import "../styles/settings.css";

const CONNECTION: Record<ConnectionState, string> = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
};

/** "邮箱、GitHub、通行密钥" */
export function methodsLine(methods: readonly LoginMethod[]): string {
  const names = methods.map(method => method.kind === "email" ? "邮箱" : method.kind === "passkey" ? "通行密钥" : SOCIAL_NAMES[method.kind]);
  return [...new Set(names)].join("、");
}

/** Removal states outlive the page, so that leaving it and coming back keeps a warning. */
const removals = new WeakMap<BosunDataSource, Map<string, RemovalState>>();

type Overlay = { kind: "rename" | "security" | "remove"; device: DeviceRosterItem } | { kind: "signout" | "server" };

/** 账号与设备: who is signed in, the server, and every device of the account. */
export function AccountPage({ source, onSignOut, onAddDevice, onOpenLoginMethods, onServerChange, allowInsecureServer = false }: {
  source: BosunDataSource;
  onSignOut: () => void;
  onAddDevice?: (() => void) | undefined;
  onOpenLoginMethods: () => void;
  /** Keeps the address that the sign-in page starts with. Absent where this client's address cannot be changed here. */
  onServerChange?: ((address: string) => void) | undefined;
  allowInsecureServer?: boolean;
}) {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const demo = source.mode === "demo";
  const profile = source.account?.() ?? {};
  const devices = source.devices();
  const machines = source.machines();
  const connection = source.connection();
  const close = () => setOverlay(null);
  const name = profile.name || profile.email?.split("@")[0]?.trim() || (demo ? "Demo" : "Bosun 账号");

  let states = removals.get(source);
  if (!states) removals.set(source, (states = new Map()));
  const known = states;
  const remove = (device: DeviceRosterItem) => runRemoval({
    remove: () => source.removeDevice!(device.device),
    current: () => known.get(device.device),
    set: state => { known.set(device.device, state); redraw(); },
  });

  const groups = [
    { id: "clients", title: "客户端", items: devices.filter(d => d.role === "client" && d.revokedAt === undefined) },
    { id: "machines", title: "机器", items: devices.filter(d => d.role === "machine" && d.revokedAt === undefined) },
    { id: "removed", title: "已移除", items: devices.filter(d => d.revokedAt !== undefined) },
  ].filter(group => group.items.length > 0);

  return (
    <div className="set-page" data-testid="settings-account-page">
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

      <Section title="服务器">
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
      </Section>

      {!demo && (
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
            {group.items.map(device => (
              <DeviceRow
                key={device.device}
                device={device}
                lastSeen={machines.find(machine => machine.id === device.device)?.lastSeen}
                removal={known.get(device.device)}
                onRename={source.renameDevice && (() => setOverlay({ kind: "rename", device }))}
                onSecurityCode={device.securityCode.length > 0 ? () => setOverlay({ kind: "security", device }) : undefined}
                onRemove={source.removeDevice && !device.current ? () => setOverlay({ kind: "remove", device }) : undefined}
              />
            ))}
          </div>
        ))}
        <p className="set-hint" data-testid="settings-pairing-guidance">
          Mac / iPhone：在新设备上登录同一账号即可使用。Linux 机器：点「添加设备」，在那台机器上运行给出的命令。
        </p>
      </Section>

      <div className="set-signout">
        <Button testId="switch-signin-btn" label={demo ? "登录账号" : "退出登录"} variant="tertiary" onClick={demo ? onSignOut : () => setOverlay({ kind: "signout" })} />
      </div>

      {overlay?.kind === "rename" && <RenameDialog device={overlay.device} onClose={close} rename={next => source.renameDevice!(overlay.device.device, next)} />}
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
        <Modal id="settings-remove-dialog" title={`移除 ${overlay.device.name}？`} onClose={close}
          footer={request => <>
            <Button testId="settings-remove-cancel" label="取消" variant="tertiary" onClick={request} />
            <Button testId="settings-remove-confirm" label={`移除 ${overlay.device.name}`} variant="danger-soft"
              onClick={() => { close(); void remove(overlay.device); }} />
          </>}>
          <Bullets lines={[
            `${overlay.device.name} 将立即断开，之后的新内容它无法解密`,
            "它已经下载的旧内容不会被重新加密",
            overlay.device.role === "machine" ? "它写入的线程将变为只读" : undefined,
            "相关会话密钥会自动轮换",
          ]} />
        </Modal>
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
            "下次只需使用邮箱、GitHub 或 Google 登录即可自动同步工作区",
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

function DeviceRow({ device, lastSeen, removal, onRename, onSecurityCode, onRemove }: {
  device: DeviceRosterItem; lastSeen?: string | undefined; removal: RemovalState | undefined;
  onRename?: (() => void) | undefined; onSecurityCode?: (() => void) | undefined; onRemove?: (() => void) | undefined;
}) {
  const removed = device.revokedAt !== undefined;
  const pending = !removed && removal?.state === "pending";
  const failed = !removed && removal?.state === "failed" ? removal : undefined;
  const detail = [
    device.role === "machine" ? "机器" : "客户端",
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

function RenameDialog({ device, rename, onClose }: { device: DeviceRosterItem; rename: (name: string) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(device.name);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const next = value.trim();
  const ready = !busy && next !== "" && next !== device.name;
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setFailed(false);
    try {
      await rename(next);
      onClose();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  return (
    <Modal id="settings-rename-dialog" title="重命名" onClose={onClose} busy={busy} dirty={next !== device.name} discardTitle="放弃修改?"
      footer={request => <>
        <Button testId="settings-rename-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="settings-rename-save" label="保存" busyLabel="正在保存…" variant="primary" busy={busy} disabled={!ready} onClick={() => void save()} />
      </>}>
      <Field id="settings-rename-input" label="名称" autoFocus value={value} onChange={setValue} onSubmit={() => void save()} disabled={busy} />
      {failed && <ErrorLine>名称未能保存，请重试。</ErrorLine>}
    </Modal>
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
