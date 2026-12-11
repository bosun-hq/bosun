// The iPhone's entry over enrollment: the counterpart of `EnrollmentDesktop` that App.tsx mounts when `platform.os === "ios"`:
//   <MobileEnrollment adapter={adapter} endpoint={url()} relay={relay} />
// It signs in on full-screen pages (Mobile-Account-Flow), then mounts `Desktop`, which shows the iPhone shell, over the account's data.
// A pairing request from another device opens the approval sheet over the shell (`presentApproval`).
import { platform } from "nsh";
import type { EnrollmentAdapter } from "./src/enrollment/adapter";
import { provisioningRelay } from "./src/enrollment/provisioning-relay";
import { changeRelay } from "./src/enrollment/relay-choice";
import { Desktop } from "./Desktop";
import { MobileAccountGate, type SignInMethods } from "./src/ui/mobile/MobileAccountGate";
import { MobileVerified, type RelaySwitch } from "./src/ui/mobile/account/MobileVerified";
import { relayHost } from "./src/ui/mobile/account/model";

export function MobileEnrollment(props: {
  adapter: EnrollmentAdapter;
  /** The relay this adapter talks to (the `url()` of App.tsx's `Enrollment`): the sign-in page names it and offers 更改. */
  endpoint?: string;
  relay?: RelaySwitch;
  methods?: SignInMethods;
}) {
  const relay = () => {
    const current = props.endpoint;
    const choice = props.relay;
    if (!current || !choice) return undefined;
    return {
      host: relayHost(current),
      // Signed out, so there is no identity to discard: the choice is checked against the relay's public /health and remembered.
      change: (entered: string) => changeRelay({
        entered, current, signOut: async () => {}, allowInsecureLoopback: platform.os !== "android",
        check: choice.check ?? (endpoint => provisioningRelay(endpoint).health(AbortSignal.timeout(15_000))),
        save: choice.save, select: choice.select,
      }),
    };
  };
  return (
    <MobileAccountGate adapter={props.adapter} relay={relay()} {...(props.methods && { methods: props.methods })}
      renderCached={source => <Desktop source={source} />}
      render={(account, _offerLocalMachine, signOut) => <MobileVerified account={account} signOut={signOut} relay={props.relay} shell={Desktop} />} />
  );
}
