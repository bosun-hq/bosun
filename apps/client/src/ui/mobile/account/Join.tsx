import { EmailReset } from "../../enrollment/EmailReset";
// A new phone joining an account that already has devices (Desktop-Join-Approval 1, 2, 5, 6) as full-screen pages: choose how
// to get the session keys, wait for a trusted device, compare the six digits, or use the recovery code.
import { cleanup, signal, Text, View } from "nsh";
import { OtpInput } from "nsh/base";
import { recoveryWarning } from "../../enrollment/parts";
import type { OAuthProvider } from "../../../enrollment/adapter";
import type { onboarding } from "../../../enrollment/onboarding";
import { ink, Spinner } from "../../kit";
import { Divider, Group, GroupRow, HeaderButton } from "../kit";
import { secondsUntil } from "./model";
import { AccountPage, BigDigits, Countdown, DigitsCard, ErrorCard, Field, Half, Lead, PageTitle, TextButton, WarningCard, Wide } from "./parts";

type Flow = ReturnType<typeof onboarding>;

function Choice(props: { testID: string; title: string; detail?: string; onPress: () => void; disabled?: boolean }) {
  return (
    <GroupRow testID={props.testID} label={props.title} tall onPress={() => { if (!props.disabled) props.onPress(); }}>
      <View class="min-w-0 flex-1">
        <Text class="text-[17px] text-title">{props.title}</Text>
        <If when={props.detail}>{(detail) => <Text class="text-[13px] leading-[18px] text-description">{detail()}</Text>}</If>
      </View>
    </GroupRow>
  );
}

/** 加入已有账号: a trusted device approves (recommended) or the recovery code is used. Without a trusted device online, the code leads. */
export function ChoosePage(props: { form: Flow; sponsorOnline: boolean }) {
  const busy = props.form.task.busy;
  const approve = (
    <Choice testID="enrollment-request-approval" disabled={busy()}
      title={props.sponsorOnline ? "在已有设备上批准（推荐）" : "重新查找可信设备"} onPress={props.form.requestApproval} />
  );
  const recover = <Choice testID="enrollment-open-recovery" title="使用恢复码" detail="已有设备都用不了时使用" disabled={busy()} onPress={props.form.openRecovery} />;
  return (
    <AccountPage testID="account-join">
      <View class="gap-3.5">
        <PageTitle>加入已有账号</PageTitle>
        <Lead>{props.sponsorOnline ? "使用在线的可信设备批准这次登录，或使用你的恢复码。" : "当前没有在线的可信设备。你可以使用恢复码加入。"}</Lead>
        <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <Group>
          <If when={props.sponsorOnline} else={<>{recover}<Divider />{approve}</>}>{approve}<Divider />{recover}</If>
        </Group>
        <WarningCard>{recoveryWarning}</WarningCard>
        <TextButton testID="enrollment-back" label="返回登录" disabled={busy()} onPress={props.form.back} />
      </View>
    </AccountPage>
  );
}

/** 使用恢复码加入: one masked field the code is typed or pasted into; the flow keeps it until the account opens. */
export function RecoveryInputPage(props: { form: Flow }) {
  // Kept by the flow until the account opens, so a wrong code can be corrected instead of typed again.
  const usePassphrase = signal(props.form.hasPassphraseVault());
  const passphrase = signal("");
  const value = () => props.form.drafts().recovery;
  const shown = signal(false);
  const busy = props.form.task.busy;
  const submit = () => {
    if (busy()) return;
    if (usePassphrase() && props.form.hasPassphraseVault()) {
      if (!passphrase().trim()) return;
      props.form.recoverWithPassphrase(passphrase().trim());
      return;
    }
    if (!value().trim()) return;
    props.form.recover(value().trim());
  };
  return (
    <AccountPage testID="account-recovery-input">
      <View class="gap-3.5">
        <PageTitle>{usePassphrase() && props.form.hasPassphraseVault() ? "输入恢复口令" : "使用恢复码加入"}</PageTitle>
        <If when={!(usePassphrase() && props.form.hasPassphraseVault())}><Lead>{recoveryWarning}</Lead></If>
        <If when={usePassphrase() && props.form.hasPassphraseVault()} else={
          <Field testID="recovery-input" label="恢复码" value={value()} onChange={(next) => props.form.setDraft("recovery", next)} onSubmit={submit} autoFocus mono capitalize="characters"
            masked={!shown()} disabled={busy()}
            trailing={<HeaderButton icon={shown() ? "eyeOff" : "eye"} label={shown() ? "隐藏恢复码" : "显示恢复码"} testID="recovery-input-toggle" onPress={() => shown.set(!shown())} />} />
        }>
          <Field testID="recovery-passphrase-input" label="恢复口令" value={passphrase()} onChange={passphrase.set} onSubmit={submit} autoFocus
            masked={!shown()} disabled={busy()}
            trailing={<HeaderButton icon={shown() ? "eyeOff" : "eye"} label={shown() ? "隐藏口令" : "显示口令"} testID="recovery-input-toggle" onPress={() => shown.set(!shown())} />} />
        </If>
    <EmailReset form={props.form} />
        <If when={props.form.hasPassphraseVault()}>
          <TextButton testID="recovery-mode-toggle" label={usePassphrase() ? "改用 32 位恢复码" : "改用恢复口令"} disabled={busy()}
            onPress={() => { props.form.task.error.set(null); usePassphrase.set(!usePassphrase()); }} />
        </If>
        <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <View class="flex-row gap-2.5">
          <Half testID="enrollment-back" label="返回" onPress={props.form.back} disabled={busy()} />
          <Half testID="enrollment-confirm-secret" label={usePassphrase() && props.form.hasPassphraseVault() ? "解锁账号" : "恢复账号"} primary onPress={submit}
            disabled={busy() || (usePassphrase() && props.form.hasPassphraseVault() ? !passphrase().trim() : !value().trim())} />
        </View>
      </View>
    </AccountPage>
  );
}

/** 等待可信设备响应: the request is out; nothing to do here but wait or cancel. */
export function WaitingPage(props: { form: Flow }) {
  return (
    <AccountPage testID="account-waiting" center>
      <View class="items-center gap-3.5 pt-[76px]">
        <Spinner size={22} />
        <Text role="header" class="text-[22px] font-semibold leading-7 text-title">在另一台设备上确认</Text>
        <Text class="max-w-[300px] text-center text-[15px] leading-[21px] text-subtitle">已向你的其他设备发送确认请求，在手机或电脑上打开 Bosun 即可批准。</Text>
        <If when={props.form.canResetSync()} else={
          <TextButton testID="enrollment-waiting-recovery" label="改用恢复口令或恢复码" onPress={props.form.openRecovery} />
        }>
          <TextButton testID="enrollment-waiting-reset" label="通过邮箱验证重置同步" onPress={props.form.openLegacyReset} />
        </If>
        <TextButton testID="enrollment-back" label="取消请求" onPress={props.form.back} />
      </View>
    </AccountPage>
  );
}

export function OAuthWaitingPage(props: { form: Flow; provider: OAuthProvider }) {
  const name = () => props.provider === "github" ? "GitHub" : "Google";
  return (
    <AccountPage testID="account-oauth-waiting" center>
      <View class="items-center gap-4 pt-[84px]">
        <Spinner size={24} />
        <Text role="header" class="text-[22px] font-semibold leading-7 text-title">{`在浏览器中完成 ${name()} 登录`}</Text>
        <Text class="max-w-[300px] text-center text-[15px] leading-[21px] text-subtitle">请在打开的浏览器窗口中授权，完成后将自动返回 Bosun。</Text>
        <View class="mt-2 w-full gap-2.5">
          <Wide testID="enrollment-oauth-reopen" label="重新打开浏览器" onPress={props.form.reopenOAuth} />
          <TextButton testID="enrollment-oauth-cancel" label="取消并返回" onPress={props.form.cancelOAuth} />
        </View>
      </View>
    </AccountPage>
  );
}

export function LegacyResetPage(props: { form: Flow; email?: string; sponsorOnline: boolean }) {
  const busy = props.form.task.busy;
  return (
    <AccountPage testID="account-legacy-reset">
      <View class="gap-4">
        <PageTitle>开启自动云端同步</PageTitle>
        <Lead>你的旧账号尚未启用自动云同步。通过邮箱验证重置后，之后在任意设备登录即可自动同步。</Lead>
        <WarningCard>重置后，旧账号中未同步的早期加密对话将无法读取；本机本地草稿不受影响。</WarningCard>
        <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <Wide testID="enrollment-legacy-reset-start" label={busy() ? "正在发送验证码…" : "通过邮箱验证重置并同步"} primary disabled={busy()} onPress={props.form.startLegacyReset} />
        <If when={props.sponsorOnline}>
          <Wide testID="enrollment-request-approval" label="改用其他在线设备批准" disabled={busy()} onPress={props.form.requestApproval} />
        </If>
        <TextButton testID="enrollment-back" label="切换其他账号" disabled={busy()} onPress={props.form.back} />
      </View>
    </AccountPage>
  );
}

export function LegacyResetOtpPage(props: { form: Flow; email: string; resendAt: number }) {
  const code = () => props.form.drafts().otp;
  const busy = props.form.task.busy;
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const left = () => secondsUntil(props.resendAt, now());
  const ready = () => code().trim().length === 6;
  const submit = () => {
    const trimmed = code().trim();
    if (!busy() && trimmed.length === 6) props.form.confirmLegacyReset(trimmed);
  };
  return (
    <AccountPage testID="account-legacy-reset-otp" header={
      <View class="h-[52px] flex-row items-center px-2">
        <HeaderButton icon="chevronLeft" label="返回" testID="enrollment-back" disabled={busy()} onPress={props.form.back} />
      </View>
    }>
      <View class="gap-4">
        <PageTitle>确认重置云端同步</PageTitle>
        <Lead>{`请输入发送至 ${props.email} 的 6 位确认码。`}</Lead>
        <OtpInput testID="enrollment-reset-otp" accessibilityLabel="6 位确认码" length={6}
          ref={(input) => input.focus()} value={code()} disabled={busy()}
          class="flex-row" groupClass="h-14 flex-1 flex-row items-center justify-between gap-1.5"
          cellClass={`h-14 flex-1 items-center justify-center rounded-[10px] border ${props.form.task.error() ? "border-danger" : "border-input"} bg-surface font-mono text-[22px] font-semibold text-title focus:border-2 focus:border-focus`}
          onChange={({ value }) => { props.form.setDraft("otp", value); if (props.form.task.error()) props.form.task.error.set(null); }}
          onComplete={({ value }) => { if (!busy()) props.form.confirmLegacyReset(value); }} />
        <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <Wide testID="enrollment-legacy-reset-confirm" label={busy() ? "正在重置并同步…" : "确认重置并立即进入"} primary disabled={busy() || !ready()} onPress={submit}
          leading={busy() ? <Spinner size={16} color={ink.onPrimary} trackColor="rgba(255,255,255,0.28)" /> : undefined} />
        <View class="flex-row items-center justify-center gap-1">
          <Text class="text-[13px] text-description">没收到验证码？</Text>
          <TextButton testID="enrollment-reset-resend" label={left() ? `重新发送 (${left()}s)` : "重新发送"} disabled={busy() || left() > 0} onPress={props.form.resendLegacyResetCode} />
        </View>
      </View>
    </AccountPage>
  );
}

/** 对比 6 位验证码: the same six digits as the trusted device shows. Equal digits go on to approval; different ones end the request. */
export function ComparePage(props: { form: Flow; sas: string; expiresAt: number; autoCompleting?: boolean }) {
  const busy = props.form.task.busy;
  return (
    <AccountPage testID="account-compare">
      <View class="gap-3.5">
        <PageTitle>{props.autoCompleting ? "在另一台设备上确认" : "对比 6 位验证码"}</PageTitle>
        <Lead>{props.autoCompleting ? "在已登录的 Bosun 中选择这组数字，确认后这里会自动进入。" : "确认可信设备显示的 6 位数字与此处完全相同，然后在两台设备上确认。"}</Lead>
        <DigitsCard>
          <BigDigits sas={props.sas} testID="enrollment-sas" />
          <Countdown deadline={props.expiresAt} testID="enrollment-sas-expiry" />
        </DigitsCard>
        <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <If when={props.autoCompleting} else={
          <View class="flex-row gap-2.5">
            <Half testID="enrollment-sas-mismatch" label="数字不同" onPress={() => props.form.compare(false)} disabled={busy()} />
            <Half testID="enrollment-sas-match" label={busy() ? "等待批准…" : "数字相同"} primary onPress={() => props.form.compare(true)} disabled={busy()} />
          </View>
        }>
          <If when={props.form.canResetSync()} else={
            <TextButton testID="enrollment-compare-recovery" label="改用恢复口令或恢复码" onPress={props.form.openRecovery} />
          }>
            <TextButton testID="enrollment-compare-reset" label="通过邮箱验证重置同步" onPress={props.form.openLegacyReset} />
          </If>
        </If>
        <TextButton testID="enrollment-cancel-approval" label="取消请求" onPress={props.form.back} />
      </View>
    </AccountPage>
  );
}
