import { localStore } from "bosun/local-store";
import { mount, platform, signal, Storage } from "nsh";
import { Application, currentWindow } from "nsh/desktop";
import { CachedDesktop } from "./CachedDesktop";
import { EnrollmentDesktop } from "./EnrollmentDesktop";
import { MobileEnrollment } from "./MobileEnrollment";
import { watchIosRelay } from "./src/enrollment/ios";
import { nativeAccountFetch } from "./src/enrollment/native-account-transport";
import { provisioningRelay } from "./src/enrollment/provisioning-relay";
import { nativeEnrollment } from "./src/enrollment/native";
import { readRelayChoice, relayEndpoint, saveRelayChoice } from "./src/enrollment/relay-choice";
import { hideSystemTitleBar } from "./src/windowChrome";

async function claimFirstLaunchSignIn(): Promise<boolean> {
  const key = "desktop-first-launch-sign-in-v0";
  if (await Storage.getItem(key) === "1") return false;
  await Storage.setItem(key, "1");
  // Preserve dismissal when upgrading a client which used the encrypted store.
  return await localStore.getSetting(null, key).catch(() => null) !== true;
}

/** `bundledService` is false only for a package built without the local helper. */
export function mountClient(builtInAccount: string, builtInLiveRelay?: string, fixedEndpoint = false, bundledService = true) {
  const android = platform.os === "android";
  const mobile = platform.os === "ios" || android;
  const builtInAccountEndpoint = relayEndpoint(builtInAccount, !android);

  function Enrollment() {
    const watchRelay = mobile ? watchIosRelay() : undefined;
    const initial = builtInAccountEndpoint ?? builtInAccount;
    const endpoint = signal<string | null>(fixedEndpoint ? initial : null);
    const relay = fixedEndpoint ? undefined : {
      check: (next: string) => provisioningRelay(next, nativeAccountFetch).health(AbortSignal.timeout(15_000)),
      save: (next: string) => saveRelayChoice(localStore, next),
      select: (next: string) => endpoint.set(next),
    };
    if (relay) void readRelayChoice(localStore, !android).catch(() => null).then(saved => endpoint.set(saved ?? initial));
    // Rows are kept by value, so a new endpoint remounts the sign-in gate on a fresh adapter.
    return <Each of={endpoint() ? [endpoint()!] : []}>{url => {
      const account = url();
      const live = relayEndpoint(account, !android) === builtInAccountEndpoint ? builtInLiveRelay : undefined;
      const adapter = nativeEnrollment(account, watchRelay, live, !fixedEndpoint, fixedEndpoint, bundledService);
      if (mobile) return <MobileEnrollment adapter={adapter} endpoint={account} {...(relay && { relay })} />;
      return <EnrollmentDesktop adapter={adapter} claimFirstLaunchSignIn={claimFirstLaunchSignIn} {...(relay && { relay })} />;
    }}</Each>;
  }

  mount(() => {
    if (platform.os === "linux" || platform.os === "windows") {
      const window = currentWindow();
      Application.on("secondInstance", () => {
        window.show();
        window.focus();
      });
    }
    // The app draws its own top bar, including on the sign-in screens.
    if (platform.os === "macos" || platform.os === "linux") hideSystemTitleBar();
    if (platform.os === "macos" || platform.os === "linux" || mobile) return <Enrollment />;
    return <CachedDesktop />;
  });
}
