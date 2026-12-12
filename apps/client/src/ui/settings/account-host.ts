// The account settings a verified account gives its host, built in ONE place for the desktop (EnrollmentDesktop.tsx) and the iPhone
// (ui/mobile/account/MobileVerified.tsx): the account page's actions, the relay change and 管理登录方式 (the port from the native account
// client and the recovery rotation). No nsh import, so the same function is what tests run over a real account service.
import type { AccountDetails, SignOutOptions } from "../../enrollment/account";
import { accountLoginMethodsPort, type PasskeyPlatform, type ProductionLoginMethodsPort } from "../../enrollment/login-methods-port";
import { provisioningRelay } from "../../enrollment/provisioning-relay";
import { changeRelay } from "../../enrollment/relay-choice";
import type { SettingsAccount } from "./account-types";
import type { RemovalTracker } from "./removal-model";
import { accountActions, settingsAccount } from "./account-model";

/** How this window changes relay: where the choice is remembered and how the app mounts the new one. */
export type RelaySwitch = {
  check?: Parameters<typeof changeRelay>[0]["check"];
  save(endpoint: string): Promise<void>;
  select(endpoint: string): void;
};

export interface HostAccount {
  /** The account page's data now (the details change while the app runs: call again). */
  settings(): SettingsAccount;
  /** The account is gone or the window closes: cancels what 管理登录方式 has in flight and forgets its session. */
  close(): void;
}

export function hostAccount(details: AccountDetails, host: {
  os: string;
  signOut(options?: SignOutOptions): Promise<void>;
  relay?: RelaySwitch | undefined;
  /** A plain ws:// relay on loopback (development): not on Android. */
  allowInsecureLoopback?: boolean;
  /** Where each device's removal state is kept (owned by the host, so leaving the account page does not drop it). */
  removals?: RemovalTracker;
  /** The platform's WebAuthn, where there is one. The app has none on any platform today, so no host passes it. */
  passkeys?: PasskeyPlatform;
  /** Hides the manual recovery-code section in 登录方式 UI while keeping the port's underlying capabilities intact. */
  hideRecoveryUi?: boolean;
}): HostAccount {
  // Built once per account: the settings object below is rebuilt on every change and must not make a new port (and a new session) each time.
  const basePort: ProductionLoginMethodsPort | undefined = accountLoginMethodsPort(details, host.passkeys ?? details.passkeys);
  const loginMethodsPort: ProductionLoginMethodsPort | undefined = basePort && host.hideRecoveryUi
    ? { ...basePort, hideRecoveryUi: true }
    : basePort;
  const relaySwitch = host.relay;
  return {
    settings: () => ({
      ...settingsAccount({
        profile: details.profile(), roster: details.roster(), os: host.os,
        actions: {
          ...accountActions(details, host.signOut),
          ...(loginMethodsPort && { loginMethodsPort }),
          // Signs this device out, then selects the new relay. Only the relay's public /health is requested.
          ...(relaySwitch && { changeRelay: (entered: string) => changeRelay({
            entered, current: details.relayEndpoint, signOut: host.signOut,
            ...(host.allowInsecureLoopback !== undefined && { allowInsecureLoopback: host.allowInsecureLoopback }),
            check: relaySwitch.check ?? (endpoint => provisioningRelay(endpoint).health(AbortSignal.timeout(15_000))),
            save: relaySwitch.save, select: relaySwitch.select,
          }) }),
        },
      }),
      ...(host.removals && { removals: host.removals }),
      relay: details.relayHost,
    }),
    close: () => loginMethodsPort?.close(),
  };
}
