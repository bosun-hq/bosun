// The iPhone's sign-in gate: the view of the desktop's `onboarding()` flow as full-screen pages (Mobile-Account-Flow 1 and 2, and the
// steps of Desktop-Onboarding and Desktop-Join-Approval the phone board does not draw). It takes the same adapter and the same `render`
// as `EnrollmentGate`; what differs is only what is drawn. There is no dismissable sign-in dialog and no signed-out workspace:
// on the phone the account is the way in.
import { effect, signal, Storage, View, type JSX } from "nsh";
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

const FIRST_RUN_KEY = "bosun.mobile.onboarding.v1";
type Flow = ReturnType<typeof onboarding>;

/** Keep this decision alive above the signed-in and cached branches. In particular, signing
 * out on a phone upgraded with an existing account must go straight to sign-in. */
function mobileIntro(flow: Flow) {
  const stage = signal<"checking" | "tour" | "regular">("checking");
  const remember = () => { void Storage.setItem(FIRST_RUN_KEY, "done").catch(() => {}); };
  effect(() => {
    const state = stage();
    if (state === "regular") return;
    const kind = flow.screen().kind;
    if (kind === "loading") return;
    if (kind !== "welcome" && kind !== "email") {
      if (state === "checking" && (kind === "verified" || kind === "cached")) remember();
      stage.set("regular");
      return;
    }
    // Resume sets the destination before publishing its error. Never hide a repair action
    // behind the tour or mount an autofocused email field while the decision is pending.
    if (state !== "checking" || flow.task.busy()) return;
    if (flow.task.error()) {
      stage.set("regular");
      return;
    }
    let active = true;
    void Storage.getItem(FIRST_RUN_KEY).then(value => {
      if (active) stage.set(value === "done" ? "regular" : "tour");
    }, () => { if (active) stage.set("regular"); });
    return () => { active = false; };
  });
  return { stage, remember };
}

function MobileAccountPages(props: { flow: Flow; intro: ReturnType<typeof mobileIntro>; relay?: MobileRelay; methods?: SignInMethods }) {
  const { flow, intro } = props;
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
      <If when={kind() === "loading" || intro.stage() === "checking"}>
        <View testID="enrollment-splash" class="flex-1 items-center justify-center gap-[13px]">
          <LogoTile />
          <Spinner size={18} />
        </View>
      </If>
      <If when={(kind() === "welcome" || kind() === "email") && intro.stage() !== "checking"}>
        <SignInPage form={flow} email={kind() === "email"} tour={intro.stage() === "tour" ? intro.remember : undefined} relay={props.relay} methods={props.methods} />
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
  const intro = mobileIntro(flow);
  const screen = flow.screen;
  const verified = () => { const s = screen(); return s.kind === "verified" ? s : null; };
  const cached = () => { const s = screen(); return s.kind === "cached" ? s : null; };
  return (
    <If when={verified()} else={
      <If when={cached()} else={<MobileAccountPages flow={flow} intro={intro} relay={props.relay} methods={props.methods} />}>
        {(s) => props.renderCached?.(s().source)}
      </If>
    }>{(current) => props.render(current().account, current().offerLocalMachine, flow.signOut)}</If>
  );
}
