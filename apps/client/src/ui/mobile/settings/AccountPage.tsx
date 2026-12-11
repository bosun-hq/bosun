// 账号与设备: who this account is, its devices (rename, security code, remove) and sign out. Each action is the
// desktop account page's own, through the same `SettingsAccount` operations; one that the host did not supply is not drawn.
// Removing a device and signing out are never one press: a sheet names what happens and asks first.
import { generateRecoveryPassphrase } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { cleanup, effect, keyboardFrame, safeArea, Scroll, signal, Text, token, View, windowSize, type ViewRef } from "nsh";
import { Input, Sheet } from "nsh/base";
import type { RecoveryBackupPort, RecoveryBackupState } from "../../../enrollment/account";
import type { SettingsAccount, SettingsDevice } from "../../settings/AccountPage";
import { renameDirty } from "../../../enrollment/dirty";
import type { RemovalOutcome } from "../../../enrollment/removal-outcome";
import { Dot, Icon } from "../../kit";
import { measured } from "../../measure";
import { GroupRow, MobileDiscardConfirm, PillButton, StatePill, TOUCH } from "../kit";
import { inputSheetLayout } from "../layout-rules";
import { closeGuard } from "../../closeGuard";
import { guardedSheet } from "../../closePolicy";
import { decisionGuard } from "../../decisionGuard";
import { touch } from "../touch";
import { ActionRow, Block, ConfirmSheet, Consequences, DangerPill, PageFrame, Rule, ValueRow } from "./parts";
import { enrollmentError } from "../../../enrollment/adapter";
import { removalLines, REMOVING, type RemovalState, visibleRemoval } from "../../settings/removal-model";
import { removalTracker } from "../../settings/removal-tracker";
import { accountInitial, accountTitle, deviceDetail, deviceGroups, deviceStatus } from "./settingsModel";
import { isPlaceholderName, UNNAMED_MACHINE } from "../../../data/machine-name";

type OnDevice<K extends string> = { kind: K; device: SettingsDevice };
type OpenSheet = OnDevice<"actions"> | OnDevice<"rename"> | OnDevice<"security"> | OnDevice<"remove"> | { kind: "signout" | "passphrase" | "clear-passphrase" | "local-only" };

function mobileBackupStatus(state: RecoveryBackupState): string {
  if (state.localOnly) return "仅本地保管";
  if (state.readiness === "protected_auto") return "系统钥匙串同步";
  if (state.readiness === "protected_vault") return "已设恢复口令";
  if (state.readiness === "multi_device") return "多设备保护中";
  return "未备份";
}

function mobilePassphraseError(error: unknown): string {
  if (error instanceof ProtocolError) {
    if (error.code === "passphrase_too_short") return "恢复口令至少需要 10 个字符。";
    if (error.code === "passphrase_digits_only") return "恢复口令不能为纯数字，请包含字母或词组。";
    if (error.code === "passphrase_weak") return "该口令过于简单，请换一个更难猜测的词组。";
  }
  if (enrollmentError(error) === "invalid_recovery") return "恢复码不匹配，请检查你保存的那份恢复码。";
  return "保存恢复口令未完成，请检查网络后重试。";
}

function PassphraseSheet(props: { backup: RecoveryBackupPort; close: () => void }) {
  const needsCode = () => !props.backup.state().hasSyncedRecovery;
  const recoveryCode = signal("");
  const passphrase = signal("");
  const confirm = signal("");
  const reveal = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  cleanup(() => { recoveryCode.set(""); passphrase.set(""); confirm.set(""); });
  const layout = () => inputSheetLayout({
    windowWidth: windowSize().width,
    windowHeight: windowSize().height,
    keyboardHeight: keyboardFrame().height,
    topInset: safeArea().top,
    bottomInset: safeArea().bottom,
    minContentHeight: 220,
    restingBottom: 20,
  });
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
      error.set(mobilePassphraseError(failure));
      busy.set(false);
    }
  };
  return (
    <Sheet open accessibilityLabel="设置恢复口令" {...guardedSheet}
      popupClass="rounded-t-[20px] bg-background"
      popupStyle={{ paddingBottom: layout().paddingBottom, paddingLeft: safeArea().left, paddingRight: safeArea().right, maxHeight: layout().maxHeight }}
      backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open && !busy()) props.close(); }}>
      <View testID="passphrase-sheet" class="min-h-0 shrink">
        <View class="min-h-[52px] flex-row items-center gap-2 px-5">
          <Text role="header" class="min-w-0 flex-1 truncate text-xl font-bold text-title">{props.backup.state().hasPassphraseVault ? "更换恢复口令" : "设置恢复口令"}</Text>
          <View role="button" testID="passphrase-sheet:close" accessibilityLabel="关闭" onPress={() => { if (!busy()) props.close(); }}
            class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
            <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} color={token("description")} /></View>
          </View>
        </View>
        <Scroll class="min-h-0 shrink" contentClass="gap-3 px-5 pb-2">
          <Text class="text-[13px] leading-[18px] text-description">恢复口令在本机加密你的恢复密钥后上传密文，服务器无法看到口令或记录内容。</Text>
          <If when={needsCode()}>
            <View class="h-11 justify-center rounded-[10px] bg-fill px-3">
              <Input testID="passphrase-recovery-input" accessibilityLabel="当前恢复码" placeholder="输入当前恢复码" autoCorrect={false}
                disabled={busy()} class="text-[17px] text-body" value={recoveryCode()} onChange={e => { recoveryCode.set(e.value); error.set(null); }} />
            </View>
          </If>
          <View class="h-11 justify-center rounded-[10px] bg-fill px-3">
            <Input testID="passphrase-input" accessibilityLabel="恢复口令" placeholder="输入恢复口令（至少 10 个字符）" masked={!reveal()} autoCorrect={false}
              disabled={busy()} class="text-[17px] text-body" value={passphrase()} onChange={e => { passphrase.set(e.value); error.set(null); }} />
          </View>
          <View class="h-11 justify-center rounded-[10px] bg-fill px-3">
            <Input testID="passphrase-confirm-input" accessibilityLabel="确认恢复口令" placeholder="再次输入恢复口令" masked={!reveal()} autoCorrect={false}
              disabled={busy()} class="text-[17px] text-body" value={confirm()} onChange={e => { confirm.set(e.value); error.set(null); }} onSubmit={() => void submit()} />
          </View>
          <View class="flex-row gap-2">
            <PillButton label="随机生成 4 词口令" testID="passphrase-generate" disabled={busy()} grow onPress={generate} />
            <PillButton label={reveal() ? "隐藏" : "显示"} testID="passphrase-reveal" disabled={busy()} onPress={() => reveal.update(v => !v)} />
          </View>
          <If when={error()}>{message => <Text testID="passphrase-error" class="text-[14px] text-danger">{message()}</Text>}</If>
          <PillButton label={busy() ? "正在加密并保存…" : "保存"} variant="primary" testID="passphrase-save"
            disabled={busy() || !passphrase().trim() || !confirm().trim()} onPress={() => void submit()} />
        </Scroll>
      </View>
    </Sheet>
  );
}

function deviceIcon(device: SettingsDevice) {
  if (device.kind === "machine") return "server" as const;
  if (device.platform?.startsWith("iOS")) return "smartphone" as const;
  return /mini/i.test(device.name) ? "monitor" as const : "laptop" as const;
}

type DeviceStep = OnDevice<"actions"> | OnDevice<"rename"> | OnDevice<"security"> | OnDevice<"remove">;

/** The rename step's body: its own typed state (so a step that is left starts clean), and the question "放弃修改?" asks about it. */
function RenameStep(props: { device: SettingsDevice; rename: (name: string) => Promise<void>; close: () => void; request: () => void; dirty: (probe: (() => boolean) | null) => void; busy: (saving: boolean) => void; inlineActions?: boolean }) {
  // The stand-in word for a machine with no name is not a name anybody chose: the field starts empty and says it as a placeholder.
  const start = isPlaceholderName(props.device.name) ? "" : props.device.name;
  const value = signal(start);
  const failed = signal(false);
  const saving = signal(false);
  let closed = false;
  props.dirty(() => renameDirty(value(), start));
  cleanup(() => {
    closed = true;
    props.dirty(null);
    props.busy(false);
  });
  const canSave = () => { const name = value().trim(); return !saving() && name !== "" && name !== props.device.name; };
  const save = async () => {
    const name = value().trim();
    if (!canSave()) return;
    saving.set(true);
    props.busy(true);
    failed.set(false);
    try {
      await props.rename(name);
      if (!closed) props.close();
    } catch {
      if (!closed) failed.set(true);
    } finally {
      saving.set(false);
      if (!closed) props.busy(false);
    }
  };
  return (
    <View class="gap-2.5">
      <View class={props.inlineActions ? "flex-row items-center gap-2.5" : "gap-2.5"}>
        <View ref={measured("p5:rename-field")} class="h-11 justify-center rounded-[10px] bg-fill px-3" classList={{ "min-w-0 flex-1": !!props.inlineActions }}>
          <Input testID="rename-input" accessibilityLabel="名称" autoFocus autoCorrect={false} disabled={saving()} class="text-[17px] text-body"
            value={value()} placeholder={start === "" ? UNNAMED_MACHINE : undefined} onChange={(event) => { value.set(event.value); failed.set(false); }} onSubmit={() => void save()} />
        </View>
        <View class="flex-row gap-2.5" classList={{ "shrink-0": !!props.inlineActions }}>
          <PillButton label="取消" testID="rename-cancel" disabled={saving()} onPress={props.request} grow={!props.inlineActions} />
          <PillButton label="保存" variant="primary" testID="rename-save" disabled={!canSave()} onPress={() => void save()} grow={!props.inlineActions} />
        </View>
      </View>
      <If when={failed()}><Text testID="rename-error" class="text-[15px] text-danger">名称未能保存，请重试。</Text></If>
    </View>
  );
}

function SecurityStep(props: { device: SettingsDevice; code: string[]; close: () => void }) {
  return (
    <>
      <View testID="security-code" class="w-full items-center gap-1 rounded-xl bg-fill-weak px-4 py-3">
        <Text class="font-mono text-base font-semibold text-title">{props.code.slice(0, 4).join(" ")}</Text>
        <Text class="font-mono text-base font-semibold text-title">{props.code.slice(4).join(" ")}</Text>
      </View>
      <PillButton label="完成" variant="primary" testID="security-done" onPress={props.close} />
    </>
  );
}

const stepTestID: Record<DeviceStep["kind"], string> = { actions: "device-actions", rename: "rename-sheet", security: "security-sheet", remove: "remove-sheet" };

/**
 * One sheet for a device's actions and for what an action leads to (rename, security code, removal). It stays mounted while the step changes:
 * a second sheet presented while the first was still being dismissed never appeared on iOS (UIKit refuses to present over a sheet that is
 * leaving), and the page's state said "remove" with nothing on screen. The title and the body change; each step's body is made when the
 * step is reached and gone when it is left, so its state starts clean. A swipe or a press outside does nothing (× and 取消 close it, and
 * Escape asks first while a rename has unsaved typing); the new title takes the screen reader's focus.
 */
function DeviceSheet(props: {
  step: () => DeviceStep | undefined; set: (next: OpenSheet | null) => void; close: () => void;
  account: () => SettingsAccount; code: (device: SettingsDevice) => string[] | undefined; removeNow: (device: SettingsDevice) => Promise<void>;
  removalNote?: ((device: string) => string | undefined) | undefined;
}) {
  // The step goes away with the sheet: the last one stays readable for the moment the sheet is leaving.
  let last: DeviceStep | undefined;
  const step = (): DeviceStep => { const now = props.step(); if (now) last = now; return last as DeviceStep; };
  // Read when a close is asked for (not reactive): the rename step registers what it holds typed.
  let dirtyProbe: (() => boolean) | null = null;
  const renameBusy = signal(false);
  const guard = closeGuard({
    dirty: () => step().kind === "rename" && (dirtyProbe?.() ?? false),
    busy: () => step().kind === "rename" && renameBusy(),
    resetOn: () => props.step(),
    close: props.close,
  });
  const request = () => guard.request("button");
  // The step changes in place, with nothing between: the second tap of a fast double tap on 移除设备 lands on the 移除 pill drawn where the row was.
  // That pill takes only a press that began after its step settled (the press guard of the approval buttons: ~700 ms, the press-down bound to it).
  const removal = decisionGuard({ key: () => `${step().kind}|${step().device.id}`, delayMs: () => 700 });
  const title = () => {
    const now = step();
    return now.kind === "rename" ? "重命名" : now.kind === "security" ? `${now.device.name} 的安全码` : now.kind === "remove" ? `移除 ${now.device.name}？` : now.device.name;
  };
  const tid = () => stepTestID[step().kind];
  let heading: ViewRef | null | undefined;
  // VoiceOver reads the new step: a rename leaves the focus to its field.
  effect(() => { const now = step(); if (now.kind !== "rename") heading?.focus?.(); });
  const layout = () => inputSheetLayout({
    windowWidth: windowSize().width,
    windowHeight: windowSize().height,
    keyboardHeight: keyboardFrame().height,
    topInset: safeArea().top,
    bottomInset: safeArea().bottom,
    minContentHeight: 160,
    restingBottom: 20,
  });
  return (
    <Sheet open accessibilityLabel={title()} {...guardedSheet}
      popupClass="rounded-t-[20px] bg-background"
      popupStyle={{ paddingBottom: layout().paddingBottom, paddingLeft: safeArea().left, paddingRight: safeArea().right, maxHeight: layout().maxHeight }}
      backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.close(); }}>
      {/* The step stays mounted under the question: "继续编辑" finds the typed text where it was. */}
        <View testID={tid()} class="min-h-0 shrink" style={guard.confirming() ? { display: "none" } : undefined}>
          <View class={`flex-row items-center gap-2 px-5 ${layout().compact ? "min-h-[44px]" : "min-h-[52px]"}`}>
            <Text ref={(view) => { heading = view; }} role="header" class="min-w-0 flex-1 truncate text-xl font-bold text-title">{title()}</Text>
            <View ref={touch(`${tid()}:close`)} role="button" testID={`${tid()}:close`} accessibilityLabel="关闭" onPress={request}
              class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
              <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} color={token("description")} /></View>
            </View>
          </View>
          {/* Rename renders directly (not inside a shrinking Scroll) so auto-height sheet + keyboard padding never squishes or hides the form on iOS. */}
          <If when={step().kind === "rename"} else={
            <Scroll class="min-h-0 shrink" contentClass="gap-3 px-5 pb-1">
              <If when={step().kind === "actions"}>
                <View>
                  <If when={props.account().rename}>
                    <ActionRow label="重命名" testID="device-action:rename" onPress={() => props.set({ kind: "rename", device: step().device })} />
                  </If>
                  <If when={props.code(step().device)}>
                    <ActionRow label="查看安全码" testID="device-action:security" onPress={() => props.set({ kind: "security", device: step().device })} />
                  </If>
                  <If when={props.account().removeDevice && !step().device.current}>
                    <ActionRow label="移除设备" danger testID="device-action:remove" onPress={() => props.set({ kind: "remove", device: step().device })} />
                  </If>
                </View>
              </If>
              <If when={step().kind === "security"}>
                <SecurityStep device={step().device} close={props.close} code={props.code(step().device) ?? []} />
              </If>
              <If when={step().kind === "remove"}>
                <Consequences lines={removalLines(step().device)} />
                <If when={props.removalNote?.(step().device.id)}>{(text) => <Text testID="remove-sheet:note" class="text-sm text-warning-fg">{text()}</Text>}</If>
                <View class="gap-2 pt-1">
                  <DangerPill label={`移除 ${step().device.name}`} testID="remove-sheet:confirm" busy={removal.locked()} onPress={() => {}}
                    press={removal.press("confirm", () => { const device = step().device; props.close(); void props.removeNow(device); })} />
                  <PillButton label="取消" testID="remove-sheet:cancel" onPress={props.close} />
                </View>
              </If>
            </Scroll>
          }>
            <View class="gap-3 px-5 pb-1">
              <RenameStep device={step().device} close={props.close} request={request} dirty={(probe) => { dirtyProbe = probe; }}
                busy={(saving) => renameBusy.set(saving)}
                inlineActions={layout().inlineActions}
                rename={(name) => props.account().rename!(step().device.id, name)} />
            </View>
          </If>
        </View>
      <If when={guard.confirming()}><View class="px-5"><MobileDiscardConfirm guard={guard} title="放弃修改?" /></View></If>
    </Sheet>
  );
}

function DeviceRow(props: { device: SettingsDevice; onPress?: () => void; removal?: RemovalState }) {
  const removed = () => !!props.device.removed;
  // A removal in flight, or one that did not finish, belongs to a device the verified roster still lists; once it lists it removed, the row is 已移除.
  const removal = () => visibleRemoval(props.device, props.removal);
  const pending = () => removal()?.state === "pending";
  const failure = () => { const r = removal(); return r?.state === "failed" ? r.text : undefined; };
  const status = () => pending() ? REMOVING : deviceStatus(props.device);
  return (
    <GroupRow tall onPress={props.onPress} testID={`device:${props.device.id}`} label={props.device.name}>
      <View class="shrink-0 items-center justify-center rounded-lg" classList={{ "bg-fill": !removed(), "bg-fill-weak": removed() }} style={{ width: 32, height: 32 }}>
        <Icon name={deviceIcon(props.device)} size={18} color={removed() ? token("helper") : token("subtitle")} />
      </View>
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row items-center gap-2">
          <Text class="min-w-0 shrink truncate text-[17px] font-semibold" classList={{ "text-title": !removed(), "text-helper": removed() }}>{props.device.name}</Text>
          <If when={props.device.current}><View class="shrink-0"><StatePill text="这台设备" tone="neutral" /></View></If>
        </View>
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <If when={status()}>{(text) => (
            <View testID={pending() ? `device-removing:${props.device.id}` : undefined} class="shrink-0 flex-row items-center gap-1.5">
              <If when={!removed() && !pending()}><Dot color={props.device.online ? "bg-success" : "bg-fill-strong"} /></If>
              <Text class="text-[13px] text-description">{text()}</Text>
            </View>
          )}</If>
          <Text class="min-w-0 shrink text-xs leading-[18px]" classList={{ "text-description": !removed(), "text-helper": removed() }}>{deviceDetail(props.device)}</Text>
        </View>
        <If when={failure()}>{(text) => <Text testID={`device-removal:${props.device.id}`} class="text-[13px] leading-[18px] text-danger">{text()}</Text>}</If>
      </View>
    </GroupRow>
  );
}

export function AccountPage(props: { account: SettingsAccount; onBack: () => void; /** 管理登录方式: pushes the 登录方式 page. Drawn only with the account's port. */ openLoginMethods?: () => void;
  removalNote?: (device: string) => string | undefined }) {
  const account = () => props.account;
  const sheet = signal<OpenSheet | null>(null);
  const close = () => sheet.set(null);
  /** The open sheet when it is of this kind; one `If` per kind keeps each sheet's own state while another is not up. */
  /** The device sheet (actions, and the rename, security code or removal they lead to) is ONE sheet whose step changes. */
  const deviceStep = (): DeviceStep | undefined => {
    const current = sheet();
    return current && "device" in current ? current : undefined;
  };
  const backupBusy = signal(false);
  const backupError = signal<string | null>(null);
  const pick = <K extends OpenSheet["kind"]>(kind: K) => {
    const current = sheet();
    return current?.kind === kind ? current as Extract<OpenSheet, { kind: K }> : undefined;
  };
  const signingOut = signal(false);
  const signOutError = signal<string | null>(null);
  const canForceOffline = signal(false);
  // The host owns the state (it outlives this page); an entry is read only while the verified roster still lists the device.
  const removals = account().removals ?? removalTracker();
  const removeNow = (target: SettingsDevice) => {
    const run = account().removeDevice;
    return run ? removals.run(target, (device) => run(device as SettingsDevice)) : Promise.resolve();
  };
  const state = (device: SettingsDevice) => visibleRemoval(device, removals.of(device.id));
  // While a removal runs the device has no actions; after one that did not finish the row keeps its line and its normal actions (移除 asks again).
  const canAct = (device: SettingsDevice) => !device.removed && state(device)?.state !== "pending" && !!(account().rename || account().securityCode?.(device.id) || (account().removeDevice && !device.current));
  const code = (device: SettingsDevice) => account().securityCode?.(device.id);
  const hasOtherClient = () => (account().devices ?? []).some(device => device.kind === "client" && !device.current && !device.removed);
  const signOut = async (forceOffline = false) => {
    const run = account().signOut;
    if (!run || signingOut()) return;
    signingOut.set(true);
    signOutError.set(null);
    try {
      await run({
        ...(hasOtherClient() && { revokeDevice: true }),
        ...(forceOffline && { forceOffline: true }),
      });
    } catch (error) {
      if (!forceOffline && enrollmentError(error) === "push_unregister") {
        canForceOffline.set(true);
        signOutError.set("当前离线，无法通知服务器停止推送。再次点击「仍要退出」将清除本机登录信息。");
      } else {
        canForceOffline.set(false);
        signOutError.set("退出未完成，请重试。");
      }
      signingOut.set(false);
    }
  };
  return (
    <PageFrame title="账号与设备" testID="settings-page:account" onBack={props.onBack}>
      <>
        <Block>
          <GroupRow tall>
            <View class="shrink-0 items-center justify-center rounded-full bg-fill" style={{ width: 44, height: 44 }}>
              <Text class="text-[17px] font-semibold text-title">{accountInitial(account())}</Text>
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text testID="account-name" class="text-[17px] font-semibold text-title">{accountTitle(account())}</Text>
              <If when={account().name && account().email}><Text class="text-[13px] leading-[18px] text-description">{account().email}</Text></If>
            </View>
          </GroupRow>
          <If when={account().recoverySaved}>{(saved) => <>
            <Rule />
            <ValueRow label="恢复码" value={`已于 ${saved()}确认保存`} testID="account-recovery" />
          </>}</If>
        </Block>
        <If when={account().recoveryBackup}>{(backup) => {
          const state = () => backup().state();
          return (
            <Block label="备份与恢复" testID="account-backup-block">
              <ValueRow label="当前状态" value={mobileBackupStatus(state())} testID="account-backup-status" />
              <Rule />
              <ValueRow label={state().hasPassphraseVault ? "更换恢复口令" : "设置恢复口令"} testID="account-backup-passphrase"
                onPress={() => sheet.set({ kind: "passphrase" })} />
              <If when={state().hasPassphraseVault}>
                <Rule />
                <ValueRow label="删除恢复口令" tone="danger" testID="account-backup-clear-passphrase"
                  onPress={() => { backupError.set(null); sheet.set({ kind: "clear-passphrase" }); }} />
              </If>
              <Rule />
              <If when={state().localOnly} else={
                <ValueRow label="仅本地保管恢复密钥" testID="account-backup-local-only"
                  onPress={() => { backupError.set(null); sheet.set({ kind: "local-only" }); }} />
              }>
                <ValueRow label="关闭仅本地保管" testID="account-backup-local-only-off"
                  onPress={() => void backup().setLocalOnlyMode(false)} />
              </If>
            </Block>
          );
        }}</If>
        <Each of={deviceGroups(account().devices)} key={(group) => group.id}>{(group) => (
          <Block label={group().title} testID={`device-group:${group().id}`}>
            <Each of={group().items} key={(device) => device.id}>{(device, index) => <>
              <If when={index() > 0}><Rule inset={58} /></If>
              <DeviceRow device={device()} removal={removals.of(device().id)}
                onPress={canAct(device()) ? () => sheet.set({ kind: "actions", device: device() }) : undefined} />
            </>}</Each>
          </Block>
        )}</Each>
        <If when={props.openLoginMethods && account().loginMethodsPort}>
          <Block>
            <ValueRow label="管理登录方式" testID="account-manage-login" onPress={() => props.openLoginMethods?.()} />
          </Block>
        </If>
        <If when={account().signOut}>
          <Block>
            <ValueRow label="退出登录" tone="danger" testID="account-signout" onPress={() => { signOutError.set(null); canForceOffline.set(false); sheet.set({ kind: "signout" }); }} />
          </Block>
        </If>
        <If when={pick("passphrase") && account().recoveryBackup}>
          <PassphraseSheet backup={account().recoveryBackup!} close={close} />
        </If>
        <If when={pick("clear-passphrase") && account().recoveryBackup}>
          <ConfirmSheet open testID="clear-passphrase-sheet" title="删除恢复口令？" confirmLabel="删除恢复口令" busy={backupBusy()}
            lines={["服务器上的加密恢复口令备份将被立即删除", "不会影响当前已登录设备，但所有设备离线时只能使用恢复码"]}
            error={backupError()} onClose={close} onConfirm={() => {
              if (backupBusy()) return;
              backupBusy.set(true);
              backupError.set(null);
              void account().recoveryBackup!.clearPassphraseVault().then(() => { backupBusy.set(false); close(); }, () => {
                backupBusy.set(false);
                backupError.set("删除恢复口令失败，请重试。");
              });
            }} />
        </If>
        <If when={pick("local-only") && account().recoveryBackup}>
          <ConfirmSheet open testID="local-only-sheet" title="切换为仅本地保管恢复密钥？" confirmLabel="确认仅本地保管" busy={backupBusy()}
            lines={["立即删除服务器上的所有恢复口令备份，并清除系统钥匙串同步副本", "此后新设备加入仅能由已登录设备批准，或手动输入离线恢复码", "请确认你已离线保存好恢复码，否则丢失全部设备后记录无法找回"]}
            error={backupError()} onClose={close} onConfirm={() => {
              if (backupBusy()) return;
              backupBusy.set(true);
              backupError.set(null);
              void account().recoveryBackup!.setLocalOnlyMode(true).then(() => { backupBusy.set(false); close(); }, () => {
                backupBusy.set(false);
                backupError.set("切换仅本地保管失败，请重试。");
              });
            }} />
        </If>
        <If when={pick("signout")}>
          <ConfirmSheet open testID="signout-sheet" title="退出登录？" confirmLabel={canForceOffline() ? "仍要退出" : "退出登录"} busy={signingOut()}
            lines={["这台设备上的登录信息和密钥会被清除", "草稿原文保留在本机，重新登录同一账号后可查看", "之后需要重新登录，并由可信设备批准或使用恢复码"]}
            error={signOutError()} onClose={close} onConfirm={() => void signOut(canForceOffline())} />
        </If>
        <If when={deviceStep() !== undefined}>
          <DeviceSheet step={deviceStep} set={(next) => sheet.set(next)} close={close} account={account} code={code} removeNow={removeNow} removalNote={props.removalNote} />
        </If>
      </>
    </PageFrame>
  );
}
