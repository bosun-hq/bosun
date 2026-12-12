import { Scroll, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Dialog } from "nsh/base";
import type { DataSource } from "../../data/source";
import type { SignOutOptions } from "../../enrollment/account";
import type { VerifiedEnrollment } from "../../enrollment/adapter";
import type { LocalOnlySession } from "../../enrollment/local-mode";
import { onboarding } from "../../enrollment/onboarding";
import { closeGuard, DiscardConfirm } from "../closeGuard";
import { guardedDialog } from "../closePolicy";
import { Button, Icon, IconButton, ink, Spinner } from "../kit";
import { Actions, Body, DialogTitle, ErrorText, LogoTile, recoveryWarning, SasCode, SasExpiry } from "./parts";
import {
  AuthPrimaryButton, ConfirmRecovery, type DesktopSignInMethods, LegacyResetForm, LegacyResetOtpForm,
  OAuthWaiting, RecoveryForm, SaveRecovery, SignInForm, VerificationCode,
} from "./OnboardingForms";

export type Onboarding = ReturnType<typeof onboarding>;

function ChooseRow(props: { id: string; label: string; detail?: string; last?: boolean; disabled: boolean; onPress: () => void }) {
  return (
    <View role="button" testID={props.id} accessibilityLabel={props.label}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      class={`min-h-[56px] flex-row items-center gap-3 px-1 py-2 ${props.last ? "" : "border-b border-hairline"}`}>
      <View class="min-w-0 flex-1">
        <Text class="text-sm font-medium text-title">{props.label}</Text>
        <If when={props.detail}><Text class="text-xs leading-4 text-description">{props.detail}</Text></If>
      </View>
      <Icon name="chevronRight" size={14} color={ink.helper} />
    </View>
  );
}

const DIALOG_HEIGHTS: Record<string, number> = {
  welcome: 290,
  email: 430,
  otp: 400,
  oauth: 340,
  legacy_reset: 420,
  legacy_reset_otp: 400,
  save: 380,
  confirm: 240,
  choose: 330,
  recovery: 360,
  waiting: 280,
  compare: 340,
};

/** Full-bleed dual-layer Clerk screens manage their own padding & inline error alerts. */
const CLERK_CARD_SCREENS = new Set(["email", "otp", "oauth", "legacy_reset", "legacy_reset_otp"]);

function SignInDialog(props: {
  flow: Onboarding;
  busy: () => boolean;
  exporting: (on: boolean) => void;
  guard: ReturnType<typeof closeGuard>;
  methods?: DesktopSignInMethods;
  hasLocalWorkspace?: boolean;
}) {
  const { flow, busy, guard } = props;
  const screen = flow.screen;
  const save = () => { const s = screen(); return s.kind === "save" ? s : null; };
  const otp = () => { const s = screen(); return s.kind === "otp" ? s : null; };
  const oauth = () => { const s = screen(); return s.kind === "oauth" ? s : null; };
  const legacyReset = () => { const s = screen(); return s.kind === "legacy_reset" ? s : null; };
  const legacyResetOtp = () => { const s = screen(); return s.kind === "legacy_reset_otp" ? s : null; };
  const choose = () => { const s = screen(); return s.kind === "choose" ? s : null; };
  const compare = () => { const s = screen(); return s.kind === "compare" ? s : null; };
  const isClerkCard = () => CLERK_CARD_SCREENS.has(screen().kind);
  const dialogW = () => Math.min(400, windowSize().width - 32);
  const maxH = () => Math.max(260, windowSize().height - 64);
  const estH = () => Math.min(DIALOG_HEIGHTS[screen().kind] ?? 360, maxH());
  return (
    <Dialog open testID="sign-in-dialog" accessibilityLabel="登录 Bosun" animation="fade"
      {...guardedDialog}
      backdropTestID="sign-in-backdrop" backdropStyle={{ backgroundColor: token("overlay") }}
      style={{
        boxShadow: "0 20px 44px -12px rgba(22,22,22,.16), 0 4px 12px -2px rgba(22,22,22,.06), 0 0 0 1px rgba(73,21,0,.08)",
        width: dialogW(),
        maxHeight: maxH(),
        marginLeft: Math.max(16, (windowSize().width - dialogW()) / 2),
        marginTop: Math.max(32, (windowSize().height - estH()) / 2),
      }}
      class="overflow-hidden rounded-2xl border border-hairline bg-surface">
      <If when={guard.confirming()} else={<>
        <Scroll class="min-h-0 shrink" contentClass={isClerkCard() ? "" : "gap-4 p-6"}>
          <If when={screen().kind === "welcome"}>
            <View class="items-center pt-2">
              <LogoTile size={40} />
              <Text class="mt-4 text-[18px] font-semibold leading-6 text-title">登录 Bosun</Text>
              <Text class="mt-1 text-center text-[13px] leading-[18px] text-description">登录以跨设备同步你的工作区</Text>
            </View>
            <View class="pt-2">
              <AuthPrimaryButton
                testID="enrollment-sign-in"
                label="登录"
                busy={busy()}
                busyLabel="正在登录…"
                onPress={() => flow.signIn()}
              />
            </View>
          </If>
          <If when={screen().kind === "email"}>
            <SignInForm
              form={flow}
              {...(props.methods && { methods: props.methods })}
              {...(props.hasLocalWorkspace && { onLocalMode: () => guard.request("button") })}
            />
          </If>
          <If when={otp()}>{(s) => <VerificationCode form={flow} email={s().email} resendAt={s().resendAt} />}</If>
          <If when={oauth()}>{(s) => <OAuthWaiting form={flow} provider={s().provider} />}</If>
          <If when={legacyReset()}>{(s) => <LegacyResetForm form={flow} {...(s().email ? { email: s().email } : {})} sponsorOnline={s().sponsorOnline} />}</If>
          <If when={legacyResetOtp()}>{(s) => <LegacyResetOtpForm form={flow} email={s().email} resendAt={s().resendAt} />}</If>
          <If when={save()}>{(s) => <SaveRecovery form={flow} groups={s().groups} exporting={props.exporting} />}</If>
          <If when={screen().kind === "confirm"}><ConfirmRecovery form={flow} /></If>
          <If when={choose()}>{(s) => <>
            <DialogTitle>加入已有账号</DialogTitle>
            <Body>在已登录的设备上批准即可同步这台设备。</Body>
            <If when={!s().sponsorOnline && !flow.canResetSync()}><Body>{`当前没有在线的可信设备。${recoveryWarning}`}</Body></If>
            <View>
              <ChooseRow id={s().sponsorOnline ? "enrollment-request-approval" : "enrollment-find-sponsor"} disabled={busy()} onPress={flow.requestApproval}
                label={s().sponsorOnline ? "在已有设备上批准（推荐）" : "重新查找可信设备"} />
              <If when={flow.canResetSync()} else={
                <ChooseRow id="enrollment-open-recovery" disabled={busy()} onPress={flow.openRecovery}
                  label="使用恢复码" detail="已有设备都用不了时使用" last />
              }>
                <ChooseRow id="enrollment-open-legacy-reset" disabled={busy()} onPress={flow.openLegacyReset}
                  label="通过邮箱验证重置同步" detail="开启云端自动同步，无需旧设备" last />
              </If>
            </View>
            <View class="items-center"><Button label="使用其他账号" variant="tertiary" onPress={flow.back} disabled={busy()} /></View>
          </>}</If>
          <If when={screen().kind === "recovery"}>
            <DialogTitle>{flow.hasPassphraseVault() ? "恢复账号" : "使用恢复码加入"}</DialogTitle>
            <If when={!flow.hasPassphraseVault()}><Body>{recoveryWarning}</Body></If>
            <RecoveryForm form={flow} />
          </If>
          <If when={screen().kind === "waiting"}>
            <DialogTitle>在另一台设备上确认</DialogTitle>
            <Body>已向你的其他设备发送确认请求，在手机或电脑上打开 Bosun 即可批准。</Body>
            <Actions>
              <If when={flow.canResetSync()} else={
                <Button testID="enrollment-waiting-recovery" label="改用恢复口令或恢复码" variant="tertiary" onPress={flow.openRecovery} />
              }>
                <Button testID="enrollment-waiting-reset" label="通过邮箱重置同步" variant="tertiary" onPress={flow.openLegacyReset} />
              </If>
              <Button testID="enrollment-back" label="取消请求" onPress={flow.back} />
            </Actions>
          </If>
          <If when={compare()}>{(s) => <>
            <DialogTitle>{s().autoCompleting ? "在另一台设备上确认" : "在你的其他设备上批准"}</DialogTitle>
            <Body>{s().autoCompleting ? "在已登录的 Bosun 中选择这组数字，确认后这里会自动进入。" : "核对下面的数字，一致后在两台设备上确认。"}</Body>
            <SasCode code={s().sas} /><SasExpiry expiresAt={s().expiresAt} />
            <If when={s().autoCompleting} else={
              <Actions>
                <Button testID="enrollment-cancel-approval" label="取消请求" variant="tertiary" onPress={flow.back} />
                <Button testID="enrollment-sas-mismatch" label="数字不同" onPress={() => flow.compare(false)} disabled={busy()} />
                <Button testID="enrollment-sas-match" label={busy() ? "等待批准…" : "数字相同"} variant="primary" onPress={() => flow.compare(true)} disabled={busy()} />
              </Actions>
            }>
              <Actions>
                <If when={flow.canResetSync()} else={
                  <Button testID="enrollment-compare-recovery" label="改用恢复口令或恢复码" variant="tertiary" onPress={flow.openRecovery} />
                }>
                  <Button testID="enrollment-compare-reset" label="通过邮箱重置同步" variant="tertiary" onPress={flow.openLegacyReset} />
                </If>
                <Button testID="enrollment-cancel-approval" label="取消请求" onPress={flow.back} />
              </Actions>
            </If>
          </>}</If>
          <If when={!isClerkCard() && flow.task.error()}>
            <ErrorText code={flow.task.error()!} afterMs={flow.task.retryAfter()} host={flow.task.host()} />
          </If>
          <If when={!isClerkCard() && flow.task.error() === "local_unreadable"}>
            <Button testID="enrollment-discard-local" label="清除并继续" onPress={flow.discardLocal} />
          </If>
        </Scroll>
        {/* Last, so nothing later in the dialog is drawn over it. */}
        <View class="absolute right-3 top-3">
          <IconButton testID="sign-in-close" icon="x" label="关闭" disabled={busy()} onPress={() => guard.request("button")} />
        </View>
      </>}><View class="p-6"><DiscardConfirm guard={guard} title="放弃登录?" /></View></If>
    </Dialog>
  );
}

export function EnrollmentGate(props: {
  flow: Onboarding;
  methods?: DesktopSignInMethods;
  /** Desktop signed-out local workspace: opens immediately with 0 clicks and no login prompt (P3.A.1 & P3.A.4). */
  renderLocal?: (session: () => LocalOnlySession | null, signIn: () => void) => JSX.Element;
  renderCached?: (source: DataSource) => JSX.Element;
  render: (account: VerifiedEnrollment, signOut: (options?: SignOutOptions) => Promise<void>) => JSX.Element;
}) {
  const hasLocalWorkspace = !!props.renderLocal;
  const { flow } = props;
  const screen = flow.screen;
  const exporting = signal(false);
  const busy = () => flow.task.busy() || exporting();
  const guard = closeGuard({
    dirty: flow.dirty,
    busy,
    active: () => flow.dialogOpen() && screen().kind !== "loading" && screen().kind !== "verified" && screen().kind !== "cached",
    resetOn: () => [screen().kind, flow.dialogOpen()],
    close: flow.dismiss,
  });
  const verified = () => { const s = screen(); return s.kind === "verified" ? s : null; };
  const cached = () => { const s = screen(); return s.kind === "cached" ? s : null; };
  return (
    <If when={verified()} else={
      <If when={cached()} else={
        <If when={screen().kind === "loading" && !hasLocalWorkspace} else={
          <View testID="enrollment-gate" class="flex-1">
            <If when={props.renderLocal} else={
              <View testID="enrollment-signed-out" class="flex-1 items-center justify-center gap-4 bg-background">
                <LogoTile size={56} />
                <Text class="text-sm text-description">登录以同步到其他设备</Text>
                <Button testID="reopen-sign-in" label="登录" variant="primary" onPress={flow.reopen} />
              </View>
            }>
              {(renderLocal) => renderLocal()(() => flow.localSession(), flow.reopen)}
            </If>
            <If when={flow.dialogOpen() && screen().kind !== "loading"}>
              <SignInDialog
                flow={flow}
                busy={busy}
                exporting={exporting.set}
                guard={guard}
                hasLocalWorkspace={hasLocalWorkspace}
                {...(props.methods && { methods: props.methods })}
              />
            </If>
          </View>
        }>
          <View testID="enrollment-splash" class="flex-1 items-center justify-center gap-[13px] bg-background">
            <LogoTile size={56} />
            <Spinner size={18} />
          </View>
        </If>
      }>{(s) => props.renderCached?.(s().source)}</If>
    }>{(current) => props.render(current().account, flow.signOut)}</If>
  );
}
