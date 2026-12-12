import { EmailReset } from "../../enrollment/EmailReset";
// A new phone joining an account that already has devices (Desktop-Join-Approval 1, 2, 5, 6) as full-screen pages: choose how
// to get the session keys, wait for a trusted device, compare the six digits, or use the recovery code.
import { signal, Text, View } from "nsh";
import { recoveryWarning } from "../../enrollment/parts";
import type { onboarding } from "../../../enrollment/onboarding";
import { Spinner } from "../../kit";
import { Divider, Group, GroupRow, HeaderButton } from "../kit";
import { AccountPage, BigDigits, Countdown, DigitsCard, ErrorCard, Field, Half, Lead, PageTitle, TextButton, WarningCard } from "./parts";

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
        <TextButton testID="enrollment-waiting-recovery" label="改用恢复口令或恢复码" onPress={props.form.openRecovery} />
        <TextButton testID="enrollment-back" label="取消请求" onPress={props.form.back} />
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
          <TextButton testID="enrollment-compare-recovery" label="改用恢复口令或恢复码" onPress={props.form.openRecovery} />
        </If>
        <TextButton testID="enrollment-cancel-approval" label="取消请求" onPress={props.form.back} />
      </View>
    </AccountPage>
  );
}
