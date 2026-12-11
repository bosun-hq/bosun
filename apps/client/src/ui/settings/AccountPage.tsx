import { generateRecoveryPassphrase } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { cleanup, Image, Scroll, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Checkbox, Dialog, Popover } from "nsh/base";
import type { ConnectionState } from "../../data/types";
import type { RecoveryBackupPort, RecoveryBackupState, SignOutOptions } from "../../enrollment/account";
import { enrollmentError } from "../../enrollment/adapter";
import { relayChangeFailureText } from "../../enrollment/relay-choice";
import type { RemovalOutcome } from "../../enrollment/removal-outcome";
import { closeGuard, DiscardConfirm } from "../closeGuard";
import { recoveryTestDirty, relayDirty, renameDirty } from "../../enrollment/dirty";
import { LocalAccountDetachError } from "../../enrollment/local-mode";
import { guardedDialog } from "../closePolicy";
import { Actions, SecretField } from "../enrollment/parts";
import { Button, Dot, Icon, ink } from "../kit";
import { measured } from "../measure";
import circleCheck from "./assets/circle-check.svg";
import github from "./assets/github.svg";
import key from "./assets/key.svg";
import mail from "./assets/mail.svg";
import mini from "./assets/mini.svg";
import more from "./assets/more.svg";
import notebook from "./assets/notebook.svg";
import phone from "./assets/phone.svg";
import server from "./assets/server.svg";
import { Section } from "./parts";
import { removalLines, REMOVING, type RemovalState, type RemovalTracker, visibleRemoval } from "./removal-model";
import { removalTracker } from "./removal-tracker";

export type { SettingsAccount, SettingsDevice } from "./account-types";
import type { SettingsAccount, SettingsDevice } from "./account-types";
import { isPlaceholderName, UNNAMED_MACHINE } from "../../data/machine-name";

const glyphs = { circleCheck, github, key, mail, mini, more, notebook, phone, server };
export type GlyphName = keyof typeof glyphs;

/** A board glyph tinted with a theme token. */
export function Glyph(props: { name: GlyphName; size?: number; tint?: "description" | "helper" | "subtitle" | "success-fg" }) {
  const size = props.size ?? 20;
  return <Image src={glyphs[props.name]} style={{ width: size, height: size, flexShrink: 0, tintColor: token(props.tint ?? "description") }} />;
}

/**
 * The settings dialogs. A press on the scrim does nothing; Escape and the Cancel button (the children may take `request` to call
 * it) go through `closeGuard`: while `dirty` they ask "放弃…?" first, and nothing typed is dropped silently. `dismissable={false}`
 * is a request in flight, which Escape waits for.
 */
export function Modal(props: {
  id: string; title: string; close: () => void; children: JSX.Element | ((request: () => void) => JSX.Element);
  footer?: JSX.Element;
  height?: number; constrainHeight?: boolean; dismissable?: boolean;
  /** Whether closing now loses a typed value. Absent: the dialog holds nothing. */
  dirty?: () => boolean;
  discardTitle?: string;
}) {
  const guard = closeGuard({ dirty: props.dirty, busy: () => props.dismissable === false, close: props.close });
  const request = () => guard.request("button");
  // Read once: a child that is an element is made on each read of `props.children`.
  const body = () => { const children = props.children; return typeof children === "function" ? children(request) : children; };
  const dialogW = () => Math.min(420, Math.max(280, windowSize().width - 32));
  const maxH = () => Math.max(200, windowSize().height - 48);
  const estH = () => Math.min(props.height ?? 240, maxH());
  const contentHeight = () => props.constrainHeight ? estH() : maxH();
  return <Dialog open testID={props.id} animation="fade" accessibilityLabel={props.title}
    {...guardedDialog}
    backdropClass="bg-overlay"
    style={{ width: dialogW(), maxHeight: contentHeight(), marginLeft: Math.max(16, (windowSize().width - dialogW()) / 2), marginTop: Math.max(24, (windowSize().height - estH()) / 2) }}
    class="rounded-2xl bg-surface px-6 py-5 shadow-lg">
    <View ref={measured(`desk:modal:${props.id}`)} class="min-h-0 shrink gap-3.5" style={{ maxHeight: Math.max(160, contentHeight() - 40) }}>
    <If when={guard.confirming()} else={<>
      <Text class="shrink-0 text-lg font-medium leading-[26px] text-title">{props.title}</Text>
      <Scroll ref={measured(`desk:modal-scroll:${props.id}`)} class="min-h-0 shrink" contentClass="gap-3.5">
        {body()}
      </Scroll>
      {props.footer}
    </>}><DiscardConfirm guard={guard} title={props.discardTitle} /></If>
    </View>
  </Dialog>;
}

/** The dialogs' consequence list: a 6pt dot per line. */
export function Bullets(props: { lines: (string | undefined)[] }) {
  return <View class="gap-2">
    <Each of={props.lines.filter((line): line is string => !!line)}>{line => <View class="flex-row items-start gap-3">
      <View class="mt-2 rounded-full bg-helper" style={{ width: 6, height: 6, flexShrink: 0 }} />
      <Text class="min-w-0 flex-1 text-sm leading-[22px] text-subtitle">{line()}</Text>
    </View>}</Each>
  </View>;
}

/** `.btn-danger`: the destructive confirmation pill. */
export function DangerButton(props: { id: string; label: string; text?: string; busy?: boolean; disabled?: boolean; onPress: () => void }) {
  return <View ref={measured(`desk:danger:${props.id}`)} testID={props.id} role="button" accessibilityLabel={props.label} disabled={props.disabled} onPress={props.onPress}
    class="h-8 min-w-0 max-w-full shrink items-center justify-center rounded-full bg-danger-bg px-3.5" classList={{ "opacity-40": !!props.busy }}>
    <Text class="min-w-0 max-w-full truncate text-sm font-medium text-danger">{props.text ?? props.label}</Text>
  </View>;
}

/** The board's quiet header and row actions (管理登录方式, 更改): medium title-colour text, no fill. */
export function TextButton(props: { id: string; label: string; onPress: () => void }) {
  return <View testID={props.id} role="button" accessibilityLabel={props.label} onPress={props.onPress}
    class="h-7 shrink-0 items-center justify-center rounded-full px-2 hover:bg-fill-weak active:bg-fill">
    <Text class="text-[13px] font-medium text-title">{props.label}</Text>
  </View>;
}

function RelayDialog(props: { change: (address: string) => Promise<void>; close: () => void }) {
  const value = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const confirm = async () => {
    const address = value().trim();
    if (!address || busy()) return;
    busy.set(true);
    error.set(null);
    try { await props.change(address); props.close(); }
    catch (failure) {
      // Only this client's own fixed wording: never the relay's or the runtime's message.
      error.set(relayChangeFailureText(failure));
      busy.set(false);
    }
  };
  return <Modal id="settings-relay-dialog" title="更改服务器？" close={props.close} height={380} dismissable={!busy()}
    dirty={() => relayDirty(value())} discardTitle="放弃服务器地址?">{(request) => <>
    <SecretField id="settings-relay-input" label="服务器地址" autoFocus value={value()} masked={false}
      set={next => { value.set(next); if (error()) error.set(null); }} submit={() => void confirm()} disabled={busy()} />
    <Bullets lines={["这台设备上的登录信息和密钥会被清除", "之后用新服务器重新登录；原服务器上的账号不受影响"]} />
    <If when={error()}>{message => <Text testID="settings-relay-error" class="text-sm text-danger">{message()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-relay-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} /></View>
      <DangerButton id="settings-relay-confirm" label="更改并退出登录" text={busy() ? "正在检查…" : "更改并退出登录"} busy={busy() || !value().trim()}
        onPress={() => { if (!busy()) void confirm(); }} />
    </View>
  </>}</Modal>;
}

function RenameDialog(props: { device: SettingsDevice; rename: (name: string) => Promise<void>; close: () => void }) {
  // The stand-in word for a machine with no name is not a name anybody chose: the field starts empty and says it as a placeholder.
  const start = isPlaceholderName(props.device.name) ? "" : props.device.name;
  const value = signal(start);
  const failed = signal(false);
  const canSave = () => { const name = value().trim(); return name !== "" && name !== props.device.name; };
  const save = async () => {
    if (!canSave()) return;
    try { await props.rename(value()); props.close(); } catch { failed.set(true); }
  };
  return <Modal id="settings-rename-dialog" title="重命名" close={props.close} height={220}
    dirty={() => renameDirty(value(), start)} discardTitle="放弃修改?">{(request) => <>
    <SecretField id="settings-rename-input" label="名称" autoFocus value={value()} set={value.set} submit={() => void save()} disabled={false} masked={false}
      placeholder={start === "" ? UNNAMED_MACHINE : undefined} />
    <If when={failed()}><Text class="text-sm text-danger">名称未能保存，请重试。</Text></If>
    <Actions>
      <View class="flex-1" />
      <Button testID="settings-rename-cancel" label="取消" variant="tertiary" onPress={request} />
      <Button testID="settings-rename-save" label="保存" variant="primary" disabled={!canSave()} onPress={() => void save()} />
    </Actions>
  </>}</Modal>;
}

function SecurityCodeDialog(props: { device: SettingsDevice; code: string[]; close: () => void }) {
  return <Modal id="settings-security-dialog" title={`${props.device.name} 的安全码`} close={props.close} height={240}>
    <View testID="settings-security-code" class="self-start rounded-xl bg-fill-weak px-5 py-3">
      <Text class="font-mono text-base font-semibold text-title">{props.code.slice(0, 4).join(" ")}</Text>
      <Text class="font-mono text-base font-semibold text-title">{props.code.slice(4).join(" ")}</Text>
    </View>
    <Actions><View class="flex-1" /><Button testID="settings-security-close" label="完成" variant="primary" onPress={props.close} /></Actions>
  </Modal>;
}

function backupSummary(state: RecoveryBackupState): { title: string; detail: string; protected: boolean } {
  if (state.localOnly) {
    return {
      title: "仅本地保管恢复密钥",
      detail: "未在云端或钥匙串保存恢复副本。请妥善保管离线恢复码。",
      protected: false,
    };
  }
  if (state.readiness === "protected_auto") {
    return {
      title: "已自动保护（系统钥匙串同步）",
      detail: "同一账号的新设备登录时会自动同步密钥，也可额外设置跨平台恢复口令。",
      protected: true,
    };
  }
  if (state.readiness === "protected_vault") {
    return {
      title: "已设置恢复口令备份",
      detail: "更换平台或所有设备离线时，可用恢复口令找回端到端加密记录。",
      protected: true,
    };
  }
  if (state.readiness === "multi_device") {
    return {
      title: "多设备互助保护中",
      detail: "已有其他可信设备可批准新设备加入；也可设置恢复口令作为离线兜底。",
      protected: true,
    };
  }
  return {
    title: "单设备未备份",
    detail: "如果丢失或重装这台设备，端到端加密的历史记录将无法找回。",
    protected: false,
  };
}

function passphraseBackupErrorText(error: unknown): string {
  if (error instanceof ProtocolError) {
    if (error.code === "passphrase_too_short") return "恢复口令至少需要 10 个字符。";
    if (error.code === "passphrase_digits_only") return "恢复口令不能为纯数字，请包含字母或词组。";
    if (error.code === "passphrase_weak") return "该口令过于简单，请换一个更难猜测的词组。";
  }
  if (enrollmentError(error) === "invalid_recovery") return "恢复码不匹配，请检查你保存的那份恢复码。";
  return "保存恢复口令未完成，请检查网络后重试。";
}

function PassphraseVaultDialog(props: { backup: RecoveryBackupPort; close: () => void }) {
  const needsCode = () => !props.backup.state().hasSyncedRecovery;
  const recoveryCode = signal("");
  const passphrase = signal("");
  const confirm = signal("");
  const reveal = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  cleanup(() => { recoveryCode.set(""); passphrase.set(""); confirm.set(""); });
  const generate = () => {
    const generated = generateRecoveryPassphrase();
    passphrase.set(generated);
    confirm.set(generated);
    reveal.set(true);
    error.set(null);
  };
  const submit = async () => {
    if (busy()) return;
    const p = passphrase().trim();
    if (p !== confirm().trim()) {
      error.set("两次输入的恢复口令不一致。");
      return;
    }
    if (needsCode() && !recoveryCode().trim()) {
      error.set("请输入当前账号的恢复码。");
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      await props.backup.setPassphraseVault(recoveryCode(), p);
      props.close();
    } catch (failure) {
      error.set(passphraseBackupErrorText(failure));
      busy.set(false);
    }
  };
  return <Modal id="settings-passphrase-dialog" title={props.backup.state().hasPassphraseVault ? "更换恢复口令" : "设置恢复口令"}
    close={props.close} height={needsCode() ? 420 : 340} dismissable={!busy()}
    dirty={() => recoveryCode().trim() !== "" || passphrase().trim() !== "" || confirm().trim() !== ""}
    discardTitle="放弃恢复口令?">{(request) => <>
    <Text class="text-xs leading-[18px] text-description">恢复口令会在本机加密你的恢复密钥后上传密文，服务器无法看到口令或记录内容。</Text>
    <If when={needsCode()}>
      <SecretField id="settings-passphrase-recovery-input" label="当前恢复码" autoFocus value={recoveryCode()}
        set={next => { recoveryCode.set(next); if (error()) error.set(null); }} submit={() => void submit()} disabled={busy()} />
      <Text class="text-xs leading-[18px] text-description">如果尚未保存恢复码，请先前往「管理登录方式」更换并记录一份恢复码。</Text>
    </If>
    <SecretField id="settings-passphrase-input" label="恢复口令（至少 10 个字符）" autoFocus={!needsCode()} value={passphrase()} masked={!reveal()}
      set={next => { passphrase.set(next); if (error()) error.set(null); }} submit={() => void submit()} disabled={busy()} />
    <SecretField id="settings-passphrase-confirm" label="确认恢复口令" value={confirm()} masked={!reveal()}
      set={next => { confirm.set(next); if (error()) error.set(null); }} submit={() => void submit()} disabled={busy()} />
    <View class="flex-row items-center gap-2">
      <Button testID="settings-passphrase-generate" compact label="随机生成 4 词口令" disabled={busy()} onPress={generate} />
      <Button testID="settings-passphrase-reveal" compact variant="tertiary" label={reveal() ? "隐藏口令" : "显示口令"} disabled={busy()} onPress={() => reveal.update(v => !v)} />
    </View>
    <If when={error()}>{message => <Text testID="settings-passphrase-error" class="text-sm text-danger">{message()}</Text>}</If>
    <Actions>
      <View class="flex-1" />
      <Button testID="settings-passphrase-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} />
      <Button testID="settings-passphrase-save" label={busy() ? "正在加密并保存…" : "保存"} variant="primary"
        disabled={busy() || !passphrase().trim() || !confirm().trim()} onPress={() => void submit()} />
    </Actions>
  </>}</Modal>;
}

function ClearPassphraseDialog(props: { backup: RecoveryBackupPort; close: () => void }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const confirm = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await props.backup.clearPassphraseVault();
      props.close();
    } catch {
      error.set("删除恢复口令失败，请重试。");
      busy.set(false);
    }
  };
  return <Modal id="settings-passphrase-clear-dialog" title="删除恢复口令？" close={props.close} height={260} dismissable={!busy()}>
    <Bullets lines={["服务器上的加密恢复口令备份将被立即删除", "不会影响当前已登录设备，但所有设备离线时只能使用恢复码"]} />
    <If when={error()}>{message => <Text class="text-sm text-danger">{message()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-passphrase-clear-cancel" label="取消" variant="tertiary" onPress={props.close} disabled={busy()} /></View>
      <DangerButton id="settings-passphrase-clear-confirm" label="删除恢复口令" text={busy() ? "正在删除…" : "删除恢复口令"} busy={busy()}
        onPress={() => { if (!busy()) void confirm(); }} />
    </View>
  </Modal>;
}

function LocalOnlyDialog(props: { backup: RecoveryBackupPort; close: () => void }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const confirm = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await props.backup.setLocalOnlyMode(true);
      props.close();
    } catch {
      error.set("切换仅本地保管失败，请重试。");
      busy.set(false);
    }
  };
  return <Modal id="settings-local-only-dialog" title="切换为仅本地保管恢复密钥？" close={props.close} height={300} dismissable={!busy()}>
    <Bullets lines={["立即删除服务器上的所有恢复口令备份，并清除系统钥匙串同步副本", "此后新设备加入仅能由已登录设备批准，或手动输入离线恢复码", "请确认你已离线保存好恢复码，否则丢失全部设备后记录无法找回"]} />
    <If when={error()}>{message => <Text class="text-sm text-danger">{message()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-local-only-cancel" label="取消" variant="tertiary" onPress={props.close} disabled={busy()} /></View>
      <DangerButton id="settings-local-only-confirm" label="确认仅本地保管" text={busy() ? "正在处理…" : "确认仅本地保管"} busy={busy()}
        onPress={() => { if (!busy()) void confirm(); }} />
    </View>
  </Modal>;
}

function RecoveryTestDialog(props: { test: (code: string) => Promise<boolean>; close: () => void }) {
  const value = signal("");
  const state = signal<"idle" | "busy" | "ok" | "no">("idle");
  cleanup(() => value.set(""));
  const submit = async () => {
    const code = value().trim();
    if (!code || state() === "busy" || state() === "ok") return;
    state.set("busy");
    try {
      const matches = await props.test(code);
      if (matches) value.set("");
      state.set(matches ? "ok" : "no");
    } catch { state.set("no"); }
  };
  return <Modal id="settings-recovery-dialog" title="测试恢复码" close={props.close} height={260}
    dirty={() => recoveryTestDirty(value(), state())} discardTitle="放弃恢复码?">{(request) => <>
    <SecretField id="settings-recovery-input" label="恢复码" autoFocus value={value()} set={next => { value.set(next); if (state() === "no") state.set("idle"); }}
      submit={() => void submit()} disabled={state() === "busy" || state() === "ok"} />
    <If when={state() === "ok"}><Text testID="settings-recovery-ok" class="text-sm font-medium text-success-fg">恢复码有效</Text></If>
    <If when={state() === "no"}><Text testID="settings-recovery-mismatch" class="text-sm text-danger">恢复码不匹配，请检查你保存的那份。</Text></If>
    <Actions>
      <View class="flex-1" />
      <If when={state() !== "ok"} else={<Button testID="settings-recovery-close" label="完成" variant="primary" onPress={props.close} />}>
        <Button testID="settings-recovery-cancel" label="取消" variant="tertiary" onPress={request} />
        <Button testID="settings-recovery-submit" label={state() === "busy" ? "正在检查…" : "测试"} variant="primary"
          disabled={state() === "busy" || !value().trim()} onPress={() => void submit()} />
      </If>
    </Actions>
  </>}</Modal>;
}

function SignOutDialog(props: { signOut: (options?: SignOutOptions) => Promise<void>; hasOtherClient: boolean; close: () => void }) {
  const busy = signal(false);
  const failed = signal<string | null>(null);
  const canForceOffline = signal(false);
  const revokeDevice = signal(true);
  const effectiveRevoke = () => props.hasOtherClient && revokeDevice();
  const confirm = async (forceOffline = false) => {
    busy.set(true);
    failed.set(null);
    try {
      await props.signOut({
        ...(effectiveRevoke() && { revokeDevice: true }),
        ...(forceOffline && { forceOffline: true }),
      });
    } catch (error) {
      if (!forceOffline && enrollmentError(error) === "push_unregister") {
        canForceOffline.set(true);
        failed.set("当前离线，无法通知服务器停止推送。你可以联网后重试，或点击「仍要退出」清除本机登录信息。");
      } else {
        canForceOffline.set(false);
        failed.set(error instanceof LocalAccountDetachError ? error.message : "退出未完成，请重试。");
      }
      busy.set(false);
    }
  };
  return <Modal id="settings-signout-dialog" title="退出登录？" close={props.close} height={props.hasOtherClient ? 300 : 260} dismissable={!busy()}>
    <Bullets lines={["这台设备上的登录信息和密钥会被清除", "草稿原文保留在本机，重新登录同一账号后可查看", "之后需要重新登录，并由可信设备批准或使用恢复码"]} />
    <If when={props.hasOtherClient}>
      <Checkbox testID="settings-signout-revoke" checked={effectiveRevoke()} disabled={busy()}
        onChange={({ checked }) => revokeDevice.set(checked)} class="mt-2 flex-row items-center gap-2"
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}
        indicatorClass="h-[17px] w-[17px] items-center justify-center rounded-[3px] border border-input checked:border-primary checked:bg-primary"
        indicator={<If when={effectiveRevoke()}><Icon name="check" size={13} color={ink.onPrimary} /></If>}>
        <Text class="text-xs text-subtitle">同时从账号设备列表移除这台设备</Text>
      </Checkbox>
    </If>
    <If when={failed()}>{message => <Text class="text-sm text-danger">{message()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-signout-cancel" label="取消" variant="tertiary" onPress={props.close} disabled={busy()} /></View>
      <If when={canForceOffline()}>
        <DangerButton id="settings-signout-force" label="仍要退出" text={busy() ? "正在退出…" : "仍要退出"} busy={busy()}
          onPress={() => { if (!busy()) void confirm(true); }} />
      </If>
      <If when={!canForceOffline()}>
        <DangerButton id="settings-signout-confirm" label="退出登录" text={busy() ? "正在退出…" : "退出登录"} busy={busy()}
          onPress={() => { if (!busy()) void confirm(false); }} />
      </If>
    </View>
  </Modal>;
}

function RemoveDialog(props: { device: SettingsDevice; remove: () => void; close: () => void; note?: string | undefined }) {
  const name = () => props.device.name;
  return <Modal id="settings-remove-dialog" title={`移除 ${name()}？`} close={props.close} height={320}>
    <Bullets lines={removalLines(props.device)} />
    <If when={props.note}>{(text) => <Text testID="settings-remove-note" class="text-sm text-warning-fg">{text()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-remove-cancel" label="取消" variant="tertiary" onPress={props.close} /></View>
      <DangerButton id="settings-remove-confirm" label={`移除 ${name()}`} onPress={props.remove} />
    </View>
  </Modal>;
}

function glyphOf(device: SettingsDevice): GlyphName {
  if (device.kind === "machine") return "server";
  if (device.platform?.startsWith("iOS")) return "phone";
  return /mini/i.test(device.name) ? "mini" : "notebook";
}

export function MenuItem(props: { id: string; label: string; danger?: boolean; onPress: () => void }) {
  return <View testID={props.id} role="button" accessibilityLabel={props.label} onPress={props.onPress}
    class="h-8 justify-center rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill-weak">
    <Text class="text-sm" classList={{ "text-title": !props.danger, "text-danger": !!props.danger }}>{props.label}</Text>
  </View>;
}

function DeviceRow(props: {
  device: SettingsDevice; first?: boolean; rename?: () => void; securityCode?: () => void; remove?: () => void;
  removal?: RemovalState;
}) {
  const menu = signal(false);
  const choose = (action?: () => void) => () => { menu.set(false); action?.(); };
  const removed = () => !!props.device.removed;
  const detail = () => [props.device.kind === "machine" ? "机器" : props.device.machine ? "客户端 · 机器" : "客户端",
    props.device.platform, props.device.removed ? `已于 ${props.device.removed}移除` : props.device.added ? `添加于 ${props.device.added}` : undefined].filter(Boolean).join(" · ");
  // A removal in flight, or one that did not finish, belongs to a device the verified roster still lists; once it lists it removed, the row is 已移除.
  const removal = () => visibleRemoval(props.device, props.removal);
  const pending = () => removal()?.state === "pending";
  const status = () => removed() ? "已移除" : pending() ? REMOVING : props.device.online === true ? "在线" : props.device.online === false ? (props.device.lastSeen ? `${props.device.lastSeen}在线` : "离线") : undefined;
  const failure = () => { const r = removal(); return r?.state === "failed" ? r.text : undefined; };
  const retry = () => { const r = removal(); return r?.state === "failed" && r.retry; };
  const hasMenu = () => !removed() && !pending() && !!(props.rename || props.securityCode || props.remove);
  return <View testID={`settings-device:${props.device.id}`} class="min-h-[58px] flex-row items-center gap-3.5 px-1 py-2.5"
    classList={{ "border-t border-hairline": !props.first }}>
    <Glyph name={glyphOf(props.device)} tint={removed() ? "helper" : "description"} />
    <View class="min-w-0 flex-1">
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        <Text class="min-w-0 shrink text-sm font-medium leading-[22px]" classList={{ "text-title": !removed(), "text-helper": removed() }}>{props.device.name}</Text>
        <If when={props.device.current}><View class="h-5 shrink-0 justify-center rounded-full bg-fill-weak px-2"><Text class="text-xs font-medium text-subtitle">这台设备</Text></View></If>
      </View>
      <Text class="text-xs leading-[18px]" classList={{ "text-description": !removed(), "text-helper": removed() }}>{detail()}</Text>
      <If when={failure()}>{text => <Text testID={`settings-device-removal:${props.device.id}`} class="text-xs leading-[18px] text-danger">{text()}</Text>}</If>
    </View>
    <If when={retry() && props.remove}>
      <View class="shrink-0"><Button testID={`settings-device-retry:${props.device.id}`} label="重试" variant="tertiary" compact onPress={props.remove} /></View>
    </If>
    <If when={status()}>{text => <View testID={pending() ? `settings-device-removing:${props.device.id}` : undefined} class="shrink-0 flex-row items-center gap-1.5">
      <If when={!removed() && !pending()}><Dot color={props.device.online ? "bg-success" : "bg-fill-strong"} /></If>
      <Text class="text-xs text-description">{text()}</Text>
    </View>}</If>
    <If when={hasMenu()} else={<If when={removed() || pending()}><View class="w-8 shrink-0" /></If>}>
      <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
        trigger={<View testID={`settings-device-menu:${props.device.id}`} role="button" accessibilityLabel={`${props.device.name} 的更多操作`}
          class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
        popupClass="w-[184px] rounded-xl border border-hairline bg-popover p-1 shadow-md">
        <If when={props.rename}>
          <MenuItem id={`settings-device-rename:${props.device.id}`} label="重命名" onPress={choose(props.rename)} />
        </If>
        <If when={props.securityCode}>
          <MenuItem id={`settings-device-security:${props.device.id}`} label="查看安全码" onPress={choose(props.securityCode)} />
        </If>
        <If when={props.remove}>
          <MenuItem id={`settings-device-remove:${props.device.id}`} label="移除设备" danger onPress={choose(props.remove)} />
        </If>
      </Popover>
    </If>
  </View>;
}

const relayState: Record<ConnectionState, string> = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
};

const groups = [
  { id: "clients", title: "客户端", filter: (d: SettingsDevice) => d.kind === "client" && !d.removed },
  { id: "machines", title: "机器", filter: (d: SettingsDevice) => d.kind === "machine" && !d.removed },
  { id: "removed", title: "已移除", filter: (d: SettingsDevice) => !!d.removed },
];

export function AccountPage(props: { account?: SettingsAccount; addDevice?: () => void; /** 管理登录方式: opens the in-app 登录方式 page. */ openLoginMethods?: () => void;
  /** More to say before removing a device. */ removalNote?: (device: string) => string | undefined }) {
  type Overlay = { kind: "rename" | "security" | "remove"; device: SettingsDevice } | { kind: "recovery" | "signout" | "relay" | "passphrase" | "clear-passphrase" | "local-only" };
  const overlay = signal<Overlay | null>(null);
  const close = () => overlay.set(null);
  const device = (kind: "rename" | "security" | "remove") => { const o = overlay(); return o && o.kind === kind && "device" in o ? o.device : null; };
  // An entry is read only while the verified roster still lists the device (DeviceRow), so it clears by itself.
  const removals = props.account?.removals ?? removalTracker();
  const removeNow = (target: SettingsDevice) => {
    const run = props.account?.removeDevice;
    return run ? removals.run(target, device => run(device as SettingsDevice)) : Promise.resolve();
  };
  const grouped = () => groups.map(group => ({ ...group, items: props.account?.devices?.filter(group.filter) ?? [] })).filter(group => group.items.length > 0);
  const initial = () => (props.account?.name ?? props.account?.email ?? "").slice(0, 1).toUpperCase();
  return <View testID="settings-account-page" class="gap-8 pt-4">
    <If when={props.account?.name || props.account?.email}>
      <View class="flex-row items-center gap-3.5">
        <View class="h-12 w-12 shrink-0 items-center justify-center rounded-full bg-fill">
          <Text class="text-lg font-semibold text-title">{initial()}</Text>
        </View>
        <View class="min-w-0 flex-1">
          <If when={props.account?.name}><Text testID="settings-account-name" class="text-[17px] font-semibold leading-6 text-title">{props.account?.name}</Text></If>
          <If when={props.account?.email}><Text class="text-[13px] leading-[22px] text-subtitle">{props.account?.email}</Text></If>
          <If when={props.account?.loginMethods}><Text class="text-xs leading-[22px] text-description">{`登录方式：${props.account?.loginMethods}`}</Text></If>
        </View>
        <If when={props.openLoginMethods}><TextButton id="settings-manage-login" label="管理登录方式" onPress={() => props.openLoginMethods?.()} /></If>
      </View>
    </If>
    <If when={props.account?.relay}>{relay => <Section title="服务器">
      <View class="min-h-[58px] flex-row items-center gap-3.5 px-1 py-2.5">
        <Glyph name="server" />
        <View class="min-w-0 flex-1">
          <Text testID="settings-relay" class="font-mono text-sm font-medium leading-[22px] text-title">{relay()}</Text>
          <Text class="text-xs leading-[18px] text-description">中继只转发加密后的数据，看不到对话内容</Text>
        </View>
        <If when={props.account?.connection}>{state => <View testID="settings-relay-state" class="shrink-0 flex-row items-center gap-1.5">
          <Dot color={state() === "connected" ? "bg-success" : "bg-fill-strong"} />
          <Text class="text-xs text-description">{relayState[state()]}</Text>
        </View>}</If>
        <If when={props.account?.changeRelay}><TextButton id="settings-relay-change" label="更改" onPress={() => overlay.set({ kind: "relay" })} /></If>
      </View>
    </Section>}</If>
    <If when={props.account?.recoveryBackup}>{backup => {
      const state = () => backup().state();
      const summary = () => backupSummary(state());
      return <Section title="备份与恢复">
        <View testID="settings-backup-card" class="gap-3 rounded-[14px] border border-hairline bg-surface px-4 py-3.5 shadow-xs">
          <View class="flex-row items-center gap-3.5">
            <If when={summary().protected} else={<Glyph name="key" tint="description" />}>
              <Glyph name="circleCheck" tint="success-fg" />
            </If>
            <View class="min-w-0 flex-1">
              <Text testID="settings-backup-status" class="text-sm font-medium leading-[22px] text-title">{summary().title}</Text>
              <Text class="text-xs leading-[18px] text-description">{summary().detail}</Text>
            </View>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button testID="settings-passphrase-vault-open" compact variant={state().hasPassphraseVault ? "secondary" : "primary"}
              label={state().hasPassphraseVault ? "更换恢复口令" : "设置恢复口令"} onPress={() => overlay.set({ kind: "passphrase" })} />
            <If when={state().hasPassphraseVault}>
              <Button testID="settings-passphrase-vault-clear" compact variant="tertiary" label="删除恢复口令" onPress={() => overlay.set({ kind: "clear-passphrase" })} />
            </If>
            <If when={state().localOnly} else={
              <Button testID="settings-local-only-toggle" compact variant="tertiary" label="仅本地保管恢复密钥" onPress={() => overlay.set({ kind: "local-only" })} />
            }>
              <Button testID="settings-local-only-disable" compact variant="tertiary" label="关闭仅本地保管" onPress={() => void backup().setLocalOnlyMode(false)} />
            </If>
          </View>
        </View>
      </Section>;
    }}</If>
    <If when={props.account?.recoverySaved || props.account?.testRecovery}>
      <Section title="恢复码">
        <View class="min-h-[71px] flex-row items-center gap-3.5 rounded-[14px] border border-hairline bg-surface px-4 py-3.5 shadow-xs">
          <If when={props.account?.recoverySaved}><Glyph name="circleCheck" tint="success-fg" /></If>
          <View class="min-w-0 flex-1">
            <If when={props.account?.recoverySaved}>{saved => <Text testID="settings-recovery-status" class="text-sm font-medium leading-[22px] text-title">{`已于 ${saved()}确认保存`}</Text>}</If>
            <Text class="text-xs leading-[18px] text-description">恢复码创建后无法再次查看。可以随时输入它，确认手里那份仍然有效。</Text>
          </View>
          <If when={props.account?.testRecovery}>
            <View class="shrink-0"><Button testID="settings-recovery-test" label="测试恢复码" compact onPress={() => overlay.set({ kind: "recovery" })} /></View>
          </If>
        </View>
      </Section>
    </If>
    <If when={grouped().length > 0 || props.addDevice}>
      <Section title="设备" action={<If when={props.addDevice}><Button testID="settings-add-device" label="添加设备" compact variant="primary"
        leading={<Icon name="plus" size={14} color={token("primary-foreground")} />} onPress={props.addDevice} /></If>}>
        <Each of={grouped()} key={group => group.id}>{(group, groupIndex) => <View>
          <Text class="px-1 pb-0.5 text-[11px] font-semibold tracking-[0.04em] text-description" classList={{ "pt-1.5": groupIndex() === 0, "pt-4": groupIndex() !== 0 }}>{group().title}</Text>
          <Each of={group().items} key={device => device.id}>{(item, index) => <DeviceRow device={item()} first={index() === 0}
            rename={props.account?.rename ? () => overlay.set({ kind: "rename", device: item() }) : undefined}
            securityCode={props.account?.securityCode?.(item().id) ? () => overlay.set({ kind: "security", device: item() }) : undefined}
            removal={removals.of(item().id)}
            remove={props.account?.removeDevice && !item().current ? () => overlay.set({ kind: "remove", device: item() }) : undefined} />}</Each>
        </View>}</Each>
        <View class="flex-row flex-wrap items-center px-1 pt-3">
          <Text class="text-xs leading-[18px] text-description">Mac / iPhone：在新设备上登录后到这里批准。Linux 机器：运行</Text>
          <View class="ml-1 rounded-[5px] bg-fill-weak px-1.5"><Text class="font-mono text-xs leading-[18px] text-subtitle">bosun join</Text></View>
          <Text class="text-xs leading-[18px] text-description">。</Text>
        </View>
      </Section>
    </If>
    <If when={props.account?.signOut}>
      <View class="border-t border-hairline pt-5">
        <View class="self-start"><Button testID="settings-signout" label="退出登录" variant="tertiary" onPress={() => overlay.set({ kind: "signout" })} /></View>
      </View>
    </If>
    <If when={device("rename")}>{item => <RenameDialog device={item()} close={close}
      rename={name => props.account!.rename!(item().id, name)} />}</If>
    <If when={device("security")}>{item => <SecurityCodeDialog device={item()} close={close} code={props.account?.securityCode?.(item().id) ?? []} />}</If>
    <If when={overlay()?.kind === "recovery" ? props.account?.testRecovery : undefined}>{test => <RecoveryTestDialog test={test()} close={close} />}</If>
    <If when={overlay()?.kind === "passphrase" ? props.account?.recoveryBackup : undefined}>{backup => <PassphraseVaultDialog backup={backup()} close={close} />}</If>
    <If when={overlay()?.kind === "clear-passphrase" ? props.account?.recoveryBackup : undefined}>{backup => <ClearPassphraseDialog backup={backup()} close={close} />}</If>
    <If when={overlay()?.kind === "local-only" ? props.account?.recoveryBackup : undefined}>{backup => <LocalOnlyDialog backup={backup()} close={close} />}</If>
    <If when={overlay()?.kind === "relay" ? props.account?.changeRelay : undefined}>{change => <RelayDialog change={change()} close={close} />}</If>
    <If when={overlay()?.kind === "signout" ? props.account?.signOut : undefined}>{signOut =>
      <SignOutDialog signOut={signOut()} hasOtherClient={(props.account?.devices ?? []).some(device => device.kind === "client" && !device.current && !device.removed)} close={close} />
    }</If>
    <If when={props.account?.removeDevice ? device("remove") : null}>{target => <RemoveDialog device={target()} close={close} note={props.removalNote?.(target().id)}
      remove={() => { const chosen = target(); close(); void removeNow(chosen); }} />}</If>
  </View>;
}
