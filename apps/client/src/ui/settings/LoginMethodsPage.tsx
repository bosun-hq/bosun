import { cleanup, effect, Scroll, signal, Text, token, View, type JSX, type Signal } from "nsh";
import { Input, OtpInput, Popover } from "nsh/base";
import {
  back, classifyLoginMethodsError, confirmBlocked, confirmed, confirmFailed, confirming, editAddress, editCode, emailChangeDirty, emailChangeStart,
  isDefinite, isEmailAddress, loginMethodsErrorText, methodMeta, passkeyName, regenerationClosable, regenerationDirty, regenerationHoldsWindow,
  removableMethods, removalDecision, resendSeconds, resent, sendBlocked, sendFailed, sending, sent, wipeGroups,
  type EmailChange, type LoginMethod, type LoginMethodsPort, type RecoveryRegeneration, type RegeneratePhase, type StagedRecovery,
} from "../../enrollment/login-methods";
import { SecretField } from "../enrollment/parts";
import { Button, Icon, Spinner } from "../kit";
import { measured } from "../measure";
import { PillButton, TOUCH } from "../mobile/kit";
import { ActionRow, DangerPill, SheetFrame } from "../mobile/settings/parts";
import { touch } from "../mobile/touch";
import { decisionGuard } from "../decisionGuard";
import { holdModal } from "../modalGuard";
import { RecoveryCodePanel } from "../enrollment/OnboardingForms";
import { Bullets, DangerButton, Glyph, MenuItem, Modal, type GlyphName } from "./AccountPage";
import { maskEmail } from "./account-model";
import { Section } from "./parts";

// 设置 / 账号与设备 / 登录方式 (Desktop-Settings-Login-Methods.png). The page lists what the account service says and changes the list
// only after the service confirmed a change: there is no optimistic edit. A recovery code is drawn inside its dialog only.

/**
 * How the page presents what asks the person something: `dialog` (the desktop's centred dialogs, 32pt buttons) or `sheet` (the iPhone's
 * bottom sheets, 44pt pills). Only the presentation differs: the page, its states and its rules are the same.
 */
export type LoginMethodsPresentation = "dialog" | "sheet";
// One page is up at a time and the host fixes the presentation for its platform, so it is read from here (set when the page is built):
// the dialogs, sheets and buttons below are built and rebuilt in reactive scopes where a context could not be found.
let presentation: LoginMethodsPresentation = "dialog";
const onSheet = () => presentation === "sheet";
const fieldClass = () => `${onSheet() ? "h-11 text-sm" : "h-9 text-sm"} rounded-[10px] border border-input bg-surface px-3 text-title`;

/** A button: the desktop's pill, or the phone's 44pt pill (which has no quiet variant: it is the plain one). */
function Btn(props: { label: string; onPress?: () => void; variant?: "primary" | "secondary" | "tertiary"; compact?: boolean; leading?: JSX.Element; testID?: string; disabled?: boolean }) {
  return <If when={onSheet()} else={<Button label={props.label} onPress={props.onPress} variant={props.variant} compact={props.compact} leading={props.leading}
    testID={props.testID} disabled={props.disabled} />}>
    <PillButton label={props.label} onPress={props.onPress} variant={props.variant === "primary" ? "primary" : "secondary"} testID={props.testID} disabled={props.disabled} />
  </If>;
}

function Danger(props: { id: string; label: string; text?: string; busy?: boolean; onPress: () => void }) {
  return <If when={onSheet()} else={<DangerButton id={props.id} label={props.label} text={props.text} busy={props.busy} onPress={props.onPress} />}>
    <DangerPill testID={props.id} label={props.text ?? props.label} busy={props.busy} onPress={props.onPress} />
  </If>;
}

/** Each step changes its fields and controls together. Only its fields scroll. */
function Fields(props: { children: JSX.Element }) {
  return <Scroll class="min-h-0 shrink" contentClass={onSheet() ? "gap-3 pb-1" : "gap-3.5"}>{props.children}</Scroll>;
}

function Actions(props: { desktop: JSX.Element; mobile: JSX.Element }) {
  return <If when={onSheet()} else={<View class="mt-1.5 shrink-0 flex-row flex-wrap items-center justify-end gap-2">{props.desktop}</View>}>
    <View class="mt-2 shrink-0 gap-2">{props.mobile}</View>
  </If>;
}

/** 6-digit verification code cells: caps at 304pt (6 x 44pt + gaps) on wider screens and shrinks evenly on 320pt phones without clipping. */
function CodeBoxes(props: {
  id: string; value: string; disabled: boolean; onChange: (value: string) => void;
  ref?: (input: { focus(): void }) => void; measure?: string;
}) {
  return (
    <View ref={props.measure ? measured(props.measure) : undefined} class="w-full max-w-[304px]">
      <OtpInput testID={props.id} accessibilityLabel="6 位验证码" length={6} ref={props.ref} value={props.value} disabled={props.disabled}
        class="w-full flex-row" groupClass="w-full flex-row gap-2"
        cellClass={`h-[52px] min-w-0 flex-1 items-center justify-center rounded-[10px] border border-input bg-surface font-mono text-title focus:border-2 focus:border-focus ${onSheet() ? "text-[22px] font-semibold" : "text-xl font-medium"}`}
        onChange={({ value }) => props.onChange(value)} />
    </View>
  );
}

/** The desktop's dialog or the phone's sheet: the same title, body and way of closing. A request in flight is not dismissed by a swipe. */
function Dlg(props: {
  id: string; title: string; close: () => void; children: JSX.Element | ((request: () => void) => JSX.Element);
  height?: number; dismissable?: boolean; dirty?: () => boolean; discardTitle?: string;
}) {
  return <If when={onSheet()} else={<Modal stepLayout id={props.id} title={props.title} close={props.close} height={props.height} dismissable={props.dismissable}
    dirty={props.dirty} discardTitle={props.discardTitle}>{props.children}</Modal>}>
    <SheetFrame stepLayout open title={props.title} onClose={props.close} testID={props.id} discardTitle={props.discardTitle}
      busy={() => props.dismissable === false} dirty={() => props.dirty?.() ?? false}>{props.children}</SheetFrame>
  </If>;
}

const lead = "在新设备上登录 Bosun 时使用。登录后，新设备还需要在已有设备上批准才能读取对话。";

function MethodRow(props: { id: string; glyph: GlyphName; name: string; pill?: string; meta?: string; first?: boolean; stackActionOnMobile?: boolean; children?: JSX.Element }) {
  const stack = () => onSheet() && !!props.stackActionOnMobile && !!props.children;
  return <View testID={props.id} class="min-h-[56px] gap-2.5 px-1 py-2.5" classList={{ "border-t border-hairline": !props.first, "flex-row items-center gap-3": !stack() }}>
    <View class="min-w-0 flex-row items-center gap-3" classList={{ "flex-1": !stack() }}>
      <Glyph name={props.glyph} />
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center gap-2">
          <Text class={"min-w-0 shrink truncate text-title " + (onSheet() ? "text-sm font-medium leading-[22px]" : "text-sm font-medium leading-5")}>{props.name}</Text>
          <If when={props.pill}><View ref={measured(`row:${props.id}:pill`)} class="h-5 shrink-0 justify-center rounded-full bg-fill-weak px-2"><Text class="text-xs font-medium text-subtitle">{props.pill}</Text></View></If>
        </View>
        <If when={props.meta}><Text class={"text-description " + (onSheet() ? "text-[12.5px] leading-[18px]" : "text-xs leading-4")}>{props.meta}</Text></If>
      </View>
      <If when={!stack() && props.children}><View class="shrink-0">{props.children}</View></If>
    </View>
    <If when={stack()}><View class="pl-8 self-start">{props.children}</View></If>
  </View>;
}

function Header() {
  return <View class="gap-1">
    <If when={!onSheet()}><Text class="text-xl font-medium leading-7 text-title">登录方式</Text></If>
    <Text class={"text-description " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{lead}</Text>
  </View>;
}

type Dialog =
  | { kind: "email" }
  | { kind: "verify" }
  | { kind: "delete"; id: string; name: string }
  | { kind: "blocked"; what: "passkey" | "github"; name: string }
  | { kind: "recovery" }
  | { kind: "resume"; mode: "pending" | "active" }
  | { kind: "abandon" }
  | { kind: "add" };

function FieldLabel(props: { children: JSX.Element }) {
  return <Text class={"text-subtitle " + (onSheet() ? "text-xs font-semibold" : "text-xs font-medium leading-4")}>{props.children}</Text>;
}

function ErrorLine(props: { id: string; text: string }) {
  return <Text testID={props.id} class="text-sm leading-5 text-danger">{props.text}</Text>;
}

type EmailAddressStepState = Extract<EmailChange, { step: "address" }>;
type EmailCodeStepState = Extract<EmailChange, { step: "code" }>;

function ResendCodeRow(props: {
  resendId: string;
  waitId: string;
  code: () => EmailCodeStepState;
  now: () => number;
  onResend: () => void;
}) {
  return (
    <If when={resendSeconds(props.code(), props.now()) > 0}
      else={<View class="flex-row items-center gap-1">
        <Text class={"text-description " + (onSheet() ? "text-xs leading-[18px]" : "text-xs leading-4")}>没收到？</Text>
        <View ref={onSheet() ? touch(props.resendId) : undefined} role="button" testID={props.resendId} accessibilityLabel="重新发送" disabled={props.code().busy} onPress={props.onResend}
          class="justify-center" style={onSheet() ? { minHeight: TOUCH, minWidth: TOUCH } : undefined}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}>
          <Text class={"text-title underline " + (onSheet() ? "text-xs" : "text-xs font-medium")}>重新发送</Text>
        </View>
      </View>}>
      <Text testID={props.waitId} class={"text-description " + (onSheet() ? "text-xs leading-[18px]" : "text-xs leading-4")}>{`没收到？${resendSeconds(props.code(), props.now())} 秒后可以重新发送。`}</Text>
    </If>
  );
}

function ChangeEmailAddressStep(props: {
  address: () => EmailAddressStepState;
  valid: () => boolean;
  onEdit: (value: string) => void;
  onSend: () => void;
  onCancel: () => void;
}) {
  return <>
    <Fields>
      <Text class="text-sm leading-[22px] text-subtitle">验证码会发到新邮箱。验证通过前，旧邮箱仍然可以登录。</Text>
      <View style={{ gap: 6 }}>
        <FieldLabel>新邮箱</FieldLabel>
        <Input testID="login-email-input" accessibilityLabel="新邮箱" autoFocus value={props.address().address} disabled={props.address().busy}
          onChange={({ value }) => props.onEdit(value)} onSubmit={props.onSend}
          placeholder="you@example.com" autoCorrect={false} autoCapitalize="none"
          focusStyle={{ borderColor: token("focus"), borderWidth: 2 }}
          class={fieldClass()} />
      </View>
      <If when={props.address().error}>{text => <ErrorLine id="login-email-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-email-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.address().busy} />
        <Btn testID="login-email-send" label={props.address().busy ? "正在发送…" : "发送验证码"} variant="primary" disabled={props.address().busy || !props.valid()} onPress={props.onSend} />
      </>}
      mobile={<>
        <Btn testID="login-email-send" label={props.address().busy ? "正在发送…" : "发送验证码"} variant="primary" disabled={props.address().busy || !props.valid()} onPress={props.onSend} />
        <Btn testID="login-email-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.address().busy} />
      </>} />
  </>;
}

function ChangeEmailCodeStep(props: {
  code: () => EmailCodeStepState;
  now: () => number;
  onOtpRef: (input: { focus(): void }) => void;
  onEdit: (value: string) => void;
  onResend: () => void;
  onBack: () => void;
  onConfirm: () => void;
}) {
  return <>
    <Fields>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{`已发送到 ${props.code().address}。`}</Text>
      <CodeBoxes id="login-email-otp" measure="row:login-email-otp" ref={props.onOtpRef} value={props.code().code} disabled={props.code().busy}
        onChange={props.onEdit} />
      <ResendCodeRow resendId="login-email-resend" waitId="login-email-wait" code={props.code} now={props.now} onResend={props.onResend} />
      <If when={props.code().error}>{text => <ErrorLine id="login-email-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-email-back" label="上一步" variant="tertiary" disabled={props.code().busy} onPress={props.onBack} />
        <Btn testID="login-email-confirm" label={props.code().busy ? "正在确认…" : "确认更改"} variant="primary" disabled={confirmBlocked(props.code())} onPress={props.onConfirm} />
      </>}
      mobile={<>
        <Btn testID="login-email-confirm" label={props.code().busy ? "正在确认…" : "确认更改"} variant="primary" disabled={confirmBlocked(props.code())} onPress={props.onConfirm} />
        <Btn testID="login-email-back" label="上一步" variant="tertiary" disabled={props.code().busy} onPress={props.onBack} />
      </>} />
  </>;
}

function VerifyAddressStep(props: {
  known?: string;
  hasPasskey: boolean;
  address: () => EmailAddressStepState;
  passkeyBusy: () => boolean;
  reading: () => boolean;
  onEdit: (value: string) => void;
  onSend: () => void;
  onPasskey: () => void;
  onCancel: () => void;
}) {
  return <>
    <Fields>
      <Text class="text-sm leading-[22px] text-subtitle">{props.known ? `验证码会发到 ${maskEmail(props.known)}。` : "验证码会发到你当前的登录邮箱。"}</Text>
      <If when={!props.known}>
        <View style={{ gap: 6 }}>
          <FieldLabel>登录邮箱</FieldLabel>
          <Input testID="login-verify-email" accessibilityLabel="登录邮箱" autoFocus value={props.address().address} disabled={props.address().busy}
            onChange={({ value }) => props.onEdit(value)} onSubmit={props.onSend}
            placeholder="you@example.com" autoCorrect={false} autoCapitalize="none"
            focusStyle={{ borderColor: token("focus"), borderWidth: 2 }}
            class={fieldClass()} />
        </View>
      </If>
      <If when={props.address().error}>{text => <ErrorLine id="login-verify-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <If when={props.hasPasskey}>
          <Btn testID="login-verify-passkey" label={props.passkeyBusy() ? "等待系统窗口…" : "使用通行密钥"} variant="tertiary" disabled={props.reading()} onPress={props.onPasskey} />
        </If>
        <Btn testID="login-verify-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.reading()} />
        <Btn testID="login-verify-send" label={props.address().busy ? "正在发送…" : "发送验证码"} variant="primary" disabled={props.reading() || !isEmailAddress(props.address().address)} onPress={props.onSend} />
      </>}
      mobile={<>
        <Btn testID="login-verify-send" label={props.address().busy ? "正在发送…" : "发送验证码"} variant="primary" disabled={props.reading() || !isEmailAddress(props.address().address)} onPress={props.onSend} />
        <If when={props.hasPasskey}>
          <Btn testID="login-verify-passkey" label={props.passkeyBusy() ? "等待系统窗口…" : "使用通行密钥"} variant="tertiary" disabled={props.reading()} onPress={props.onPasskey} />
        </If>
        <Btn testID="login-verify-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.reading()} />
      </>} />
  </>;
}

function VerifyCodeStep(props: {
  code: () => EmailCodeStepState;
  now: () => number;
  onOtpRef: (input: { focus(): void }) => void;
  onEdit: (value: string) => void;
  onResend: () => void;
  onBack: () => void;
  onConfirm: () => void;
}) {
  return <>
    <Fields>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{`已发送到 ${maskEmail(props.code().address)}。`}</Text>
      <CodeBoxes id="login-verify-otp" ref={props.onOtpRef} value={props.code().code} disabled={props.code().busy}
        onChange={props.onEdit} />
      <ResendCodeRow resendId="login-verify-resend" waitId="login-verify-wait" code={props.code} now={props.now} onResend={props.onResend} />
      <If when={props.code().error}>{text => <ErrorLine id="login-verify-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-verify-back" label="上一步" variant="tertiary" disabled={props.code().busy} onPress={props.onBack} />
        <Btn testID="login-verify-confirm" label={props.code().busy ? "正在验证…" : "验证"} variant="primary" disabled={confirmBlocked(props.code())} onPress={props.onConfirm} />
      </>}
      mobile={<>
        <Btn testID="login-verify-confirm" label={props.code().busy ? "正在验证…" : "验证"} variant="primary" disabled={confirmBlocked(props.code())} onPress={props.onConfirm} />
        <Btn testID="login-verify-back" label="上一步" variant="tertiary" disabled={props.code().busy} onPress={props.onBack} />
      </>} />
  </>;
}

function ChangeEmailDialog(props: {
  port: LoginMethodsPort; current?: string; close: () => void;
  /** Reads the list again; resolves to whether it could. */
  refresh: () => Promise<boolean>; hasEmail: (address: string) => boolean;
  /** The service wants a fresh verification: leaves this dialog for the verify one. Absent: the port needs none. */
  onReauth?: () => void;
}) {
  const state = signal<EmailChange>(emailChangeStart());
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  const controller = new AbortController();
  let alive = true;
  cleanup(() => { alive = false; clearInterval(timer); controller.abort(); });
  let otp: { focus(): void } | undefined;
  const set = (next: EmailChange) => { if (alive) state.set(next); };
  // Keyed by the step, not by the state object: a new object on each keystroke must not remount the field being typed in.
  const address = () => state() as EmailAddressStepState;
  const code = () => state() as EmailCodeStepState;
  const busy = () => { const s = state(); return s.step !== "done" && s.busy; };

  const send = async () => {
    const s = state();
    const blocked = sendBlocked(s, props.current);
    if (blocked === "same") { set(sendFailed(s, loginMethodsErrorText("same_email", "send"))); return; }
    if (blocked || s.step !== "address") return;
    set(sending(s));
    try {
      const reply = await props.port.startChangeEmail(s.address.trim(), controller.signal);
      set(sent(state(), Date.now(), reply?.resendAfterMs));
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && props.onReauth) { props.onReauth(); return; }
      set(sendFailed(state(), loginMethodsErrorText(kind, "send")));
    }
  };
  const confirm = async () => {
    const s = state();
    if (confirmBlocked(s) || s.step !== "code") return;
    const target = s.address;
    set(confirming(s));
    try {
      await props.port.confirmChangeEmail(target, s.code, controller.signal);
      set(confirmed(state()));
      await props.refresh();
      if (alive) props.close();
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && props.onReauth) { props.onReauth(); return; }
      // A lost reply may still have been applied: the service's own list decides.
      if (!isDefinite(kind) && await props.refresh() && props.hasEmail(target)) { if (alive) props.close(); return; }
      set(confirmFailed(state(), loginMethodsErrorText(kind, "confirm")));
      // The field was disabled while the request ran: put the cursor back so the next code can be typed at once.
      otp?.focus();
    }
  };
  const resend = async () => {
    const s = state();
    if (s.step !== "code" || s.busy || resendSeconds(s, Date.now()) > 0) return;
    set({ ...s, busy: true, error: undefined });
    try {
      const reply = await props.port.startChangeEmail(s.address, controller.signal);
      set(resent(state(), Date.now(), reply?.resendAfterMs));
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && props.onReauth) { props.onReauth(); return; }
      set(confirmFailed(state(), loginMethodsErrorText(kind, "send")));
    }
  };
  const valid = () => state().step === "address" && isEmailAddress(address().address);
  return <Dlg id="login-email-dialog" title={state().step === "code" ? "输入验证码" : "更改登录邮箱"} close={props.close}
    height={state().step === "code" ? 252 : 226} dismissable={!busy()} dirty={() => emailChangeDirty(state())} discardTitle="放弃更改邮箱?">{(request) => <>
    <If when={state().step === "address"}>{() => <ChangeEmailAddressStep address={address} valid={valid}
      onEdit={(value) => set(editAddress(state(), value))} onSend={() => void send()} onCancel={request} />}</If>
    <If when={state().step === "code"}>{() => <ChangeEmailCodeStep code={code} now={now}
      onOtpRef={input => { otp = input; input.focus(); }} onEdit={(value) => set(editCode(state(), value))}
      onResend={() => void resend()} onBack={() => set(back(state()))} onConfirm={() => void confirm()} />}</If>
  </>}</Dlg>;
}

/**
 * 验证身份: the account service shows and changes nothing until the person proves who they are. A one-time code goes to the CURRENT sign-in
 * address (typed here only when this client does not know it), or a passkey assertion where the platform can make one. The board has no
 * such step, so this is the smallest dialog in the existing dialog style; it is reached on opening the page and whenever the service asks
 * again (a stale session).
 */
function VerifyDialog(props: { reauth: NonNullable<LoginMethodsPort["reauth"]>; close: () => void; done: () => void }) {
  const known = props.reauth.email;
  const start = (): EmailChange => ({ step: "address", address: known ?? "", busy: false });
  const state = signal<EmailChange>(start());
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  const controller = new AbortController();
  const passkeyBusy = signal(false);
  let alive = true;
  cleanup(() => { alive = false; clearInterval(timer); controller.abort(); });
  let otp: { focus(): void } | undefined;
  const set = (next: EmailChange) => { if (alive) state.set(next); };
  const address = () => state() as EmailAddressStepState;
  const code = () => state() as EmailCodeStepState;
  const busy = () => { const s = state(); return s.step !== "done" && s.busy; };
  const reading = () => busy() || passkeyBusy();
  const send = async () => {
    const s = state();
    if (sendBlocked(s, undefined) || s.step !== "address") return;
    set(sending(s));
    try {
      const reply = await props.reauth.sendCode(s.address.trim(), controller.signal);
      set(sent(state(), Date.now(), reply?.resendAfterMs));
    } catch (failure) {
      set(sendFailed(state(), loginMethodsErrorText(classifyLoginMethodsError(failure), "send")));
    }
  };
  const confirm = async () => {
    const s = state();
    if (confirmBlocked(s) || s.step !== "code") return;
    set(confirming(s));
    try {
      await props.reauth.verifyCode(s.address, s.code, controller.signal);
      if (alive) props.done();
    } catch (failure) {
      set(confirmFailed(state(), loginMethodsErrorText(classifyLoginMethodsError(failure), "verify")));
      otp?.focus();
    }
  };
  const resend = async () => {
    const s = state();
    if (s.step !== "code" || s.busy || resendSeconds(s, Date.now()) > 0) return;
    set({ ...s, busy: true, error: undefined });
    try {
      const reply = await props.reauth.sendCode(s.address, controller.signal);
      set(resent(state(), Date.now(), reply?.resendAfterMs));
    } catch (failure) {
      set(confirmFailed(state(), loginMethodsErrorText(classifyLoginMethodsError(failure), "send")));
    }
  };
  const passkey = async () => {
    const verify = props.reauth.verifyPasskey;
    if (!verify || reading()) return;
    passkeyBusy.set(true);
    try {
      await verify(controller.signal);
      if (alive) props.done();
    } catch (failure) {
      if (!alive) return;
      passkeyBusy.set(false);
      const kind = classifyLoginMethodsError(failure);
      if (kind !== "cancelled") set({ ...state(), error: loginMethodsErrorText(kind, "verify") } as EmailChange);
    }
  };
  return <Dlg id="login-verify-dialog" title={state().step === "code" ? "输入验证码" : "验证身份"} close={props.close}
    height={state().step === "code" ? 252 : known ? 210 : 270} dismissable={!reading()}>{(request) => <>
    <If when={state().step === "address"}>{() => <VerifyAddressStep known={known} hasPasskey={!!props.reauth.verifyPasskey}
      address={address} passkeyBusy={passkeyBusy} reading={reading}
      onEdit={(value) => set(editAddress(state(), value))} onSend={() => void send()} onPasskey={() => void passkey()} onCancel={request} />}</If>
    <If when={state().step === "code"}>{() => <VerifyCodeStep code={code} now={now}
      onOtpRef={input => { otp = input; input.focus(); }} onEdit={(value) => set(editCode(state(), value))}
      onResend={() => void resend()} onBack={() => set(back(state()))} onConfirm={() => void confirm()} />}</If>
  </>}</Dlg>;
}

function DeletePasskeyDialog(props: {
  port: LoginMethodsPort; id: string; name: string; last: boolean; close: () => void;
  refresh: () => Promise<boolean>; has: (id: string) => boolean; blocked: () => void; onReauth?: () => void;
}) {
  // UIKit cannot present a second sheet as the menu dismisses. Keep one sheet and change its contents.
  const phone = onSheet();
  const menu = signal(phone);
  const blocked = signal(false);
  const removal = phone ? decisionGuard({ key: () => `passkey:${props.id}:${menu() ? "menu" : "confirm"}`, delayMs: () => 700 }) : null;
  const busy = signal(false);
  const error = signal<string | null>(null);
  const controller = new AbortController();
  cleanup(() => controller.abort());
  const confirm = async () => {
    if (busy() || menu() || blocked() || removal?.locked()) return;
    busy.set(true);
    error.set(null);
    try {
      await props.port.removePasskey(props.id, controller.signal);
      await props.refresh();
      props.close();
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && props.onReauth) { props.onReauth(); return; }
      if (kind === "last_method") {
        await props.refresh();
        if (phone) { busy.set(false); blocked.set(true); }
        else props.blocked();
        return;
      }
      // Already gone on the service (another device removed it), or a lost reply that was applied: the list decides.
      if ((kind === "gone" || !isDefinite(kind)) && await props.refresh() && !props.has(props.id)) { props.close(); return; }
      error.set(loginMethodsErrorText(kind, "remove"));
      busy.set(false);
    }
  };
  const title = () => menu() ? props.name : blocked() ? "无法删除" : `删除通行密钥「${props.name}」?`;
  const id = () => menu() ? `login-passkey-actions:${props.id}` : blocked() ? "login-blocked-dialog" : "login-delete-dialog";
  return <Dlg id={id()} title={title()} close={props.close} height={238} dismissable={!busy()}>{request => <>
    <If when={menu()}>
      <View style={{ opacity: props.last ? 0.45 : 1 }}>
        <ActionRow label="删除" danger testID={`login-passkey-delete:${props.id}`} onPress={() => { blocked.set(props.last); menu.set(false); }} />
      </View>
    </If>
    <If when={!menu() && blocked()}>
      <BlockedBody what="passkey" name={props.name} canAddPasskey={props.port.canAddPasskey} close={request} />
    </If>
    <If when={!menu() && !blocked()}>
      <Fields>
        <Bullets lines={["之后不能再用它登录 Bosun", "密码管理器里的那条记录需要你自己删除", "已经登录的设备不受影响"]} />
        <If when={error()}>{text => <ErrorLine id="login-delete-error" text={text()} />}</If>
      </Fields>
      <Actions
        desktop={<>
          <Btn testID="login-delete-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} />
          <Danger id="login-delete-confirm" label="删除" text={busy() ? "正在删除…" : "删除"} busy={busy()} onPress={() => void confirm()} />
        </>}
        mobile={<>
          <DangerPill testID="login-delete-confirm" label={busy() ? "正在删除…" : "删除"} busy={busy() || removal?.locked()}
            onPress={() => void confirm()} press={removal?.press("confirm", () => void confirm())} />
          <Btn testID="login-delete-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} />
        </>} />
    </If>
  </>}</Dlg>;
}

function BlockedBody(props: { what: "passkey" | "github"; name: string; canAddPasskey: boolean; close: () => void }) {
  const body = () => props.what === "github"
    ? `「${props.name}」是你唯一的登录方式。请先添加一个通行密钥，再取消关联它。`
    : props.canAddPasskey
      ? `「${props.name}」是你唯一的登录方式。请先添加另一个通行密钥，或者关联 GitHub，再删除它。`
      : `「${props.name}」是你唯一的登录方式。请先在另一台设备上添加通行密钥，或者关联 GitHub，再删除它。`;
  return <>
    <Fields>
      <Text testID="login-blocked-body" class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{body()}</Text>
    </Fields>
    <Actions
      desktop={<Btn testID="login-blocked-ok" label="知道了" variant="primary" onPress={props.close} />}
      mobile={<Btn testID="login-blocked-ok" label="知道了" variant="primary" onPress={props.close} />} />
  </>;
}

function BlockedDialog(props: { what: "passkey" | "github"; name: string; canAddPasskey: boolean; close: () => void }) {
  return <Dlg id="login-blocked-dialog" title={props.what === "github" ? "无法取消关联" : "无法删除"} close={props.close} height={176}>
    {request => <BlockedBody what={props.what} name={props.name} canAddPasskey={props.canAddPasskey} close={request} />}
  </Dlg>;
}

function RegenerateShowStep(props: {
  issued: () => RecoveryRegeneration | null;
  saved: Signal<boolean>;
  reentered: Signal<string>;
  phase: () => RegeneratePhase;
  error: () => string | null;
  saveFailed: () => boolean;
  onFinish: () => void;
  onLeave: () => void;
}) {
  return <>
    <RecoveryCodePanel scrollFields hideTitle groups={props.issued()?.groups ?? []} saved={props.saved} confirm={props.onFinish} busy={props.phase() === "saving"}
      confirmDisabled={!!props.issued()?.requiresReentry && !props.reentered().trim()}
      extra={<If when={props.issued()?.requiresReentry}>
        <SecretField tall={onSheet()} id="login-recovery-reenter" label="再输入一遍新恢复码" value={props.reentered()} set={props.reentered.set}
          submit={props.onFinish} disabled={props.phase() === "saving"} />
      </If>} />
    <If when={props.error()}>{text => <ErrorLine id="login-recovery-error" text={text()} />}</If>
    <If when={props.saveFailed() && props.phase() === "show"}>
      <View class="flex-row justify-end">
        <Btn testID="login-recovery-leave" label="离开" variant="tertiary" onPress={props.onLeave} />
      </View>
    </If>
  </>;
}

function RegenerateVerifyStep(props: {
  address: () => string;
  otp: Signal<string>;
  phase: () => RegeneratePhase;
  error: () => string | null;
  onBack: () => void;
  onGenerate: () => void;
}) {
  return <>
    <Fields>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{`已发送到 ${maskEmail(props.address())}。`}</Text>
      <CodeBoxes id="login-recovery-otp" ref={input => { input.focus(); }} value={props.otp()} disabled={props.phase() !== "verify"}
        onChange={(value) => props.otp.set(value.replace(/\D/g, "").slice(0, 6))} />
      <If when={props.error()}>{text => <ErrorLine id="login-recovery-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-recovery-back" label="上一步" variant="tertiary" disabled={props.phase() !== "verify"} onPress={props.onBack} />
        <Btn testID="login-recovery-generate" label={props.phase() === "generating" ? "正在生成…" : "生成新恢复码"} variant="primary"
          disabled={props.phase() !== "verify" || props.otp().length !== 6} onPress={props.onGenerate} />
      </>}
      mobile={<>
        <Btn testID="login-recovery-generate" label={props.phase() === "generating" ? "正在生成…" : "生成新恢复码"} variant="primary"
          disabled={props.phase() !== "verify" || props.otp().length !== 6} onPress={props.onGenerate} />
        <Btn testID="login-recovery-back" label="上一步" variant="tertiary" disabled={props.phase() !== "verify"} onPress={props.onBack} />
      </>} />
  </>;
}

function RegenerateConfirmStep(props: {
  stepUp: LoginMethodsPort["recoveryStepUp"];
  current: Signal<string>;
  email: Signal<string>;
  sendBusy: () => boolean;
  phase: () => RegeneratePhase;
  error: () => string | null;
  canSend: () => boolean;
  onCancel: () => void;
  onSend: () => void;
  onGenerate: () => void;
}) {
  const stepUp = props.stepUp;
  return <>
    <Fields>
      <View class="flex-row gap-2.5 rounded-xl border border-warning-border bg-warning-bg px-3.5 py-2.5">
        <Text class={"min-w-0 flex-1 text-warning-fg " + (onSheet() ? "text-[13px] leading-5" : "text-xs leading-5")}>旧的恢复码会立即失效。请准备好保存新码的地方。</Text>
      </View>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>生成后只显示一次，需要确认已保存才能关闭。</Text>
      <If when={stepUp}>
        <SecretField tall={onSheet()} id="login-recovery-current" label="当前恢复码" autoFocus value={props.current()} set={props.current.set}
          submit={props.onSend} disabled={props.sendBusy()} />
        <If when={!stepUp?.email}>
          <View style={{ gap: 6 }}>
            <FieldLabel>登录邮箱</FieldLabel>
            <Input testID="login-recovery-email" accessibilityLabel="登录邮箱" value={props.email()} disabled={props.sendBusy()}
              onChange={({ value }) => props.email.set(value)} onSubmit={props.onSend}
              placeholder="you@example.com" autoCorrect={false} autoCapitalize="none"
              focusStyle={{ borderColor: token("focus"), borderWidth: 2 }}
              class={fieldClass()} />
          </View>
        </If>
      </If>
      <If when={props.error()}>{text => <ErrorLine id="login-recovery-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-recovery-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.phase() !== "confirm" || props.sendBusy()} />
        <If when={stepUp} else={<Btn testID="login-recovery-generate" label={props.phase() === "generating" ? "正在生成…" : "生成新恢复码"} variant="primary"
          disabled={props.phase() !== "confirm"} onPress={props.onGenerate} />}>
          <Btn testID="login-recovery-send" label={props.sendBusy() ? "正在发送…" : "发送验证码"} variant="primary"
            disabled={props.phase() !== "confirm" || props.sendBusy() || !props.canSend()} onPress={props.onSend} />
        </If>
      </>}
      mobile={<>
        <If when={stepUp} else={<Btn testID="login-recovery-generate" label={props.phase() === "generating" ? "正在生成…" : "生成新恢复码"} variant="primary"
          disabled={props.phase() !== "confirm"} onPress={props.onGenerate} />}>
          <Btn testID="login-recovery-send" label={props.sendBusy() ? "正在发送…" : "发送验证码"} variant="primary"
            disabled={props.phase() !== "confirm" || props.sendBusy() || !props.canSend()} onPress={props.onSend} />
        </If>
        <Btn testID="login-recovery-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.phase() !== "confirm" || props.sendBusy()} />
      </>} />
  </>;
}

function RegenerateDialog(props: { port: LoginMethodsPort; close: () => void; onActivated?: () => void }) {
  // With `recoveryStepUp` the rotation needs the CURRENT code and a one-time code to the sign-in address before it generates anything:
  // two small extra steps ahead of the board's warning and code (confirm -> verify -> show). Without it (the fake) it is the board's flow.
  const stepUp = props.port.recoveryStepUp;
  const phase = signal<RegeneratePhase>("confirm");
  const issued = signal<RecoveryRegeneration | null>(null);
  const saved = signal(false);
  const saveFailed = signal(false);
  const error = signal<string | null>(null);
  const current = signal("");
  const email = signal(stepUp?.email ?? "");
  const otp = signal("");
  const reentered = signal("");
  const sendBusy = signal(false);
  const controller = new AbortController();
  let alive = true;
  let finished = false;
  // From the moment a code exists the window is held: ⌘, and the like do nothing until the person confirmed saving it (or chose to leave
  // after a failed confirmation). A remount the client cannot stop is harmless: the new code only replaces the old one on `confirmSaved`.
  let release: (() => void) | undefined;
  effect(() => {
    const hold = regenerationHoldsWindow(phase());
    if (hold && !release) release = holdModal();
    if (!hold && release) { release(); release = undefined; }
  });
  // The code lives only in this dialog; the groups are cleared best-effort when it closes (strings are immutable: hygiene, not a control).
  // A code that was never activated is forgotten by the port, so the next attempt starts clean.
  cleanup(() => {
    alive = false; controller.abort(); release?.(); release = undefined;
    const code = issued();
    wipeGroups(code?.groups);
    if (!finished) code?.discard?.();
    issued.set(null); saved.set(false); current.set(""); otp.set(""); reentered.set("");
  });
  const address = () => (stepUp?.email ?? email()).trim();
  const canSend = () => current().trim() !== "" && isEmailAddress(address());
  const send = async () => {
    if (!stepUp || phase() !== "confirm" || sendBusy() || !canSend()) return;
    sendBusy.set(true);
    error.set(null);
    try {
      await stepUp.sendCode(address(), controller.signal);
      if (!alive) return;
      otp.set("");
      phase.set("verify");
    } catch (failure) {
      if (alive) error.set(loginMethodsErrorText(classifyLoginMethodsError(failure), "send"));
    } finally { if (alive) sendBusy.set(false); }
  };
  const generate = async () => {
    if (phase() !== (stepUp ? "verify" : "confirm") || (stepUp && otp().length !== 6)) return;
    phase.set("generating");
    error.set(null);
    try {
      const next = await props.port.regenerateRecoveryCode(stepUp ? { currentCode: current().trim(), email: address(), otp: otp() } : undefined, controller.signal);
      if (!alive) { wipeGroups(next.groups); next.discard?.(); return; }
      issued.set(next);
      current.set("");
      phase.set("show");
    } catch (failure) {
      if (!alive) return;
      const kind = classifyLoginMethodsError(failure);
      error.set(loginMethodsErrorText(kind, "regenerate"));
      otp.set("");
      // A wrong or expired one-time code is retried on the same step; anything else starts over from the first.
      phase.set(stepUp && (kind === "invalid_code" || kind === "expired_code") ? "verify" : "confirm");
    }
  };
  const finish = async () => {
    const code = issued();
    if (!code || phase() !== "show" || !saved() || (code.requiresReentry && !reentered().trim())) return;
    phase.set("saving");
    saveFailed.set(false);
    error.set(null);
    try {
      await code.confirmSaved(reentered());
      finished = true;
      props.onActivated?.();
      if (alive) props.close();
    } catch (failure) {
      if (!alive) return;
      error.set(loginMethodsErrorText(classifyLoginMethodsError(failure), "save"));
      saveFailed.set(true);
      phase.set("show");
    }
  };
  const showing = () => phase() === "show" || phase() === "saving";
  const verifying = () => phase() === "verify" || (phase() === "generating" && !!stepUp);
  return <Dlg id="login-recovery-dialog" title={showing() ? "保存你的恢复码" : verifying() ? "输入验证码" : "重新生成恢复码？"} close={props.close}
    height={showing() ? (issued()?.requiresReentry ? 580 : 440) : verifying() ? 252 : stepUp ? 340 : 210}
    dismissable={regenerationClosable(phase(), saveFailed())} dirty={() => regenerationDirty(phase())}
    discardTitle="放弃新恢复码?">{(request) => <>
    <If when={!showing()} else={<RegenerateShowStep issued={issued} saved={saved} reentered={reentered} phase={phase} error={error} saveFailed={saveFailed} onFinish={() => void finish()} onLeave={request} />}>
      <If when={!verifying()} else={<RegenerateVerifyStep address={address} otp={otp} phase={phase} error={error} onBack={() => { error.set(null); phase.set("confirm"); }} onGenerate={() => void generate()} />}>
        <RegenerateConfirmStep stepUp={stepUp} current={current} email={email} sendBusy={sendBusy} phase={phase} error={error} canSend={canSend} onCancel={request} onSend={() => void send()} onGenerate={() => void generate()} />
      </If>
    </If>
  </>}</Dlg>;
}

/**
 * Finishes a rotation that was journalled and did not complete (a lost reply, an expired sign-in, a throttle, a restart). `pending`: the
 * service does not have it, so the old code still works: it needs the old code, the new code typed again and a fresh one-time code.
 * `active`: the service has it, so the new code works: it only needs the new code, typed to confirm it. Same dialog style as 重新生成恢复码.
 */
function ResumeVerifyStep(props: {
  address: () => string;
  otp: Signal<string>;
  phase: () => "confirm" | "verify" | "busy";
  error: () => string | null;
  onBack: () => void;
  onFinish: () => void;
}) {
  return <>
    <Fields>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{`已发送到 ${maskEmail(props.address())}。`}</Text>
      <CodeBoxes id="login-resume-otp" ref={input => { input.focus(); }} value={props.otp()} disabled={props.phase() === "busy"}
        onChange={(value) => props.otp.set(value.replace(/\D/g, "").slice(0, 6))} />
      <If when={props.error()}>{text => <ErrorLine id="login-resume-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-resume-back" label="上一步" variant="tertiary" disabled={props.phase() === "busy"} onPress={props.onBack} />
        <Btn testID="login-resume-finish" label={props.phase() === "busy" ? "正在确认…" : "完成更换"} variant="primary"
          disabled={props.phase() === "busy" || props.otp().length !== 6} onPress={props.onFinish} />
      </>}
      mobile={<>
        <Btn testID="login-resume-finish" label={props.phase() === "busy" ? "正在确认…" : "完成更换"} variant="primary"
          disabled={props.phase() === "busy" || props.otp().length !== 6} onPress={props.onFinish} />
        <Btn testID="login-resume-back" label="上一步" variant="tertiary" disabled={props.phase() === "busy"} onPress={props.onBack} />
      </>} />
  </>;
}

function ResumeConfirmStep(props: {
  pending: boolean;
  stepUp: LoginMethodsPort["recoveryStepUp"];
  current: Signal<string>;
  next: Signal<string>;
  email: Signal<string>;
  sendBusy: () => boolean;
  phase: () => "confirm" | "verify" | "busy";
  error: () => string | null;
  canContinue: () => boolean;
  onCancel: () => void;
  onSend: () => void;
  onFinish: () => void;
}) {
  const pending = props.pending;
  return <>
    <Fields>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>{pending
        ? "新恢复码目前没有生效，旧恢复码目前有效。输入旧恢复码和你保存的新恢复码，完成这次更换。"
        : "新恢复码已经生效，旧恢复码已失效。输入你保存的新恢复码，确认它是对的。"}</Text>
      <If when={pending}>
        <SecretField tall={onSheet()} id="login-resume-current" label="当前恢复码" autoFocus value={props.current()} set={props.current.set} submit={props.onSend} disabled={props.sendBusy()} />
      </If>
      <SecretField tall={onSheet()} id="login-resume-new" label="新恢复码" autoFocus={!pending} value={props.next()} set={props.next.set}
        submit={() => (pending ? props.onSend() : props.onFinish())} disabled={props.sendBusy() || props.phase() === "busy"} />
      <If when={pending && !props.stepUp?.email}>
        <View style={{ gap: 6 }}>
          <FieldLabel>登录邮箱</FieldLabel>
          <Input testID="login-resume-email" accessibilityLabel="登录邮箱" value={props.email()} disabled={props.sendBusy()}
            onChange={({ value }) => props.email.set(value)} onSubmit={props.onSend}
            placeholder="you@example.com" autoCorrect={false} autoCapitalize="none"
            focusStyle={{ borderColor: token("focus"), borderWidth: 2 }}
            class={fieldClass()} />
        </View>
      </If>
      <If when={props.error()}>{text => <ErrorLine id="login-resume-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-resume-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.sendBusy() || props.phase() === "busy"} />
        <If when={pending} else={<Btn testID="login-resume-finish" label={props.phase() === "busy" ? "正在确认…" : "确认"} variant="primary"
          disabled={props.phase() === "busy" || !props.canContinue()} onPress={props.onFinish} />}>
          <Btn testID="login-resume-send" label={props.sendBusy() ? "正在发送…" : "发送验证码"} variant="primary"
            disabled={props.sendBusy() || !props.canContinue()} onPress={props.onSend} />
        </If>
      </>}
      mobile={<>
        <If when={pending} else={<Btn testID="login-resume-finish" label={props.phase() === "busy" ? "正在确认…" : "确认"} variant="primary"
          disabled={props.phase() === "busy" || !props.canContinue()} onPress={props.onFinish} />}>
          <Btn testID="login-resume-send" label={props.sendBusy() ? "正在发送…" : "发送验证码"} variant="primary"
            disabled={props.sendBusy() || !props.canContinue()} onPress={props.onSend} />
        </If>
        <Btn testID="login-resume-cancel" label="取消" variant="tertiary" onPress={props.onCancel} disabled={props.sendBusy() || props.phase() === "busy"} />
      </>} />
  </>;
}

function ResumeDialog(props: { port: LoginMethodsPort; mode: "pending" | "active"; close: () => void; done: (note: string) => void }) {
  const api = props.port.stagedRecovery!;
  const stepUp = props.port.recoveryStepUp;
  const phase = signal<"confirm" | "verify" | "busy">(props.mode === "active" ? "confirm" : "confirm");
  const current = signal("");
  const next = signal("");
  const email = signal(stepUp?.email ?? "");
  const otp = signal("");
  const error = signal<string | null>(null);
  const sendBusy = signal(false);
  const controller = new AbortController();
  let alive = true;
  cleanup(() => { alive = false; controller.abort(); current.set(""); next.set(""); otp.set(""); });
  const address = () => (stepUp?.email ?? email()).trim();
  const pending = props.mode === "pending";
  const canContinue = () => next().trim() !== "" && (!pending || (current().trim() !== "" && isEmailAddress(address())));
  const fail = (failure: unknown) => { error.set(loginMethodsErrorText(classifyLoginMethodsError(failure), "resume")); };
  const finish = async () => {
    if (phase() === "busy") return;
    const before = phase();
    phase.set("busy");
    error.set(null);
    try {
      await api.finish(pending
        ? { newCode: next().trim(), currentCode: current().trim(), email: address(), otp: otp() }
        : { newCode: next().trim() }, controller.signal);
      props.done("新恢复码已生效，旧恢复码已失效。");
    } catch (failure) {
      if (!alive) return;
      fail(failure);
      otp.set("");
      phase.set(before);
    }
  };
  const send = async () => {
    if (!stepUp || phase() !== "confirm" || sendBusy() || !canContinue()) return;
    sendBusy.set(true);
    error.set(null);
    try { await stepUp.sendCode(address(), controller.signal); if (alive) { otp.set(""); phase.set("verify"); } }
    catch (failure) { if (alive) fail(failure); }
    finally { if (alive) sendBusy.set(false); }
  };
  const verifying = () => pending && (phase() === "verify" || (phase() === "busy" && otp().length === 6));
  return <Dlg id="login-resume-dialog" title={verifying() ? "输入验证码" : pending ? "继续更换恢复码" : "确认新恢复码"} close={props.close}
    height={verifying() ? 252 : pending ? 360 : 250} dismissable={phase() !== "busy"}>{(request) => <>
    <If when={!verifying()} else={<ResumeVerifyStep address={address} otp={otp} phase={phase} error={error} onBack={() => { error.set(null); phase.set("confirm"); }} onFinish={() => void finish()} />}>
      <ResumeConfirmStep pending={pending} stepUp={stepUp} current={current} next={next} email={email} sendBusy={sendBusy} phase={phase} error={error} canContinue={canContinue} onCancel={request} onSend={() => void send()} onFinish={() => void finish()} />
    </If>
  </>}</Dlg>;
}

/**
 * 放弃. The account service cannot fence a commit that is already on its way, so giving up does NOT clear the staged rotation: it may still
 * land, and then the new code is the one that works. The dialog says so, and the page keeps the rotation as unresolved until a check of the
 * signed list says which code works.
 */
function AbandonDialog(props: { port: LoginMethodsPort; close: () => void; done: (next: StagedRecovery) => void }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const controller = new AbortController();
  cleanup(() => controller.abort());
  const confirm = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try { props.done(await props.port.stagedRecovery!.abandon(controller.signal)); }
    catch (failure) {
      error.set(loginMethodsErrorText(classifyLoginMethodsError(failure), "resume"));
      busy.set(false);
    }
  };
  return <Dlg id="login-abandon-dialog" title="放弃这次更换？" close={props.close} height={290} dismissable={!busy()}>{request => <>
    <Fields>
      <Bullets lines={["服务器可能还会收到这次更换，所以现在还不能确定新恢复码不会生效", "在确认哪一份有效之前，旧恢复码和新恢复码都请保管好", "之后可以随时重新检查"]} />
      <If when={error()}>{text => <ErrorLine id="login-abandon-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<>
        <Btn testID="login-abandon-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} />
        <Danger id="login-abandon-confirm" label="放弃" text={busy() ? "正在检查…" : "放弃"} busy={busy()} onPress={() => void confirm()} />
      </>}
      mobile={<>
        <Danger id="login-abandon-confirm" label="放弃" text={busy() ? "正在检查…" : "放弃"} busy={busy()} onPress={() => void confirm()} />
        <Btn testID="login-abandon-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} />
      </>} />
  </>}</Dlg>;
}

function AddPasskeyDialog(props: { port: LoginMethodsPort; close: () => void; refresh: () => Promise<boolean>; onReauth?: () => void }) {
  const error = signal<string | null>(null);
  const controller = new AbortController();
  let alive = true;
  cleanup(() => { alive = false; controller.abort(); });
  void (async () => {
    try {
      await props.port.addPasskey(controller.signal);
      // Registered even when the dialog was dismissed meanwhile: the list is read from the service either way.
      const read = props.refresh();
      if (alive) { await read; if (alive) props.close(); }
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && props.onReauth && alive) { props.onReauth(); return; }
      // A lost reply may still have registered the passkey, so the list is read again even when the dialog was dismissed meanwhile.
      if (!isDefinite(kind)) void props.refresh();
      if (!alive) return;
      if (kind === "cancelled") { props.close(); return; }
      error.set(loginMethodsErrorText(kind, "add"));
    }
  })();
  return <Dlg id="login-add-dialog" title="添加通行密钥" close={props.close} height={212} dismissable>{request => <>
    <Fields>
      <Text class={"text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>接下来会弹出系统的通行密钥窗口，按提示用 Touch ID 或密码管理器保存。</Text>
      <If when={error()} else={<View class="flex-row items-center gap-2.5">
        <View class="shrink-0"><Spinner size={14} /></View>
        <Text testID="login-add-waiting" class={"min-w-0 flex-1 text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>等待系统窗口…</Text>
      </View>}>{text => <ErrorLine id="login-add-error" text={text()} />}</If>
    </Fields>
    <Actions
      desktop={<Btn testID="login-add-cancel" label="取消" variant="tertiary" onPress={request} />}
      mobile={<Btn testID="login-add-cancel" label="取消" variant="tertiary" onPress={request} />} />
  </>}</Dlg>;
}

function PasskeyRow(props: { method: Extract<LoginMethod, { kind: "passkey" }>; first: boolean; last: boolean; onDelete: () => void }) {
  const menu = signal(false);
  const name = () => passkeyName(props.method);
  const phone = onSheet();
  return <MethodRow id={`login-passkey:${props.method.id}`} glyph="key" name={name()} meta={methodMeta(props.method, Date.now())} first={props.first}>
    <If when={!phone} else={
      <View ref={touch(`login-passkey-menu:${props.method.id}`)} testID={`login-passkey-menu:${props.method.id}`} role="button" accessibilityLabel={`${name()} 的更多操作`} onPress={props.onDelete}
        class="shrink-0 items-center justify-center rounded-full active:bg-fill" style={{ width: 44, height: 44 }}><Glyph name="more" size={18} tint="subtitle" /></View>
    }>
      <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
        trigger={<View testID={`login-passkey-menu:${props.method.id}`} role="button" accessibilityLabel={`${name()} 的更多操作`}
          class="h-8 w-8 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
        popupClass="w-[184px] rounded-xl border border-hairline bg-popover p-1 shadow-md">
        {/* The only method left is greyed, as the board says, and still answers: pressing it explains why it cannot go. */}
        <View style={{ opacity: props.last ? 0.45 : 1 }}>
          <MenuItem id={`login-passkey-delete:${props.method.id}`} label="删除" danger onPress={() => { menu.set(false); props.onDelete(); }} />
        </View>
      </Popover>
    </If>
  </MethodRow>;
}

function LiveRecoverySection(props: {
  staged: () => StagedRecovery | "checking" | "unknown";
  abandoned: () => boolean;
  rechecking: () => boolean;
  recoveryNote: () => string | null;
  onRecheck: () => void;
  onDialog: (d: Dialog) => void;
}) {
  return <Section title="恢复码">
    <If when={props.recoveryNote() || props.staged() === "ended"}>
      <Text testID="login-recovery-note" class={"pb-2 text-subtitle " + (onSheet() ? "text-sm leading-[22px]" : "text-sm leading-5")}>
        {props.recoveryNote() ?? "上一次更换没有生效，已丢弃。请使用你最近一次确认保存的恢复码。"}
      </Text>
    </If>
    <If when={props.staged() === "checking"}>
      <Text testID="login-staged-checking" class={"text-description " + (onSheet() ? "text-sm" : "text-sm leading-5")}>正在检查上一次更换恢复码的状态…</Text>
    </If>
    <If when={props.staged() === "unknown"}>
      <View testID="login-staged-unknown" class="gap-3 rounded-2xl border border-hairline bg-surface px-4 py-3.5 shadow-xs"
        classList={{ "flex-row items-center": !onSheet() }}>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={"text-title " + (onSheet() ? "text-sm font-medium leading-[22px]" : "text-sm font-medium leading-5")}>无法读取上一次更换恢复码的状态</Text>
          <Text class={"text-description " + (onSheet() ? "text-[12.5px] leading-[18px]" : "text-xs leading-4")}>在确认之前不能重新生成恢复码。如果更换过恢复码，旧恢复码和新恢复码都请继续保管。</Text>
        </View>
        <View class="shrink-0" classList={{ "self-start": onSheet() }}>
          <Btn testID="login-staged-recheck" label={props.rechecking() ? "正在检查…" : "重新检查"} compact disabled={props.rechecking()} onPress={props.onRecheck} />
        </View>
      </View>
    </If>
    <If when={props.staged() === "pending" || props.staged() === "active"}>
      <View testID="login-staged" class="gap-3 rounded-2xl border border-hairline bg-surface px-4 py-3.5 shadow-xs"
        classList={{ "flex-row items-center": !onSheet() }}>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={"text-title " + (onSheet() ? "text-sm font-medium leading-[22px]" : "text-sm font-medium leading-5")}>{props.staged() === "active" ? "新恢复码已经生效"
            : props.abandoned() ? "上一次更换还没有最终确定" : "上一次更换恢复码还没有完成"}</Text>
          <Text class={"text-description " + (onSheet() ? "text-[12.5px] leading-[18px]" : "text-xs leading-4")}>{props.staged() === "active"
            ? "旧恢复码已失效。输入你保存的新恢复码，确认它是对的。"
            : "新恢复码目前没有生效，旧恢复码目前有效，但这次更换仍可能生效。旧恢复码和新恢复码都请保管好，直到确认。"}</Text>
        </View>
        <View class="shrink-0 flex-row flex-wrap items-center gap-2">
          <If when={props.staged() === "pending"}>
            <If when={!props.abandoned()} else={<Btn testID="login-staged-recheck" label={props.rechecking() ? "正在检查…" : "重新检查"} compact variant="tertiary"
              disabled={props.rechecking()} onPress={props.onRecheck} />}>
              <Btn testID="login-staged-abandon" label="放弃" compact variant="tertiary" onPress={() => props.onDialog({ kind: "abandon" })} />
            </If>
          </If>
          <Btn testID="login-staged-resume" label={props.staged() === "pending" ? "继续完成…" : "确认…"} compact
            onPress={() => props.onDialog({ kind: "resume", mode: props.staged() === "pending" ? "pending" : "active" })} />
        </View>
      </View>
    </If>
    <If when={props.staged() === "none" || props.staged() === "ended"}>
      <View class="gap-3 rounded-2xl border border-hairline bg-surface px-4 py-3.5 shadow-xs"
        classList={{ "flex-row items-center": !onSheet() }}>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={"text-title " + (onSheet() ? "text-sm font-medium leading-[22px]" : "text-sm font-medium leading-5")}>重新生成恢复码</Text>
          <Text class={"text-description " + (onSheet() ? "text-[12.5px] leading-[18px]" : "text-xs leading-4")}>所有登录方式都丢失时，用恢复码找回账号。生成新码后，旧的那份立即失效。</Text>
        </View>
        <View class="shrink-0" classList={{ "self-start": onSheet() }}>
          <Btn testID="login-recovery-open" label="重新生成…" compact onPress={() => props.onDialog({ kind: "recovery" })} />
        </View>
      </View>
    </If>
  </Section>;
}

function LiveSettingsBody(props: {
  port: LoginMethodsPort;
  list: () => readonly LoginMethod[];
  emails: () => Extract<LoginMethod, { kind: "email" }>[];
  passkeys: () => Extract<LoginMethod, { kind: "passkey" }>[];
  githubs: () => Extract<LoginMethod, { kind: "github" }>[];
  stale: () => boolean;
  notice: () => string | null;
  unlinking: () => boolean;
  only: (id: string) => boolean;
  staged: () => StagedRecovery | "checking" | "unknown";
  abandoned: () => boolean;
  rechecking: () => boolean;
  recoveryNote: () => string | null;
  onRetry: () => void;
  onRecheck: () => void;
  onAskDelete: (method: Extract<LoginMethod, { kind: "passkey" }>) => void;
  onUnlink: (method: Extract<LoginMethod, { kind: "github" }>) => void;
  onDialog: (d: Dialog) => void;
}) {
  return <>
    <If when={props.stale()}>
      <View class="flex-row items-center gap-2">
        <Text testID="login-methods-stale" class="min-w-0 flex-1 text-sm leading-5 text-danger">未能读取最新的登录方式，显示的可能不是最新状态。</Text>
        <View class="shrink-0"><Btn testID="login-methods-retry" label="重试" compact variant="tertiary" onPress={props.onRetry} /></View>
      </View>
    </If>
    <If when={props.emails().length > 0}>
      <Section title="邮箱">
        <Each of={props.emails()}>{(method, index) => <MethodRow id={`login-email:${method().id}`} glyph="mail" name={maskEmail(method().address)} pill="主邮箱"
          meta={methodMeta(method(), Date.now())} first={index() === 0} stackActionOnMobile>
          <If when={method().canChange !== false}><Btn testID="login-email-change" label="更改邮箱" compact onPress={() => props.onDialog({ kind: "email" })} /></If>
        </MethodRow>}</Each>
      </Section>
    </If>
    <If when={props.port.canAddPasskey || props.passkeys().length > 0}>
      <Section title="通行密钥" action={<If when={props.port.canAddPasskey}><Btn testID="login-passkey-add" label="添加通行密钥" compact variant="primary"
        leading={<Icon name="plus" size={14} color={token("primary-foreground")} />} onPress={() => props.onDialog({ kind: "add" })} /></If>}>
        <View class="gap-2">
          <View>
            <Each of={props.passkeys()}>{(method, index) => <PasskeyRow method={method()} first={index() === 0} last={props.only(method().id)} onDelete={() => props.onAskDelete(method())} />}</Each>
          </View>
          <Text class={"text-description " + (onSheet() ? "text-xs leading-[18px]" : "text-xs leading-4")}>通行密钥保存在你的密码管理器里，Bosun 只保存公钥。</Text>
        </View>
      </Section>
    </If>
    <If when={props.githubs().length > 0}>
      <Section title="GitHub">
        <Each of={props.githubs()}>{(method, index) => <MethodRow id={`login-github:${method().id}`} glyph="github" name={method().login ?? "GitHub"}
          meta={methodMeta(method(), Date.now())} first={index() === 0} stackActionOnMobile>
          <View style={{ opacity: props.only(method().id) ? 0.45 : 1 }}>
            <Btn testID="login-github-unlink" label={props.unlinking() ? "正在取消关联…" : "取消关联"} compact variant="tertiary" disabled={props.unlinking()}
              onPress={() => props.onUnlink(method())} />
          </View>
        </MethodRow>}</Each>
        <If when={props.notice()}>{text => <View class="pt-2"><ErrorLine id="login-methods-notice" text={text()} /></View>}</If>
      </Section>
    </If>
    <If when={removableMethods(props.list()).length > 0 || props.port.canAddPasskey}>
      <View class="flex-row gap-2.5 rounded-xl border border-info-border bg-info-bg px-3.5 py-2.5">
        <Text class={"min-w-0 flex-1 text-info-fg " + (onSheet() ? "text-[13px] leading-5" : "text-xs leading-5")}>至少要保留一种登录方式。只剩一种时，它的删除按钮会变灰，先添加另一种再删。</Text>
      </View>
    </If>
    <If when={props.port.canRegenerateRecovery !== false && !props.port.hideRecoveryUi}>
      <LiveRecoverySection staged={props.staged} abandoned={props.abandoned} rechecking={props.rechecking} recoveryNote={props.recoveryNote} onRecheck={props.onRecheck} onDialog={props.onDialog} />
    </If>
  </>;
}

function LiveLoadingState(props: {
  loading: () => "loading" | "ready" | "failed" | "unsupported" | "forbidden" | "verify";
  onVerify: () => void;
  onStart: () => void;
  onRetry: () => void;
}) {
  return <>
    <If when={props.loading() === "loading"}>
      <Text testID="login-methods-loading" class="text-sm text-description">正在读取登录方式…</Text>
    </If>
    <If when={props.loading() === "verify"}>
      <View testID="login-methods-verify-note" class="gap-2">
        <Text class="text-sm leading-[22px] text-subtitle">需要先验证身份，才能查看和更改登录方式。</Text>
        <View class="self-start"><Btn testID="login-methods-verify" label="验证身份" compact variant="primary" onPress={props.onVerify} /></View>
      </View>
    </If>
    <If when={props.loading() === "unsupported"}>
      <View testID="login-methods-unsupported" class="gap-2">
        <Text class="text-sm font-medium leading-[22px] text-title">服务器版本不支持</Text>
        <Text class="text-sm leading-[22px] text-description">这个服务器还没有管理登录方式所需的接口。请让服务器管理员更新到新版本，然后重新检查。</Text>
        <View class="self-start"><Btn testID="login-methods-recheck" label="重新检查" compact onPress={props.onStart} /></View>
      </View>
    </If>
    <If when={props.loading() === "forbidden"}>
      <View testID="login-methods-forbidden" class="gap-2">
        <Text class="text-sm font-medium leading-[22px] text-title">服务器拒绝了这个请求</Text>
        <Text class="text-sm leading-[22px] text-description">服务器不接受这个应用发来的来源地址。请检查服务器配置的访问地址是否与应用连接的地址一致，然后重新检查。</Text>
        <View class="self-start"><Btn testID="login-methods-recheck" label="重新检查" compact onPress={props.onStart} /></View>
      </View>
    </If>
    <If when={props.loading() === "failed"}>
      <View class="gap-2">
        <Text testID="login-methods-error" class="text-sm text-danger">无法读取登录方式，请重试。</Text>
        <View class="self-start"><Btn testID="login-methods-retry" label="重试" compact onPress={props.onRetry} /></View>
      </View>
    </If>
  </>;
}

function Live(props: { port: LoginMethodsPort }) {
  const port = props.port;
  const methods = signal<readonly LoginMethod[] | null>(null);
  // unsupported: the server has no login-methods endpoints; verify: the service wants the person's proof first (see `VerifyDialog`).
  const loading = signal<"loading" | "ready" | "failed" | "unsupported" | "forbidden" | "verify">("loading");
  // A rotation of the recovery code that was journalled and did not finish, read once the page is ready and after its dialogs close.
  // checking: not read yet; unknown: it could not be read (then a new rotation is not offered); abandoned: the person gave up on a pending
  // one, which stays unresolved (a commit already on its way may still land) until a check says which code works.
  const staged = signal<StagedRecovery | "checking" | "unknown">(port.stagedRecovery ? "checking" : "none");
  const abandoned = signal(false);
  const rechecking = signal(false);
  const recoveryNote = signal<string | null>(null);
  let stagedChecked = false;
  const stale = signal(false);
  const notice = signal<string | null>(null);
  const dialog = signal<Dialog | null>(null);
  const unlinking = signal(false);
  const controller = new AbortController();
  let supportChecked = false;
  let generation = 0;
  let alive = true;
  const checkStaged = async (): Promise<StagedRecovery | "unknown"> => {
    const api = port.stagedRecovery;
    if (!api) return "none";
    try {
      const next = await api.status(controller.signal);
      if (alive) { staged.set(next); if (next === "none") abandoned.set(false); }
      return next;
    } catch {
      if (alive) staged.set("unknown");
      return "unknown";
    }
  };
  /** 重新检查: reads the signed list again and says which code works. Only a definite answer clears anything. */
  const recheck = async () => {
    if (rechecking()) return;
    rechecking.set(true);
    const next = await checkStaged();
    if (!alive) return;
    rechecking.set(false);
    recoveryNote.set(next === "pending" ? "重新检查：服务器上还没有这次更换。旧恢复码目前有效，但它仍可能生效，旧恢复码和新恢复码都请继续保管。"
      : next === "active" ? "重新检查：这次更换已经生效。新恢复码有效，旧恢复码已失效。" : null);
  };
  // Leaving the page cancels what is in flight and forgets the short-lived session the service gave.
  cleanup(() => { alive = false; controller.abort(); port.close?.(); });
  /** The service wants a fresh verification: the list is dropped (it may not be read any more) and the verify dialog opens. */
  const reverify = port.reauth ? () => { generation += 1; methods.set(null); stale.set(false); loading.set("verify"); dialog.set({ kind: "verify" }); } : undefined;
  /** Reads the list from the service. Resolves to whether it could; a failed read keeps what is shown and says so. */
  const refresh = async (): Promise<boolean> => {
    const mine = ++generation;
    try {
      const next = await port.listMethods(controller.signal);
      if (!alive || mine !== generation) return false;
      methods.set(next);
      loading.set("ready");
      if (!stagedChecked) { stagedChecked = true; void checkStaged(); }
      stale.set(false);
      notice.set(null);
      return true;
    } catch (failure) {
      if (!alive || mine !== generation) return false;
      const kind = classifyLoginMethodsError(failure);
      if (kind === "unsupported") { methods.set(null); loading.set("unsupported"); }
      else if (kind === "forbidden" && !methods()) loading.set("forbidden");
      else if (kind === "reauth_required" && reverify) reverify();
      else if (methods()) stale.set(true);
      else loading.set("failed");
      return false;
    }
  };
  const start = async () => {
    loading.set("loading");
    if (port.probe) {
      try {
        const answer = await port.probe(controller.signal);
        if (!alive) return;
        if (answer !== "supported") { loading.set(answer); return; }
      } catch {
        if (alive) loading.set("failed");
        return;
      }
    }
    supportChecked = true;
    void refresh();
  };
  const retry = () => {
    if (!supportChecked) { void start(); return; }
    if (!methods()) loading.set("loading");
    void refresh();
  };
  void start();
  const list = (): readonly LoginMethod[] => methods() ?? [];
  const emails = () => list().filter((method): method is Extract<LoginMethod, { kind: "email" }> => method.kind === "email");
  const passkeys = () => list().filter((method): method is Extract<LoginMethod, { kind: "passkey" }> => method.kind === "passkey");
  const githubs = () => list().filter((method): method is Extract<LoginMethod, { kind: "github" }> => method.kind === "github");
  const only = (id: string) => removalDecision(list(), id) === "last";
  const close = () => {
    const kind = dialog()?.kind;
    dialog.set(null);
    if (kind === "recovery" || kind === "resume") void checkStaged();
  };
  const settled = (note: string) => { recoveryNote.set(note); staged.set("none"); abandoned.set(false); close(); };
  const gaveUp = (next: StagedRecovery) => {
    staged.set(next);
    abandoned.set(next === "pending");
    recoveryNote.set(next === "pending" ? "已放弃这次更换，但结果还没有最终确定：服务器上还没有它，旧恢复码目前有效，它仍可能生效。旧恢复码和新恢复码都请保管好，之后重新检查。"
      : next === "active" ? "这次更换已经生效：新恢复码有效，旧恢复码已失效。"
      : "这次更换不会生效，已丢弃。请使用你最近一次确认保存的恢复码。");
    dialog.set(null);
  };
  const askDelete = (method: Extract<LoginMethod, { kind: "passkey" }>) => {
    if (!onSheet() && only(method.id)) dialog.set({ kind: "blocked", what: "passkey", name: passkeyName(method) });
    else dialog.set({ kind: "delete", id: method.id, name: passkeyName(method) });
  };
  const unlink = async (method: Extract<LoginMethod, { kind: "github" }>) => {
    if (unlinking()) return;
    notice.set(null);
    if (removalDecision(list(), method.id) === "last") { dialog.set({ kind: "blocked", what: "github", name: "GitHub" }); return; }
    unlinking.set(true);
    try {
      await port.unlinkGitHub(method.id, controller.signal);
      await refresh();
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && reverify) reverify();
      else if (kind === "last_method") { await refresh(); dialog.set({ kind: "blocked", what: "github", name: "GitHub" }); }
      else {
        const read = isDefinite(kind) ? false : await refresh();
        // A lost reply that was applied shows as a list without GitHub: that is success, and needs no message.
        if (!(read && githubs().length === 0)) notice.set(loginMethodsErrorText(kind, "unlink"));
      }
    } finally { if (alive) unlinking.set(false); }
  };
  const current = () => dialog();
  return <>
    <If when={loading() === "ready"} else={<LiveLoadingState loading={loading} onVerify={() => dialog.set({ kind: "verify" })} onStart={() => void start()} onRetry={retry} />}>
      <LiveSettingsBody
        port={port}
        list={list}
        emails={emails}
        passkeys={passkeys}
        githubs={githubs}
        stale={stale}
        notice={notice}
        unlinking={unlinking}
        only={only}
        staged={staged}
        abandoned={abandoned}
        rechecking={rechecking}
        recoveryNote={recoveryNote}
        onRetry={retry}
        onRecheck={() => void recheck()}
        onAskDelete={askDelete}
        onUnlink={(method) => void unlink(method)}
        onDialog={dialog.set}
      />
    </If>
    <If when={current()?.kind === "email"}>
      <ChangeEmailDialog port={port} close={close} refresh={refresh} current={emails()[0]?.address} onReauth={reverify}
        hasEmail={address => emails().some(method => method.address.trim().toLowerCase() === address.trim().toLowerCase())} />
    </If>
    <If when={(() => { const d = current(); return d?.kind === "delete" ? d : null; })()}>{d =>
      <DeletePasskeyDialog port={port} id={d().id} last={only(d().id)} name={d().name} close={close} refresh={refresh} has={id => list().some(method => method.id === id)} onReauth={reverify}
        blocked={() => dialog.set({ kind: "blocked", what: "passkey", name: d().name })} />}</If>
    <If when={(() => { const d = current(); return d?.kind === "blocked" ? d : null; })()}>{d =>
      <BlockedDialog what={d().what} name={d().name} canAddPasskey={port.canAddPasskey} close={close} />}</If>
    <If when={current()?.kind === "recovery"}><RegenerateDialog port={port} close={close} onActivated={() => recoveryNote.set("新恢复码已生效，旧恢复码已失效。")} /></If>
    <If when={(() => { const d = current(); return d?.kind === "resume" ? d : null; })()}>{d =>
      <ResumeDialog port={port} mode={d().mode} close={close} done={settled} />}</If>
    <If when={current()?.kind === "abandon"}><AbandonDialog port={port} close={close} done={gaveUp} /></If>
    <If when={current()?.kind === "add"}><AddPasskeyDialog port={port} close={close} refresh={refresh} onReauth={reverify} /></If>
    <If when={current()?.kind === "verify" ? port.reauth : undefined}>{reauth =>
      <VerifyDialog reauth={reauth()} close={close} done={() => { close(); loading.set("loading"); void refresh(); }} />}</If>
  </>;
}

/**
 * The 登录方式 page: it lists and changes the methods through the account service. It exists only while a host supplies the port; there
 * is no read-only page and no button without one.
 */
export function LoginMethodsPage(props: { port: LoginMethodsPort; presentation?: LoginMethodsPresentation }) {
  presentation = props.presentation ?? "dialog";
  return <View testID="login-methods-page" class={onSheet() ? "gap-6" : "gap-8 pt-4"}>
    <Header />
    <Live port={props.port} />
  </View>;
}
