// The iPhone's sign-in gate: the view of the desktop's `onboarding()` flow as full-screen pages (Mobile-Account-Flow 1 and 2, and the
// steps of Desktop-Onboarding and Desktop-Join-Approval the phone board does not draw). It takes the same adapter and the same `render`
// as `EnrollmentGate`; what differs is only what is drawn. There is no dismissable sign-in dialog and no signed-out workspace:
// on the phone the account is the way in.
import { View, type JSX } from "nsh";
import type { DataSource } from "../../data/source";
import type { SignOutOptions } from "../../enrollment/account";
import type { EnrollmentAdapter, VerifiedEnrollment } from "../../enrollment/adapter";
import { onboarding } from "../../enrollment/onboarding";
import { Spinner } from "../kit";
import { ChoosePage, ComparePage, LegacyResetOtpPage, LegacyResetPage, OAuthWaitingPage, RecoveryInputPage, WaitingPage } from "./account/Join";
import { ConfirmRecoveryPage, RecoveryPage } from "./account/Recovery";
import { type MobileRelay, SignInPage, type SignInMethods, VerificationPage } from "./account/SignIn";
import { LogoTile } from "./account/parts";

export type { MobileRelay, SignInMethods };

function MobileAccountPages(props: { flow: ReturnType<typeof onboarding>; relay?: MobileRelay; methods?: SignInMethods }) {
  const { flow } = props;
  const screen = flow.screen;
  const otp = () => { const s = screen(); return s.kind === "otp" ? s : null; };
  const oauth = () => { const s = screen(); return s.kind === "oauth" ? s : null; };
  const legacyReset = () => { const s = screen(); return s.kind === "legacy_reset" ? s : null; };
  const legacyResetOtp = () => { const s = screen(); return s.kind === "legacy_reset_otp" ? s : null; };
  const save = () => { const s = screen(); return s.kind === "save" ? s : null; };
  const choose = () => { const s = screen(); return s.kind === "choose" ? s : null; };
  const compare = () => { const s = screen(); return s.kind === "compare" ? s : null; };
  const kind = () => screen().kind;
  return (
    <View testID="mobile-account-gate" class="min-h-0 flex-1 bg-background">
      <If when={kind() === "loading"}>
        <View testID="enrollment-splash" class="flex-1 items-center justify-center gap-[13px]">
          <LogoTile />
          <Spinner size={18} />
        </View>
      </If>
      <If when={kind() === "welcome" || kind() === "email"}>
        <SignInPage form={flow} email={kind() === "email"} relay={props.relay} methods={props.methods} />
      </If>
      <If when={otp()}>{(s) => <VerificationPage form={flow} email={s().email} resendAt={s().resendAt} />}</If>
      <If when={oauth()}>{(s) => <OAuthWaitingPage form={flow} provider={s().provider} />}</If>
      <If when={legacyReset()}>{(s) => <LegacyResetPage form={flow} {...(s().email ? { email: s().email } : {})} sponsorOnline={s().sponsorOnline} />}</If>
      <If when={legacyResetOtp()}>{(s) => <LegacyResetOtpPage form={flow} email={s().email} resendAt={s().resendAt} />}</If>
      <If when={save()}>{(s) => <RecoveryPage form={flow} groups={s().groups} />}</If>
      <If when={kind() === "confirm"}><ConfirmRecoveryPage form={flow} /></If>
      <If when={choose()}>{(s) => <ChoosePage form={flow} sponsorOnline={s().sponsorOnline} />}</If>
      <If when={kind() === "recovery"}><RecoveryInputPage form={flow} /></If>
      <If when={kind() === "waiting"}><WaitingPage form={flow} /></If>
      <If when={compare()}>{(s) => <ComparePage form={flow} sas={s().sas} expiresAt={s().expiresAt} autoCompleting={s().autoCompleting} />}</If>
    </View>
  );
}

export function MobileAccountGate(props: {
  adapter: EnrollmentAdapter;
  render: (account: VerifiedEnrollment, offerLocalMachine: boolean, signOut: (options?: SignOutOptions) => Promise<void>) => JSX.Element;
  renderCached?: (source: DataSource) => JSX.Element;
  relay?: MobileRelay;
  methods?: SignInMethods;
}) {
  const flow = onboarding(props.adapter, { showCached: !!props.renderCached });
  const screen = flow.screen;
  const verified = () => { const s = screen(); return s.kind === "verified" ? s : null; };
  const cached = () => { const s = screen(); return s.kind === "cached" ? s : null; };
  return (
    <If when={verified()} else={
      <If when={cached()} else={<MobileAccountPages flow={flow} relay={props.relay} methods={props.methods} />}>
        {(s) => props.renderCached?.(s().source)}
      </If>
    }>{(current) => props.render(current().account, current().offerLocalMachine, flow.signOut)}</If>
  );
}
