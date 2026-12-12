import { EmailReset } from "./EmailReset";
import { cleanup, Clipboard, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Checkbox, Input, OtpInput } from "nsh/base";
import { attachmentExport } from "bosun/attachment-export";
import { describeError } from "../../enrollment/diagnostics";
import { recoveryGroupInput } from "../../enrollment/recovery-group";
import type { Onboarding } from "./Onboarding";
import { Button, Icon, ink } from "../kit";
import { Actions, DialogTitle, LogoTile, SecretField } from "./parts";

/** Vertical positions below are measured from Desktop-Onboarding.png, in points. */
const below = (marginTop: number) => ({ marginTop });

/** Board inputs are 38pt at rest and 40pt with the 2pt focus border: a 40pt frame keeps the layout still. */
const fieldFocus = () => ({ borderColor: token("focus"), borderWidth: 2, height: 40 });
function FieldFrame(props: { children: JSX.Element }) {
  return <View class="h-10 justify-center">{props.children}</View>;
}

function Body(props: { children: JSX.Element; top: number }) {
  return <Text class="text-sm leading-[22px] text-subtitle" style={below(props.top)}>{props.children}</Text>;
}

export type DesktopSignInMethods = { github?: () => void; passkey?: () => void };

export function SignInForm(props: { form: Onboarding; methods?: DesktopSignInMethods }) {
  // The address lives in the flow, so it is still here after the code step, an error or a resend.
  const email = () => props.form.drafts().email;
  const busy = props.form.task.busy;
  const valid = () => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email().trim());
  const submit = () => { if (!busy() && valid()) props.form.sendSignInCode(email().trim()); };
  const passkeyAction = () => props.methods?.passkey ?? (props.form.canSignInWithPasskey ? props.form.signInWithPasskey : undefined);
  const githubAction = () => props.methods?.github;
  const hasOtherMethods = () => !!(passkeyAction() || githubAction());
  return (
    <View>
      <View class="flex-row items-center gap-2.5">
        <LogoTile size={28} />
        <Text class="text-sm font-semibold text-title">Bosun</Text>
      </View>
      <View style={below(16)}><DialogTitle>登录 Bosun</DialogTitle></View>
      <View style={{ marginTop: 21, gap: 7 }}>
        <Text class="text-xs font-semibold text-subtitle">邮箱</Text>
        <FieldFrame><Input testID="enrollment-email" accessibilityLabel="邮箱" autoFocus
          ref={(input) => input.focus()} value={email()} onChange={({ value }) => props.form.setDraft("email", value)} onSubmit={submit}
          placeholder="you@example.com" autoCorrect={false} autoCapitalize="none" disabled={busy()}
          focusStyle={fieldFocus()}
          class="h-[38px] rounded-[10px] border border-input bg-surface px-3 text-sm text-title" /></FieldFrame>
      </View>
      <View style={below(14)}>
        <Button testID="enrollment-submit-sign-in" label={busy() ? "正在发送…" : "发送验证码"}
          variant="primary" wide disabled={busy() || !valid()} onPress={submit} />
      </View>
      <If when={hasOtherMethods()}>
        <View class="flex-row items-center gap-3" style={below(12)}>
          <View class="h-px flex-1 bg-hairline" />
          <Text class="text-xs text-description">或</Text>
          <View class="h-px flex-1 bg-hairline" />
        </View>
        <View class="gap-2" style={below(10)}>
          <If when={passkeyAction()}>{(action) => (
            <Button testID="enrollment-passkey" label="使用通行密钥登录" variant="secondary" wide disabled={busy()} onPress={action()} />
          )}</If>
          <If when={githubAction()}>{(action) => (
            <Button testID="enrollment-github" label="使用 GitHub 登录" variant="secondary" wide disabled={busy()} onPress={action()} />
          )}</If>
        </View>
      </If>
      <If when={props.form.canRecoverDirectly}>
        <View class="items-center" style={below(10)}>
          <Button testID="enrollment-direct-recovery" label="无法登录？使用恢复码找回" variant="tertiary" compact
            disabled={busy()} onPress={props.form.openDirectRecovery} />
        </View>
      </If>
    </View>
  );
}

export function VerificationCode(props: { form: Onboarding; email: string; resendAt: number }) {
  // The digits live in the flow: a wrong or expired code keeps what was typed, and the flow clears them when a new code is sent.
  const code = () => props.form.drafts().otp;
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const secondsLeft = () => Math.max(0, Math.ceil((props.resendAt - now()) / 1_000));
  return (
    <View>
      <DialogTitle>输入验证码</DialogTitle>
      <Body top={17}>已发送到 {props.email}。</Body>
      <View style={below(15)}><OtpInput testID="enrollment-otp" accessibilityLabel="6 位验证码" length={6}
        ref={(input) => input.focus()} value={code()} disabled={props.form.task.busy()}
        class="flex-row" groupClass="h-14 flex-1 flex-row items-center justify-between"
        cellClass={`${windowSize().width < 420 ? "h-12 w-9" : "h-[54px] w-[46px] shrink-0"} items-center justify-center rounded-[10px] border border-input bg-surface font-mono text-[22px] font-semibold text-title focus:h-14 focus:w-12 focus:border-2 focus:border-focus`}
        onChange={({ value }) => props.form.setDraft("otp", value)}
        onComplete={({ value }) => { if (!props.form.task.busy()) props.form.signIn(value); }} /></View>
      <If when={props.form.task.busy()}><Body top={12}>正在登录…</Body></If>
      <View class="flex-row items-center gap-1" style={below(15)}>
        <Text class="text-xs text-description">没收到?</Text>
        <View role="button" testID="enrollment-resend" accessibilityLabel="重新发送"
          disabled={props.form.task.busy() || secondsLeft() > 0} onPress={props.form.resendSignInCode}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}>
          <Text class="text-xs text-title underline">重新发送</Text>
        </View>
        <Text class="text-xs text-description">{secondsLeft() ? `(${secondsLeft()} 秒后)·` : "·"}</Text>
        <View role="button" testID="enrollment-change-email" accessibilityLabel="换个邮箱"
          disabled={props.form.task.busy()} onPress={props.form.changeEmail}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}>
          <Text class="text-xs text-title underline">换个邮箱</Text>
        </View>
      </View>
    </View>
  );
}

const failureText = {
  copy: "无法复制到剪贴板，请改用保存为文件。",
  save: "无法保存文件，请换个位置或改用复制。",
  print: "无法打印，请改用复制或保存为文件。",
} as const;
/** The print operation answered `false`: it was cancelled, or macOS showed no print panel (no default
 * printer). The two cannot be told apart, so the line covers both and points at the file export. */
const printSkippedText = "没有打印。没有出现打印面板时，请改用保存为文件。";

export function SaveRecovery(props: { form: Onboarding; groups: readonly string[]; exporting: (busy: boolean) => void }) {
  return <RecoveryCodePanel groups={props.groups} exporting={props.exporting} saved={props.form.saved} confirm={props.form.confirmSaved} />;
}

/**
 * 保存你的恢复码: the code in two rows, 复制 / 保存为文件 / 打印, the "已保存" checkbox and 继续. Shared by sign-up and by 重新生成恢复码
 * in settings. The code is drawn only here; it is copied or exported on request and never logged.
 */
export function RecoveryCodePanel(props: {
  /** The eight groups; a rotated code has its `B1` and account parts before them, drawn as one wide row above and exported with them. */
  groups: readonly string[];
  /** Told while a copy, save or print is under way (the sign-up dialog must not close meanwhile). */
  exporting?: (busy: boolean) => void;
  saved: { (): boolean; set(value: boolean): void };
  confirm: () => void;
  /** The confirmation is in flight. */
  busy?: boolean;
  /** The dialog around it already shows the title. */
  hideTitle?: boolean;
  /** Something the dialog asks of the person before 继续 (typing the code again), drawn above the checkbox. */
  extra?: JSX.Element;
  /** A further reason 继续 stays off. */
  confirmDisabled?: boolean;
}) {
  // Only a failure gets a line of its own; success shows on the button (the board has no status line).
  const status = signal("");
  const copied = signal(false);
  const exporting = signal(false);
  let alive = true;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { alive = false; clearTimeout(copiedTimer); props.exporting?.(false); });
  const exportCode = async (action: "copy" | "save" | "print") => {
    if (exporting()) return;
    exporting.set(true);
    props.exporting?.(true);
    status.set("");
    const text = props.groups.join("-");
    try {
      let done = true;
      if (action === "copy") await Clipboard.writeText(text);
      else if (action === "save") done = await attachmentExport.save("Bosun-Recovery-Code.txt", new TextEncoder().encode(`${text}\n`));
      else {
        done = await attachmentExport.printRecoveryCode(text);
        if (alive && !done) status.set(printSkippedText);
      }
      if (alive && done && action === "copy") {
        copied.set(true);
        clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => copied.set(false), 2_000);
      }
    } catch (error) {
      // The real cause goes to the app log; the code itself never does.
      console.error(`recovery ${action} failed: ${describeError(error).split(text).join("[redacted]").split(text.replaceAll("-", "")).join("[redacted]")}`);
      if (alive) status.set(failureText[action]);
    }
    finally { if (alive) { exporting.set(false); props.exporting?.(false); } }
  };
  return (
    <View>
      <If when={!props.hideTitle}><DialogTitle>保存你的恢复码</DialogTitle></If>
      <Body top={props.hideTitle ? 0 : 17}>设备全部丢失时，只能用它找回对话。</Body>
      <View testID="recovery-code" class="gap-2 rounded-xl bg-fill-weak p-3.5" style={below(17)}>
        <If when={props.groups.length > 8}>
          <View class="min-h-[34px] items-center justify-center rounded-lg bg-surface px-2">
            <Text class="font-mono text-[13px] font-bold text-title">{props.groups.slice(0, props.groups.length - 8).join("-")}</Text>
          </View>
        </If>
        <Each of={[0, 1]} key="index">
          {(row) => <View class="flex-row gap-2">
            <Each of={props.groups.slice(-8).slice(row() * 4, row() * 4 + 4)} key="index">
              {(group) => <View class="h-[34px] flex-1 items-center justify-center rounded-lg bg-surface">
                <Text class="font-mono text-[15px] font-bold text-title">{group()}</Text>
              </View>}
            </Each>
          </View>}
        </Each>
      </View>
      <View class="flex-row items-center gap-2" style={below(17)}>
        <Button testID="recovery-copy" label={copied() ? "已复制" : "复制"} compact disabled={exporting()} onPress={() => void exportCode("copy")} />
        <Button testID="recovery-save-file" label="保存为文件" compact disabled={exporting()} onPress={() => void exportCode("save")} />
        <Button testID="recovery-print" label="打印" compact disabled={exporting()} onPress={() => void exportCode("print")} />
      </View>
      <If when={status()}><Text testID="recovery-export-status" class="text-xs text-warning-fg" style={below(8)}>{status()}</Text></If>
      <If when={props.extra}><View style={below(15)}>{props.extra}</View></If>
      <Checkbox testID="recovery-saved-checkbox" checked={props.saved()} disabled={exporting()}
        onChange={({ checked }) => props.saved.set(checked)} class="flex-row items-center gap-2" style={below(15)}
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}
        indicatorClass="h-[17px] w-[17px] items-center justify-center rounded-[3px] border border-input checked:border-primary checked:bg-primary"
        indicator={<If when={props.saved()}><Icon name="check" size={13} color={ink.onPrimary} /></If>}>
        <Text class="text-sm text-title">我已把恢复码保存在安全的地方</Text>
      </Checkbox>
      <View class="flex-row justify-end" style={below(18)}>
        <Button testID="enrollment-saved" label="继续" variant="primary" onPress={props.confirm}
          disabled={!props.saved() || exporting() || !!props.busy || !!props.confirmDisabled} />
      </View>
    </View>
  );
}

export function ConfirmRecovery(props: { form: Onboarding }) {
  // The groups live in the flow, so "返回查看" and coming back keeps them; the flow clears them with the code they belong to.
  const groups = () => props.form.challengeGroups();
  const third = () => props.form.drafts().third;
  const sixth = () => props.form.drafts().sixth;
  const fieldOf = (index: number) => index === 0 ? "third" as const : "sixth" as const;
  const groupNumberOf = (field: "third" | "sixth") => field === "third" ? groups()[0] : groups()[1];
  // While an input method composes, the field keeps what it committed as it is: cleaning it then would rewrite the
  // text under the composition and lose characters. It is cleaned when the composition ends, and again on submit.
  const composing = signal<"third" | "sixth" | null>(null);
  const clean = (field: "third" | "sixth") => {
    const value = props.form.drafts()[field];
    const next = recoveryGroupInput(value, groupNumberOf(field));
    if (next !== value) props.form.setDraft(field, next);
    return next;
  };
  // What is compared is what the field shows once cleaned: both are cleaned and written back first.
  const submit = () => {
    if (composing()) return;
    props.form.confirmGroups(clean("third"), clean("sixth"));
  };
  const edit = (field: "third" | "sixth", value: string) => {
    props.form.setDraft(field, composing() === field ? value : recoveryGroupInput(value, groupNumberOf(field)));
    if (props.form.task.error()) props.form.task.error.set(null);
  };
  const compose = (field: "third" | "sixth", active: boolean) => {
    if (active) { composing.set(field); return; }
    if (composing() === field) composing.set(null);
    clean(field);
  };
  return (
    <View>
      <DialogTitle>确认恢复码</DialogTitle>
      <If when={props.form.replacesLocalData()}>
        <Text testID="enrollment-replace-data" class="text-sm text-subtitle" style={below(12)}>
          确认后会清除旧账号在这台设备上的历史、草稿和通知。
        </Text>
      </If>
      <View class="flex-row gap-3" style={below(21)}>
        <Each of={[0, 1]} key="index">{(slot) => (
          <View class="flex-1" style={{ gap: 7 }}>
            <Text class="text-xs font-semibold text-subtitle">第 {groups()[slot()]} 组</Text>
            <FieldFrame><Input testID={`recovery-group-${groups()[slot()]}`} accessibilityLabel={`第 ${groups()[slot()]} 组`}
              value={slot() === 0 ? third() : sixth()} autoFocus={slot() === 0}
              onChange={({ value }) => edit(fieldOf(slot()), value)}
              onCompositionChange={({ composing: active }) => compose(fieldOf(slot()), active)}
              onSubmit={submit} keyboardType="url" autoCorrect={false} autoCapitalize="none" autoComplete="off"
              disabled={props.form.task.busy()}
              focusStyle={fieldFocus()}
              class="h-[38px] rounded-[10px] border border-input bg-surface px-3 font-mono text-sm text-title" /></FieldFrame>
          </View>
        )}</Each>
      </View>
      <View class="flex-row justify-end gap-2" style={below(14)}>
        <Button testID="recovery-review" label="返回查看" variant="tertiary" onPress={props.form.reviewRecovery} disabled={props.form.task.busy()} />
        <Button testID="enrollment-confirm-secret" label="确认" variant="primary" onPress={submit} disabled={props.form.task.busy() || composing() !== null} />
      </View>
    </View>
  );
}

export function RecoveryForm(props: { form: Onboarding }) {
  // Kept by the flow until the account opens, so a wrong code can be corrected instead of typed again.
  const usePassphrase = signal(props.form.hasPassphraseVault());
  const passphrase = signal("");
  const value = () => props.form.drafts().recovery;
  const submit = () => {
    if (props.form.task.busy()) return;
    if (usePassphrase() && props.form.hasPassphraseVault()) {
      if (!passphrase().trim()) return;
      props.form.recoverWithPassphrase(passphrase().trim());
      return;
    }
    if (!value().trim()) return;
    props.form.recover(value().trim());
  };
  return <>
    <If when={usePassphrase() && props.form.hasPassphraseVault()} else={
      <SecretField id="recovery-input" label="恢复码" autoFocus value={value()} set={(next) => props.form.setDraft("recovery", next)} submit={submit} disabled={props.form.task.busy()} />
    }>
      <SecretField id="recovery-passphrase-input" label="恢复口令" autoFocus value={passphrase()} set={passphrase.set} submit={submit} disabled={props.form.task.busy()} />
    </If>
    <EmailReset form={props.form} />
    <If when={props.form.hasPassphraseVault()}>
      <View class="items-start">
        <Button testID="recovery-mode-toggle" variant="tertiary" compact
          label={usePassphrase() ? "改用 32 位恢复码" : "改用恢复口令"}
          disabled={props.form.task.busy()}
          onPress={() => { props.form.task.error.set(null); usePassphrase.set(!usePassphrase()); }} />
      </View>
    </If>
    <Actions>
      <Button testID="enrollment-back" label="返回" onPress={props.form.back} disabled={props.form.task.busy()} />
      <Button testID="enrollment-confirm-secret" label={usePassphrase() && props.form.hasPassphraseVault() ? "解锁账号" : "恢复账号"} onPress={submit} variant="primary"
        disabled={props.form.task.busy() || (usePassphrase() && props.form.hasPassphraseVault() ? !passphrase().trim() : !value().trim())} />
    </Actions>
  </>;
}
