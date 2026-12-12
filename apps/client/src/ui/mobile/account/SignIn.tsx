// 登录 (Mobile-Account-Flow 1) and the six-digit code step (Desktop-Onboarding 3) as full-screen pages, over the
// desktop's `onboarding()` flow: the same state machine, the same adapter calls, a different view.
import { cleanup, Image, keyboardFrame, safeArea, signal, Text, token, View, windowSize, type ImageAsset } from "nsh";
import { OtpInput, Sheet } from "nsh/base";
import { Icon } from "../../kit";
import githubGlyph from "../../../../assets/icons/mobile/github.svg";
import type { onboarding } from "../../../enrollment/onboarding";
import { relayChangeFailureText } from "../../../enrollment/relay-choice";
import { HeaderButton, MobileDiscardConfirm, PillButton, TOUCH } from "../kit";
import { inputSheetLayout } from "../layout-rules";
import { touch } from "../touch";
import { measured } from "../../measure";
import { closeGuard } from "../../closeGuard";
import { relayDirty } from "../../../enrollment/dirty";
import { guardedSheet } from "../../closePolicy";
import { isEmail, secondsUntil } from "./model";
import { AccountPage, ErrorCard, Field, Lead, LogoTile, PageTitle, TextButton, Wide } from "./parts";

type Flow = ReturnType<typeof onboarding>;

/** The server this device signs in to, and the existing relay-choice flow behind 更改 (it validates the address, asks the
 * relay's public /health and remembers the choice). Absent when the entry has no relay choice: the line is then not drawn. */
export type MobileRelay = { host: string; change(entered: string): Promise<void> };

/** The other ways in. A method the adapter does not have is not given, and its button is not drawn. */
export type SignInMethods = { github?: () => void; passkey?: () => void };

function Glyph(props: { src: ImageAsset }) {
  return <Image src={props.src} style={{ width: 20, height: 20, tintColor: token("title") }} />;
}

export function SignInPage(props: { form: Flow; email: boolean; relay?: MobileRelay; methods?: SignInMethods }) {
  // The address lives in the flow: coming back from the code step ("换个邮箱") or from an error finds it still typed.
  const email = () => props.form.drafts().email;
  const busy = props.form.task.busy;
  const valid = () => isEmail(email());
  const submit = () => { if (!busy() && valid()) props.form.sendSignInCode(email().trim()); };
  const passkeyAction = () => props.methods?.passkey ?? (props.form.canSignInWithPasskey ? props.form.signInWithPasskey : undefined);
  const methods = () => props.methods?.github || passkeyAction();
  const relayOpen = signal(false);
  return (
    <AccountPage testID="account-signin" center>
      <View class="items-center gap-3.5 pt-[76px]">
        <LogoTile />
        <Text role="header" class="mt-1 text-[28px] font-semibold leading-[34px] text-title">登录 Bosun</Text>
        <Text class="max-w-[300px] text-center text-[15px] leading-[22px] text-subtitle">在你的所有机器上运行和管理 Agent，内容端到端加密</Text>
        <View class="mt-3 w-full gap-3.5">
          <If when={props.email}>
            <Field testID="enrollment-email" label="邮箱" value={email()} onChange={(next) => props.form.setDraft("email", next)} onSubmit={submit} autoFocus
              placeholder="you@example.com" keyboardType="email-address" autoComplete="email" disabled={busy()} />
          </If>
          <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
          <If when={props.email} else={
            <Wide testID="enrollment-sign-in" label={busy() ? "正在登录…" : "登录"} primary disabled={busy()} onPress={() => props.form.signIn()} />
          }>
            <Wide testID="enrollment-submit-sign-in" label={busy() ? "正在发送…" : "发送验证码"} primary disabled={busy() || !valid()} onPress={submit} />
          </If>
          <If when={props.form.task.error() === "local_unreadable"}>
            <Wide testID="enrollment-discard-local" label="清除并继续" onPress={props.form.discardLocal} />
          </If>
          <If when={props.form.canRecoverDirectly}>
            <TextButton testID="enrollment-direct-recovery" label="无法登录？使用恢复码找回" disabled={busy()} onPress={props.form.openDirectRecovery} />
          </If>
          <If when={methods()}>
            <View class="flex-row items-center gap-3">
              <View class="h-px flex-1 bg-hairline" />
              <Text class="text-[13px] text-description">或</Text>
              <View class="h-px flex-1 bg-hairline" />
            </View>
            <If when={props.methods?.github}>{(open) => (
              <Wide testID="enrollment-github" label="使用 GitHub 登录" disabled={busy()} onPress={open()} leading={<Glyph src={githubGlyph} />} />
            )}</If>
            <If when={passkeyAction()}>{(open) => (
              <Wide testID="enrollment-passkey" label="使用通行密钥登录" disabled={busy()} onPress={open()}
                leading={<Icon name="key" size={20} color={token("title")} />} />
            )}</If>
          </If>
        </View>
        <If when={props.relay}>{(relay) => (
          <View ref={touch("relay-change")} role="button" testID="relay-change" accessibilityLabel={`服务器 ${relay().host}，更改`}
            onPress={() => relayOpen.set(true)} class="flex-row items-center gap-1.5 active:opacity-60" style={{ minHeight: TOUCH }}>
            <Icon name="server" size={14} color={token("description")} />
            <Text class="text-[13px] text-description">服务器</Text>
            <Text testID="relay-host" class="font-mono text-xs text-subtitle">{relay().host}</Text>
            <Text class="text-[13px] text-description">·</Text>
            <Text class="text-[13px] font-semibold text-title">更改</Text>
          </View>
        )}</If>
        <Text class="max-w-[300px] text-center text-[13px] leading-[18px] text-description">登录只用来使用中继服务，看不到你的对话内容</Text>
      </View>
      <If when={relayOpen() ? props.relay : undefined}>{(relay) => <RelaySheet change={relay().change} close={() => relayOpen.set(false)} />}</If>
    </AccountPage>
  );
}

/** 更改服务器: the address of another relay. Nothing changes until the relay answers its public health check. */
function RelaySheet(props: { change: (entered: string) => Promise<void>; close: () => void }) {
  const value = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const submit = async () => {
    const entered = value().trim();
    if (!entered || busy()) return;
    busy.set(true);
    error.set(null);
    try { await props.change(entered); props.close(); }
    catch (failure) {
      // Only this client's own fixed wording: never the relay's or the runtime's message.
      error.set(relayChangeFailureText(failure));
      busy.set(false);
    }
  };
  // A press on the scrim or a swipe does nothing; Escape (and Android back) and 取消 ask first while an address is typed.
  const guard = closeGuard({ dirty: () => relayDirty(value()), busy, close: props.close });
  const layout = () => inputSheetLayout({
    windowWidth: windowSize().width,
    windowHeight: windowSize().height,
    keyboardHeight: keyboardFrame().height,
    topInset: safeArea().top,
    bottomInset: safeArea().bottom,
    minContentHeight: 150,
    restingBottom: 24,
  });
  return (
    <Sheet open accessibilityLabel="更改服务器" {...guardedSheet}
      popupClass="rounded-t-2xl bg-surface"
      popupStyle={{
        paddingLeft: Math.max(20, safeArea().left),
        paddingRight: Math.max(20, safeArea().right),
        paddingBottom: layout().paddingBottom,
        maxHeight: layout().maxHeight,
      }}
      backdropClass="bg-overlay">
      <If when={guard.confirming()} else={
      <View ref={measured("p5:relay-sheet")} testID="relay-sheet" class={layout().compact ? "gap-2 pt-2" : "gap-3.5 pt-2"}>
        <If when={layout().compact} else={<PageTitle>更改服务器</PageTitle>}>
          <Text role="header" class="text-[22px] font-semibold leading-7 text-title">更改服务器</Text>
        </If>
        <View class={layout().inlineActions ? "flex-row items-end gap-2.5" : "gap-3.5"}>
          <View ref={measured("p5:relay-field")} class={layout().inlineActions ? "min-w-0 flex-1" : "w-full"}>
            <Field testID="relay-input" label="服务器地址" value={value()} placeholder="relay.example.com" autoFocus disabled={busy()}
              onChange={(next) => { value.set(next); if (error()) error.set(null); }} onSubmit={() => void submit()} />
          </View>
          <View class="flex-row gap-2.5" classList={{ "shrink-0": layout().inlineActions }}>
            <PillButton testID="relay-cancel" label="取消" onPress={() => guard.request("button")} disabled={busy()} grow={!layout().inlineActions} />
            <PillButton testID="relay-confirm" label={busy() ? "正在检查…" : "更改"} variant="primary" grow={!layout().inlineActions}
              disabled={busy() || !value().trim()} onPress={() => void submit()} />
          </View>
        </View>
        <If when={error()}>{(message) => <Text testID="relay-error" role="alert" class="px-1 text-sm text-danger">{message()}</Text>}</If>
      </View>
      }><MobileDiscardConfirm guard={guard} title="放弃服务器地址?" /></If>
    </Sheet>
  );
}

const CODE_LENGTH = 6;
const CODE_CELL_MAX = 50;
const CODE_GAP_MIN = 4;

/** 输入验证码: six cells, filled by typing, pasting or the system's code autofill; the sixth digit submits. */
export function VerificationPage(props: { form: Flow; email: string; resendAt: number }) {
  // The digits live in the flow, so a wrong or expired code keeps what was typed; sending a new code clears them.
  const code = () => props.form.drafts().otp;
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const busy = props.form.task.busy;
  const left = () => secondsUntil(props.resendAt, now());
  const width = signal(0);
  const gap = () => Math.max(CODE_GAP_MIN, (width() - CODE_LENGTH * CODE_CELL_MAX) / (CODE_LENGTH - 1));
  const cellWidth = () => Math.min(CODE_CELL_MAX, Math.max(0, (width() - (CODE_LENGTH - 1) * gap()) / CODE_LENGTH));
  return (
    <AccountPage testID="account-code" header={
      <View class="h-[52px] flex-row items-center px-2">
        <HeaderButton icon="chevronLeft" label="换个邮箱" testID="enrollment-back-email" disabled={busy()} onPress={props.form.changeEmail} />
      </View>
    }>
      <View class="gap-3.5">
        <PageTitle>输入验证码</PageTitle>
        <Lead testID="otp-sent">{`已发送到 ${props.email}。`}</Lead>
        <View class="mt-1" onLayout={({ bounds }) => width.set(bounds.size.width)}>
          <View ref={measured("account-code:digits")} class="self-start flex-row">
            <OtpInput testID="enrollment-otp" accessibilityLabel="6 位验证码" length={CODE_LENGTH}
              ref={(input) => input.focus()} value={code()} disabled={busy()}
              class="flex-row shrink-0" groupClass="h-14 flex-row items-center" groupStyle={{ columnGap: gap() }}
              cellClass="h-14 shrink-0 items-center justify-center rounded-[10px] border border-input bg-surface font-mono text-[24px] font-semibold text-title focus:border-2 focus:border-focus"
              cellStyle={{ width: cellWidth() }}
              onChange={({ value }) => props.form.setDraft("otp", value)}
              onComplete={({ value }) => { if (!busy()) props.form.signIn(value); }} />
          </View>
        </View>
        <If when={busy()}><Lead testID="otp-progress">正在登录…</Lead></If>
        <If when={props.form.task.error()}>{(error) => <ErrorCard code={error()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <View class="flex-row flex-wrap items-center justify-center">
          <Text class="text-[13px] text-description">没收到?</Text>
          <TextButton testID="enrollment-resend" label="重新发送" disabled={busy() || left() > 0} onPress={props.form.resendSignInCode} />
          <Text class="text-[13px] text-description">{left() ? `(${left()} 秒后) ·` : "·"}</Text>
          <TextButton testID="enrollment-change-email" label="换个邮箱" disabled={busy()} onPress={props.form.changeEmail} />
        </View>
      </View>
    </AccountPage>
  );
}
