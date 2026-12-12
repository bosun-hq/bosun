// What a verified account needs on the iPhone besides its data: the sponsor flow that hears other devices ask to join (given to the shell
// through `ApprovalLink`, which opens the approval sheet), and the account facts of the settings pages. It is the phone's counterpart of
// `VerifiedDesktop` in EnrollmentDesktop.tsx and builds the same `SettingsAccount` through the same composition (`hostAccount`); the desktop's account dialogs are not drawn.
import { cleanup, platform, signal, type JSX } from "nsh";
import type { DataSource } from "../../../data/source";
import type { SignOutOptions } from "../../../enrollment/account";
import type { VerifiedEnrollment } from "../../../enrollment/adapter";
import { sponsor } from "../../../enrollment/sponsor";
import type { SettingsAccount } from "../../settings/AccountPage";
import { hostAccount, type RelaySwitch } from "../../settings/account-host";
import { removalTracker } from "../../settings/removal-tracker";
import { ApprovalLink } from "./Approve";

export type { RelaySwitch };

export function MobileVerified(props: {
  account: VerifiedEnrollment;
  signOut: (options?: SignOutOptions) => Promise<void>;
  relay?: RelaySwitch;
  /** The signed-in app over the account's data: `Desktop` in the app (it mounts the iPhone shell on iOS), the shell itself in tests. */
  shell: (props: { source: DataSource; settingsAccount?: SettingsAccount }) => JSX.Element;
}) {
  const details = props.account.details;
  // A device approved from this phone is remembered with the name and platform it announced.
  const flow = sponsor(props.account.pairing, false, (device, label) => { void details?.remember(device, label).catch(() => {}); });
  // The signed device list and the local profile change while the app runs, so the account pages read through this version signal.
  const version = signal(0);
  // The removal state of the account's devices outlives the account page: leaving it and coming back keeps a pending removal or its warning.
  const removals = removalTracker();
  const unsubscribe = details?.subscribe(() => version.update((value) => value + 1));
  cleanup(() => unsubscribe?.());
  // The same composition as the desktop's (src/ui/settings/account-host.ts), here with the phone's platform. The phone has no native
  // WebAuthn module either, so 管理登录方式 offers no passkey action; it never opens a web page.
  const account = details && hostAccount(details, { os: platform.os, signOut: props.signOut, relay: props.relay, removals, allowInsecureLoopback: platform.os !== "android", hideRecoveryUi: true });
  cleanup(() => account?.close());
  const settingsAccount = (): SettingsAccount | undefined => {
    version();
    return account?.settings();
  };
  const Shell = props.shell;
  return (
    <ApprovalLink.Provider value={{ flow }}>
      <Shell source={props.account.source} settingsAccount={settingsAccount()} />
    </ApprovalLink.Provider>
  );
}
