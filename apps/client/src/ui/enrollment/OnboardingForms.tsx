import { EmailReset } from "./EmailReset";
import { cleanup, Clipboard, Image, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Checkbox, Input, OtpInput } from "nsh/base";
import { attachmentExport } from "bosun/attachment-export";
import githubMark from "../../../assets/icons/mobile/github-mark.svg";
import googleIcon from "../../../assets/icons/mobile/google.svg";
import { describeError } from "../../enrollment/diagnostics";
import type { OAuthProvider } from "../../enrollment/adapter";
import { recoveryGroupInput } from "../../enrollment/recovery-group";
import type { Onboarding } from "./Onboarding";
import { Button, Icon, ink, Spinner } from "../kit";
import { Actions, DialogTitle, ErrorText, LogoTile, SecretField } from "./parts";

const below = (marginTop: number) => ({ marginTop });
const fieldFocus = () => ({ borderColor: token("focus"), borderWidth: 2 });

function Body(props: { children: JSX.Element; top: number }) {
  return <Text class="text-sm leading-[22px] text-subtitle" style={below(props.top)}>{props.children}</Text>;
}

/** Full-width primary button with crisp embedded spinner while busy. */
export function AuthPrimaryButton(props: {
  testID: string;
  label: string;
  busy?: boolean;
  busyLabel?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const isDisabled = () => !!props.disabled || !!props.busy;
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.busy && props.busyLabel ? props.busyLabel : props.label}
      disabled={isDisabled()}
      accessibilityState={{ disabled: isDisabled() }}
      onPress={() => { if (!isDisabled()) props.onPress(); }}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
      class="h-10 self-stretch flex-row items-center justify-center gap-2 rounded-[10px] bg-primary px-4 hover:bg-primary-hover active:bg-primary-pressed"
      classList={{ "opacity-[.42]": !!props.disabled && !props.busy, "opacity-90": !!props.busy }}
    >
      <If when={props.busy} else={<>
        <Text class="text-[13.5px] font-medium text-primary-foreground">{props.label}</Text>
        <Icon name="chevronRight" size={14} color={ink.onPrimary} />
      </>}>
        <Spinner size={15} color={ink.onPrimary} trackColor="rgba(255,255,255,0.28)" />
        <Text class="text-[13.5px] font-medium text-primary-foreground">{props.busyLabel ?? props.label}</Text>
      </If>
    </View>
  );
}

/** recessed bottom footer band inside the dual-layer auth card. */
export function AuthCardFooter(props: { children: JSX.Element }) {
  return (
    <View class="border-t border-hairline bg-fill-weak px-7 py-3.5">
      {props.children}
    </View>
  );
}

function SocialButton(props: {
  testID: string;
  label: string;
  accessibilityLabel: string;
  provider: OAuthProvider;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      accessibilityState={{ disabled: props.disabled }}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
      class="h-10 flex-1 flex-row items-center justify-center gap-2 rounded-[10px] border border-input bg-surface px-3 hover:bg-fill-weak active:bg-fill"
      classList={{ "opacity-[.45]": props.disabled }}
    >
      <If when={props.provider === "github"} else={
        <Image src={googleIcon} style={{ width: 17, height: 17 }} />
      }>
        <Image src={githubMark} style={{ width: 17, height: 17, tintColor: token("title") }} />
      </If>
      <Text class="text-[13px] font-medium text-title">{props.label}</Text>
    </View>
  );
}

function InlineError(props: { form: Onboarding }) {
  return (
    <If when={props.form.task.error()}>{(code) => (
      <View class="gap-2">
        <ErrorText code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />
        <If when={code() === "local_unreadable"}>
          <Button testID="enrollment-discard-local" label="清除并继续" wide onPress={props.form.discardLocal} />
        </If>
      </View>
    )}</If>
  );
}

export type DesktopSignInMethods = { github?: () => void; google?: () => void; passkey?: () => void };

export function SignInForm(props: {
  form: Onboarding; methods?: DesktopSignInMethods; onLocalMode?: () => void;
  /** The first-run page already shows the brand, why to sign in and a local shortcut. */
  embedded?: boolean;
}) {
  const email = () => props.form.drafts().email;
  const busy = props.form.task.busy;
  const valid = () => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email().trim());
  const submit = () => { if (!busy() && valid()) props.form.sendSignInCode(email().trim()); };
  const passkeyAction = () => props.methods?.passkey ?? (props.form.canSignInWithPasskey ? props.form.signInWithPasskey : undefined);
  const githubAction = () => props.methods?.github ?? (props.form.canSignInWithOAuth && props.form.providers().github ? () => props.form.signInWithOAuth("github") : undefined);
  const googleAction = () => props.methods?.google ?? (props.form.canSignInWithOAuth && props.form.providers().google ? () => props.form.signInWithOAuth("google") : undefined);
  const hasSocial = () => !!(githubAction() || googleAction());
  const hasBothSocial = () => !!(githubAction() && googleAction());
  const hasOtherMethods = () => !!(hasSocial() || (!props.embedded ? passkeyAction() : undefined));

  return (
    <View>
      <View class={props.embedded ? "p-5" : "px-7 pb-6 pt-7"}>
        <If when={!props.embedded}>
          <View class="items-center">
            <LogoTile size={40} />
            <Text class="mt-4 text-[18px] font-semibold leading-6 text-title">登录 Bosun</Text>
            <Text class="mt-1 text-center text-[13px] leading-[18px] text-description">登录或注册，跨设备同步你的工作区</Text>
          </View>
        </If>

        {/* Top Social OAuth Row (signature layout) */}
        <If when={hasOtherMethods()}>
          <View class="gap-2.5" classList={{ "mt-6": !props.embedded }}>
            <If when={hasSocial()}>
              <View class="flex-row gap-2.5">
                <If when={githubAction()}>{(action) => (
                  <SocialButton
                    testID="enrollment-github"
                    provider="github"
                    label={props.embedded && windowSize().width >= 440 ? "GitHub 登录" : hasBothSocial() ? "GitHub" : "使用 GitHub 登录"}
                    accessibilityLabel="使用 GitHub 登录"
                    disabled={busy()}
                    onPress={action()}
                  />
                )}</If>
                <If when={googleAction()}>{(action) => (
                  <SocialButton
                    testID="enrollment-google"
                    provider="google"
                    label={props.embedded && windowSize().width >= 440 ? "Google 登录" : hasBothSocial() ? "Google" : "使用 Google 登录"}
                    accessibilityLabel="使用 Google 登录"
                    disabled={busy()}
                    onPress={action()}
                  />
                )}</If>
              </View>
            </If>
            <If when={!props.embedded ? passkeyAction() : undefined}>{(action) => (
              <View
                role="button"
                testID="enrollment-passkey"
                accessibilityLabel="使用通行密钥登录"
                disabled={busy()}
                accessibilityState={{ disabled: busy() }}
                onPress={() => { if (!busy()) action()(); }}
                focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
                class="h-10 flex-row items-center justify-center gap-2 rounded-[10px] border border-input bg-surface px-3 hover:bg-fill-weak active:bg-fill"
                classList={{ "opacity-[.45]": busy() }}
              >
                <Icon name="key" size={16} color={ink.title} />
                <Text class="text-[13px] font-medium text-title">使用通行密钥登录</Text>
              </View>
            )}</If>
          </View>

          <View class={props.embedded ? "my-3 flex-row items-center gap-2.5" : "my-5 flex-row items-center gap-3"}>
            <View class="h-px flex-1 bg-hairline" />
            <Text class="text-xs text-helper">或使用邮箱</Text>
            <View class="h-px flex-1 bg-hairline" />
          </View>
        </If>

        {/* Email Form */}
        <View class="gap-3.5" style={!props.embedded && !hasOtherMethods() ? below(22) : undefined}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-subtitle">邮箱地址</Text>
            <Input
              testID="enrollment-email"
              accessibilityLabel="邮箱"
              autoFocus
              ref={(input) => input.focus()}
              value={email()}
              onChange={({ value }) => {
                props.form.setDraft("email", value);
                if (props.form.task.error()) props.form.task.error.set(null);
              }}
              onSubmit={submit}
              placeholder="you@example.com"
              autoCorrect={false}
              autoCapitalize="none"
              disabled={busy()}
              focusStyle={fieldFocus()}
              class="h-10 rounded-[10px] border border-input bg-surface px-3 text-sm text-title"
            />
          </View>

          <InlineError form={props.form} />

          <AuthPrimaryButton
            testID="enrollment-submit-sign-in"
            label={props.embedded ? "发送登录验证码" : "继续"}
            busy={busy()}
            busyLabel="正在发送验证码…"
            disabled={!valid()}
            onPress={submit}
          />
        </View>
      </View>

      {/* Recessed footer */}
      <AuthCardFooter>
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <Text class="text-xs leading-4 text-description">{props.embedded ? "也可稍后在「设置 › 账号与设备」登录" : "新邮箱将自动创建账号"}</Text>
          <If when={props.embedded ? passkeyAction() : undefined}>{action => (
            <View testID="enrollment-passkey" role="button" accessibilityLabel="使用通行密钥登录" disabled={busy()}
              focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
              class="h-6 items-center justify-center rounded-md px-1 hover:bg-fill active:bg-fill-medium"
              onPress={() => { if (!busy()) action()(); }}>
              <Text class="whitespace-nowrap text-xs font-medium text-title">使用通行密钥</Text>
            </View>
          )}</If>
          <If when={props.onLocalMode}>{(onLocal) => (
            <View
              role="button"
              testID="enrollment-local-mode"
              accessibilityLabel="先本地使用"
              disabled={busy()}
              onPress={() => { if (!busy()) onLocal()(); }}
              focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
            >
              <Text class="text-xs font-medium text-title">先本地使用</Text>
            </View>
          )}</If>
        </View>
      </AuthCardFooter>
    </View>
  );
}

export function VerificationCode(props: { form: Onboarding; email: string; resendAt: number }) {
  const code = () => props.form.drafts().otp;
  const busy = props.form.task.busy;
  const hasError = () => !!props.form.task.error();
  const now = signal(Date.now());
  const resentNotice = signal(false);
  let resentTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => { clearInterval(timer); clearTimeout(resentTimer); });
  const secondsLeft = () => Math.max(0, Math.ceil((props.resendAt - now()) / 1_000));
  const ready = () => code().trim().length === 6;
  const submit = () => {
    const trimmed = code().trim();
    if (!busy() && trimmed.length === 6) props.form.signIn(trimmed);
  };
  const resend = () => {
    if (busy() || secondsLeft() > 0) return;
    props.form.resendSignInCode();
    resentNotice.set(true);
    clearTimeout(resentTimer);
    resentTimer = setTimeout(() => resentNotice.set(false), 2_000);
  };
  const cellClass = () => {
    const narrow = windowSize().width < 420;
    const border = hasError() ? "border-danger" : "border-input";
    return `${narrow ? "h-11 w-9" : "h-12 w-12 shrink-0"} items-center justify-center rounded-[10px] border ${border} bg-surface font-mono text-[20px] font-semibold text-title focus:border-2 focus:border-focus`;
  };
  return (
    <View>
      <View class="px-7 pb-6 pt-7">
        {/* Centered Header + Editable Email Pill */}
        <View class="items-center">
          <LogoTile size={40} />
          <Text class="mt-4 text-[18px] font-semibold leading-6 text-title">验证你的邮箱</Text>
          <Text class="mt-1 text-center text-[13px] leading-[18px] text-description">请输入发送至以下邮箱的 6 位验证码</Text>
          <View
            role="button"
            testID="enrollment-change-email"
            accessibilityLabel={`修改邮箱 ${props.email}`}
            disabled={busy()}
            onPress={() => { if (!busy()) props.form.changeEmail(); }}
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
            class="mt-3 flex-row items-center gap-1.5 rounded-full border border-hairline bg-fill-weak px-3 py-1 hover:bg-fill"
            classList={{ "opacity-60": busy() }}
          >
            <Text class="text-xs font-medium text-title">{props.email}</Text>
            <Icon name="edit" size={12} color={ink.description} />
          </View>
        </View>

        {/* 6-digit OTP Grid */}
        <View class="mt-6">
          <OtpInput
            testID="enrollment-otp"
            accessibilityLabel="6 位验证码"
            length={6}
            ref={(input) => input.focus()}
            value={code()}
            disabled={busy()}
            class="flex-row"
            groupClass="h-12 flex-1 flex-row items-center justify-between gap-1.5"
            cellClass={cellClass()}
            onChange={({ value }) => {
              props.form.setDraft("otp", value);
              if (props.form.task.error()) props.form.task.error.set(null);
            }}
            onComplete={({ value }) => { if (!busy()) props.form.signIn(value); }}
          />
        </View>

        {/* Inline Error Alert */}
        <If when={props.form.task.error()}>
          <View class="mt-3.5">
            <InlineError form={props.form} />
          </View>
        </If>

        {/* Explicit Full-Width Primary CTA Button (with in-button loading spinner) */}
        <View class="mt-5">
          <AuthPrimaryButton
            testID="enrollment-verify-otp"
            label="验证并登录"
            busy={busy()}
            busyLabel="正在验证并同步…"
            disabled={!ready()}
            onPress={submit}
          />
        </View>

        {/* Dedicated Clean Centered Resend Row */}
        <View class="mt-4 flex-row items-center justify-center gap-1.5">
          <If when={resentNotice()} else={<Text class="text-xs text-description">没收到验证码？</Text>}>
            <Icon name="check" size={13} color={ink.successFg} />
            <Text class="text-xs font-medium text-success-fg">已重新发送</Text>
            <Text class="text-xs text-helper">·</Text>
          </If>
          <View
            role="button"
            testID="enrollment-resend"
            accessibilityLabel="重新发送"
            disabled={busy() || secondsLeft() > 0}
            onPress={resend}
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
          >
            <Text class={`text-xs font-medium ${secondsLeft() > 0 ? "text-helper" : "text-title underline"}`}>
              {secondsLeft() > 0 ? `重新发送 (${secondsLeft()}s)` : "重新发送"}
            </Text>
          </View>
        </View>
      </View>

      {/* Recessed Footer */}
      <AuthCardFooter>
        <View class="items-center">
          <View
            role="button"
            testID="enrollment-back-methods"
            accessibilityLabel="使用其他方式登录"
            disabled={busy()}
            onPress={() => { if (!busy()) props.form.changeEmail(); }}
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
            class="flex-row items-center gap-1"
            classList={{ "opacity-50": busy() }}
          >
            <Icon name="chevronLeft" size={13} color={ink.description} />
            <Text class="text-xs font-medium text-description">使用其他方式登录</Text>
          </View>
        </View>
      </AuthCardFooter>
    </View>
  );
}

export function OAuthWaiting(props: { form: Onboarding; provider: OAuthProvider }) {
  const providerName = () => props.provider === "github" ? "GitHub" : "Google";
  return (
    <View>
      <View class="items-center px-7 pb-6 pt-8">
        <View class="relative h-12 w-12 items-center justify-center rounded-2xl border border-hairline bg-fill-weak">
          <If when={props.provider === "github"} else={
            <Image src={googleIcon} style={{ width: 22, height: 22 }} />
          }>
            <Image src={githubMark} style={{ width: 22, height: 22, tintColor: token("title") }} />
          </If>
        </View>
        <View class="mt-4 flex-row items-center gap-2">
          <Spinner size={15} />
          <Text class="text-[18px] font-semibold leading-6 text-title">{`在浏览器中完成 ${providerName()} 登录`}</Text>
        </View>
        <Text class="mt-1.5 text-center text-[13px] leading-[19px] text-description">
          请在打开的浏览器窗口中确认授权，完成后将自动返回 Bosun 并同步你的工作区。
        </Text>
        <View class="mt-6 self-stretch">
          <Button testID="enrollment-oauth-reopen" label="重新打开浏览器" wide onPress={props.form.reopenOAuth} />
        </View>
      </View>
      <AuthCardFooter>
        <View class="items-center">
          <View
            role="button"
            testID="enrollment-oauth-cancel"
            accessibilityLabel="取消并返回"
            onPress={props.form.cancelOAuth}
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
          >
            <Text class="text-xs font-medium text-description">取消并返回</Text>
          </View>
        </View>
      </AuthCardFooter>
    </View>
  );
}

export function LegacyResetForm(props: { form: Onboarding; email?: string; sponsorOnline: boolean }) {
  const busy = props.form.task.busy;
  return (
    <View>
      <View class="px-7 pb-6 pt-7">
        <View class="items-center">
          <LogoTile size={40} />
          <Text class="mt-4 text-[18px] font-semibold leading-6 text-title">开启自动云端同步</Text>
          <Text class="mt-1.5 text-center text-[13px] leading-[19px] text-description">
            你的旧账号尚未启用自动云同步。可以通过邮箱验证重置同步状态，之后在任意设备登录即可直接进入。
          </Text>
        </View>

        <View class="mt-5 gap-2 rounded-xl border border-hairline bg-fill-weak p-3.5">
          <View class="flex-row items-start gap-2">
            <View class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-title" />
            <Text class="min-w-0 flex-1 text-xs leading-[18px] text-subtitle">
              重置后立即启用云端自动同步，以后在任意设备登录即可直接进入。
            </Text>
          </View>
          <View class="flex-row items-start gap-2">
            <View class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-helper" />
            <Text class="min-w-0 flex-1 text-xs leading-[18px] text-description">
              旧账号中未同步的早期加密对话将无法读取；本机项目与本地草稿不受影响。
            </Text>
          </View>
        </View>

        <If when={props.form.task.error()}>
          <View class="mt-3.5"><InlineError form={props.form} /></View>
        </If>

        <View class="mt-5 gap-2.5">
          <AuthPrimaryButton
            testID="enrollment-legacy-reset-start"
            label="通过邮箱验证重置并同步"
            busy={busy()}
            busyLabel="正在发送验证码…"
            onPress={props.form.startLegacyReset}
          />
          <If when={props.sponsorOnline}>
            <Button testID="enrollment-request-approval" label="改用其他在线设备批准" wide disabled={busy()} onPress={props.form.requestApproval} />
          </If>
        </View>
      </View>

      <AuthCardFooter>
        <View class="items-center">
          <View
            role="button"
            testID="enrollment-back"
            accessibilityLabel="切换其他账号"
            disabled={busy()}
            onPress={() => { if (!busy()) props.form.back(); }}
          >
            <Text class="text-xs font-medium text-description">切换其他账号</Text>
          </View>
        </View>
      </AuthCardFooter>
    </View>
  );
}

export function LegacyResetOtpForm(props: { form: Onboarding; email: string; resendAt: number }) {
  const code = () => props.form.drafts().otp;
  const busy = props.form.task.busy;
  const hasError = () => !!props.form.task.error();
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const secondsLeft = () => Math.max(0, Math.ceil((props.resendAt - now()) / 1_000));
  const ready = () => code().trim().length === 6;
  const submit = () => {
    const trimmed = code().trim();
    if (!busy() && trimmed.length === 6) props.form.confirmLegacyReset(trimmed);
  };
  const cellClass = () => {
    const narrow = windowSize().width < 420;
    const border = hasError() ? "border-danger" : "border-input";
    return `${narrow ? "h-11 w-9" : "h-12 w-12 shrink-0"} items-center justify-center rounded-[10px] border ${border} bg-surface font-mono text-[20px] font-semibold text-title focus:border-2 focus:border-focus`;
  };
  return (
    <View>
      <View class="px-7 pb-6 pt-7">
        <View class="items-center">
          <LogoTile size={40} />
          <Text class="mt-4 text-[18px] font-semibold leading-6 text-title">确认重置云端同步</Text>
          <Text class="mt-1 text-center text-[13px] leading-[18px] text-description">{`请输入发送至 ${props.email} 的 6 位确认码`}</Text>
        </View>

        <View class="mt-6">
          <OtpInput
            testID="enrollment-reset-otp"
            accessibilityLabel="6 位确认码"
            length={6}
            ref={(input) => input.focus()}
            value={code()}
            disabled={busy()}
            class="flex-row"
            groupClass="h-12 flex-1 flex-row items-center justify-between gap-1.5"
            cellClass={cellClass()}
            onChange={({ value }) => {
              props.form.setDraft("otp", value);
              if (props.form.task.error()) props.form.task.error.set(null);
            }}
            onComplete={({ value }) => { if (!busy()) props.form.confirmLegacyReset(value); }}
          />
        </View>

        <If when={props.form.task.error()}>
          <View class="mt-3.5"><InlineError form={props.form} /></View>
        </If>

        <View class="mt-5">
          <AuthPrimaryButton
            testID="enrollment-legacy-reset-confirm"
            label="确认重置并立即进入"
            busy={busy()}
            busyLabel="正在重置并同步…"
            disabled={!ready()}
            onPress={submit}
          />
        </View>

        <View class="mt-4 flex-row items-center justify-center gap-1.5">
          <Text class="text-xs text-description">没收到验证码？</Text>
          <View
            role="button"
            testID="enrollment-reset-resend"
            accessibilityLabel="重新发送"
            disabled={busy() || secondsLeft() > 0}
            onPress={props.form.resendLegacyResetCode}
          >
            <Text class={`text-xs font-medium ${secondsLeft() > 0 ? "text-helper" : "text-title underline"}`}>
              {secondsLeft() > 0 ? `重新发送 (${secondsLeft()}s)` : "重新发送"}
            </Text>
          </View>
        </View>
      </View>

      <AuthCardFooter>
        <View class="items-center">
          <View role="button" testID="enrollment-back" accessibilityLabel="返回上一步" disabled={busy()} onPress={() => { if (!busy()) props.form.back(); }}>
            <Text class="text-xs font-medium text-description">返回上一步</Text>
          </View>
        </View>
      </AuthCardFooter>
    </View>
  );
}

// ---- Legacy compatibility panels (kept exported for existing settings/unit tests; never shown in normal login) ----

const failureText = {
  copy: "无法复制到剪贴板，请改用保存为文件。",
  save: "无法保存文件，请换个位置或改用复制。",
  print: "无法打印，请改用复制或保存为文件。",
} as const;
const printSkippedText = "没有打印。没有出现打印面板时，请改用保存为文件。";

export function SaveRecovery(props: { form: Onboarding; groups: readonly string[]; exporting: (busy: boolean) => void }) {
  return <RecoveryCodePanel groups={props.groups} exporting={props.exporting} saved={props.form.saved} confirm={props.form.confirmSaved} />;
}

export function RecoveryCodePanel(props: {
  groups: readonly string[];
  exporting?: (busy: boolean) => void;
  saved: { (): boolean; set(value: boolean): void };
  confirm: () => void;
  busy?: boolean;
  hideTitle?: boolean;
  extra?: JSX.Element;
  confirmDisabled?: boolean;
}) {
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
  const groups = () => props.form.challengeGroups();
  const third = () => props.form.drafts().third;
  const sixth = () => props.form.drafts().sixth;
  const fieldOf = (index: number) => index === 0 ? "third" as const : "sixth" as const;
  const groupNumberOf = (field: "third" | "sixth") => field === "third" ? groups()[0] : groups()[1];
  const composing = signal<"third" | "sixth" | null>(null);
  const clean = (field: "third" | "sixth") => {
    const value = props.form.drafts()[field];
    const next = recoveryGroupInput(value, groupNumberOf(field));
    if (next !== value) props.form.setDraft(field, next);
    return next;
  };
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
            <Input testID={`recovery-group-${groups()[slot()]}`} accessibilityLabel={`第 ${groups()[slot()]} 组`}
              value={slot() === 0 ? third() : sixth()} autoFocus={slot() === 0}
              onChange={({ value }) => edit(fieldOf(slot()), value)}
              onCompositionChange={({ composing: active }) => compose(fieldOf(slot()), active)}
              onSubmit={submit} keyboardType="url" autoCorrect={false} autoCapitalize="none" autoComplete="off"
              disabled={props.form.task.busy()}
              focusStyle={fieldFocus()}
              class="h-10 rounded-[10px] border border-input bg-surface px-3 font-mono text-sm text-title" />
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
