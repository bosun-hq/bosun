// 登录 (Mobile-Account-Flow 1) and the six-digit code step (Desktop-Onboarding 3) as full-screen pages, over the
// desktop's `onboarding()` flow: the same state machine, the same adapter calls, a different view.
import { cleanup, Image, keyboardFrame, safeArea, signal, Text, token, View, windowSize, type ImageAsset } from "nsh";
import { OtpInput, Sheet } from "nsh/base";
import { Icon, ink, Spinner } from "../../kit";
import { FirstRun } from "./FirstRun";
import githubMark from "../../../../assets/icons/mobile/github-mark.svg";
import googleIcon from "../../../../assets/icons/mobile/google.svg";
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
export type SignInMethods = { github?: () => void; google?: () => void; passkey?: () => void };

function Glyph(props: { src: ImageAsset; untinted?: boolean }) {
  return <Image src={props.src} style={{ width: 19, height: 19, ...(props.untinted ? {} : { tintColor: token("title") }) }} />;
}

export function SignInPage(props: { form: Flow; email: boolean; tour?: () => void; relay?: MobileRelay; methods?: SignInMethods }) {
  // The address lives in the flow: coming back from the code step ("换个邮箱") or from an error finds it still typed.
  const email = () => props.form.drafts().email;
  const busy = props.form.task.busy;
  const valid = () => isEmail(email());
  const submit = () => { if (!busy() && valid()) props.form.sendSignInCode(email().trim()); };
  const passkeyAction = () => props.methods?.passkey ?? (props.form.canSignInWithPasskey ? props.form.signInWithPasskey : undefined);
  const githubAction = () => props.methods?.github ?? (props.form.canSignInWithOAuth && props.form.providers().github ? () => props.form.signInWithOAuth("github") : undefined);
  const googleAction = () => props.methods?.google ?? (props.form.canSignInWithOAuth && props.form.providers().google ? () => props.form.signInWithOAuth("google") : undefined);
  const hasSocial = () => !!(githubAction() || googleAction());
  const methods = () => !!(hasSocial() || passkeyAction());
  const relayOpen = signal(false);
  const arrivalSize = () => Math.max(128, Math.min(methods() ? 204 : 276, windowSize().height - safeArea().top - safeArea().bottom - (methods() ? 574 : 404)));
  // Mount the real fields only at the last stop. Drafts live on the flow across back/forward.
  const fields = () => (
      <View class="w-full max-w-[416px] items-center self-center" classList={{ "gap-2 pt-2": !!props.tour, "gap-3.5 pt-[64px]": !props.tour }}>
        <If when={!props.tour}><LogoTile /></If>
        <Text role="header" class="mt-1 text-[26px] font-semibold leading-[32px] text-title">登录 Bosun</Text>
        <Text class="max-w-[320px] text-center text-[14px] leading-[20px] text-subtitle">
          {props.tour ? "使用电脑上的账号登录，按提示确认这台设备。" : "登录或注册，跨设备同步你的工作区"}
        </Text>
        <View class="w-full" classList={{ "mt-2 gap-2": !!props.tour, "mt-3 gap-3.5": !props.tour }}>
          <If when={methods()}>
            <View class="gap-2.5">
              <If when={githubAction()}>{(open) => (
                <Wide testID="enrollment-github" label="使用 GitHub 登录" disabled={busy()} onPress={open()} leading={<Glyph src={githubMark} />} />
              )}</If>
              <If when={googleAction()}>{(open) => (
                <Wide testID="enrollment-google" label="使用 Google 登录" disabled={busy()} onPress={open()} leading={<Glyph src={googleIcon} untinted />} />
              )}</If>
              <If when={passkeyAction()}>{(open) => (
                <Wide testID="enrollment-passkey" label="使用通行密钥登录" disabled={busy()} onPress={open()}
                  leading={<Icon name="key" size={20} color={token("title")} />} />
              )}</If>
            </View>
            <View class="flex-row items-center gap-3">
              <View class="h-px flex-1 bg-hairline" />
              <Text class="text-[13px] text-description">或使用邮箱</Text>
              <View class="h-px flex-1 bg-hairline" />
            </View>
          </If>
          <If when={props.email}>
            <Field testID="enrollment-email" label="邮箱地址" value={email()} onChange={(next) => {
              props.form.setDraft("email", next);
              if (props.form.task.error()) props.form.task.error.set(null);
            }} onSubmit={submit} autoFocus={!props.tour}
              placeholder="you@example.com" keyboardType="email-address" autoComplete="email" disabled={busy()} />
          </If>
          <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
          <If when={props.email} else={
            <Wide testID="enrollment-sign-in" label={busy() ? "正在登录…" : "登录"} primary disabled={busy()} onPress={() => props.form.signIn()} />
          }>
            <Wide testID="enrollment-submit-sign-in" label={busy() ? "正在发送验证码…" : "继续"} primary disabled={busy() || !valid()} onPress={submit} />
          </If>
          <If when={props.form.task.error() === "local_unreadable"}>
            <Wide testID="enrollment-discard-local" label="清除并继续" onPress={props.form.discardLocal} />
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
        <Text class="max-w-[300px] text-center text-[13px] leading-[18px] text-description">新邮箱将自动创建账号并开启云端加密同步</Text>
      </View>
  );
  return (
    <>
      <If when={props.tour} else={<AccountPage testID="account-signin" center>{fields()}</AccountPage>}>
        {remember => <FirstRun remember={remember()} busy={busy()} arrivalSize={arrivalSize()} renderForm={fields} />}
      </If>
      <If when={relayOpen() ? props.relay : undefined}>{(relay) => <RelaySheet change={relay().change} close={() => relayOpen.set(false)} />}</If>
    </>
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

/** 验证你的邮箱: six cells, editable email pill, explicit submit button with inline loading state. */
export function VerificationPage(props: { form: Flow; email: string; resendAt: number }) {
  const code = () => props.form.drafts().otp;
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const busy = props.form.task.busy;
  const left = () => secondsUntil(props.resendAt, now());
  const width = signal(0);
  const gap = () => Math.max(CODE_GAP_MIN, (width() - CODE_LENGTH * CODE_CELL_MAX) / (CODE_LENGTH - 1));
  const cellWidth = () => Math.min(CODE_CELL_MAX, Math.max(0, (width() - (CODE_LENGTH - 1) * gap()) / CODE_LENGTH));
  const ready = () => code().trim().length === CODE_LENGTH;
  const submit = () => {
    const trimmed = code().trim();
    if (!busy() && trimmed.length === CODE_LENGTH) props.form.signIn(trimmed);
  };
  return (
    <AccountPage testID="account-code" header={
      <View class="h-[52px] flex-row items-center px-2">
        <HeaderButton icon="chevronLeft" label="换个邮箱" testID="enrollment-back-email" disabled={busy()} onPress={props.form.changeEmail} />
      </View>
    }>
      <View class="gap-4">
        <PageTitle>验证你的邮箱</PageTitle>
        <Lead testID="otp-sent">{`请输入发送至以下邮箱的 6 位验证码`}</Lead>
        <View
          role="button"
          testID="enrollment-change-email"
          accessibilityLabel={`修改邮箱 ${props.email}`}
          disabled={busy()}
          onPress={() => { if (!busy()) props.form.changeEmail(); }}
          style={{ minHeight: TOUCH }}
          class="self-start flex-row items-center gap-1.5 rounded-full border border-hairline bg-fill-weak px-3.5 py-2 active:bg-fill"
        >
          <Text class="text-[13px] font-medium text-title">{props.email}</Text>
          <Icon name="edit" size={13} color={ink.description} />
        </View>
        <View class="mt-1" onLayout={({ bounds }) => width.set(bounds.size.width)}>
          <View ref={measured("account-code:digits")} class="self-start flex-row">
            <OtpInput testID="enrollment-otp" accessibilityLabel="6 位验证码" length={CODE_LENGTH}
              ref={(input) => input.focus()} value={code()} disabled={busy()}
              class="flex-row shrink-0" groupClass="h-14 flex-row items-center" groupStyle={{ columnGap: gap() }}
              cellClass={`h-14 shrink-0 items-center justify-center rounded-[10px] border ${props.form.task.error() ? "border-danger" : "border-input"} bg-surface font-mono text-[24px] font-semibold text-title focus:border-2 focus:border-focus`}
              cellStyle={{ width: cellWidth() }}
              onChange={({ value }) => {
                props.form.setDraft("otp", value);
                if (props.form.task.error()) props.form.task.error.set(null);
              }}
              onComplete={({ value }) => { if (!busy()) props.form.signIn(value); }} />
          </View>
        </View>
        <If when={busy()}><Lead testID="otp-progress">正在登录…</Lead></If>
        <If when={props.form.task.error()}>{(error) => <ErrorCard code={error()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <Wide
          testID="enrollment-verify-otp"
          label={busy() ? "正在验证并同步…" : "验证并登录"}
          primary
          disabled={busy() || !ready()}
          onPress={submit}
          leading={busy() ? <Spinner size={16} color={ink.onPrimary} trackColor="rgba(255,255,255,0.28)" /> : undefined}
        />
        <View class="flex-row flex-wrap items-center justify-center gap-1">
          <Text class="text-[13px] text-description">没收到验证码？</Text>
          <TextButton testID="enrollment-resend" label={left() ? `重新发送 (${left()}s)` : "重新发送"} disabled={busy() || left() > 0} onPress={props.form.resendSignInCode} />
        </View>
      </View>
    </AccountPage>
  );
}
