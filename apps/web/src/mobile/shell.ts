import { WebLiveSession, type BosunDataSource } from "@bosun/client-core";
import {
  detectMobileShellChannel,
  MobileAuthStore,
  MobileDeviceKeys,
  mobileLinkRoute,
  MobilePush,
  MobileRecoverySyncStore,
  MobileShell,
} from "@bosun/client-core/mobile";
import type { WebAuthServices } from "../screens/SignInScreen.tsx";

let current: MobileShell | null = null;
const pushBySource = new WeakMap<BosunDataSource, MobilePush>();

/** The iOS app around this page. Null in a browser, in the PWA and in the desktop app. */
export const mobileShell = (): MobileShell | null => current;

/** Connects to the native shell, when there is one, and gives sign-in its key store and its connection. */
export async function startMobileShell(): Promise<WebAuthServices | null> {
  const channel = detectMobileShellChannel();
  if (!channel) return null;
  const shell = new MobileShell(channel);
  const info = await shell.start();
  current = shell;
  // Without this iOS zooms in on every text field that is focused, and stays there.
  document.querySelector('meta[name="viewport"]')
    ?.setAttribute("content", "width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover");
  const route = mobileLinkRoute(info.launchUrl);
  if (route && route !== "/") window.history.replaceState(null, "", `/#${route}`);
  return {
    keyStore: new MobileDeviceKeys(shell),
    recoverySync: new MobileRecoverySyncStore(shell),
    authStore: new MobileAuthStore(shell),
    fetchImpl: shell.fetch,
    openSocket: shell.openSocket,
    allowInsecureLoopback: false,
  };
}

/** Starts notifications for a signed-in session. Returns what ends them. */
export function attachMobilePush(source: BosunDataSource): () => void {
  if (!current || !(source instanceof WebLiveSession)) return () => {};
  const push = new MobilePush(current, source);
  pushBySource.set(source, push);
  void push.askOnce().catch(() => {});
  return () => push.close();
}

export const mobilePushFor = (source: BosunDataSource): MobilePush | undefined => pushBySource.get(source);
