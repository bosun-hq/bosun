import type { Store } from "../store";
import type { WindowTitlePreference } from "../windowTitle";
import type { SettingsAccount } from "./settings/AccountPage";
import { SettingsPage } from "./settings/SettingsPage";

/** Compatibility entry for the existing shell; full-page routes can use SettingsPage directly. */
export function ChatSettings(props: {
  store: Store; close: () => void; showNotifications: () => void; showAccount?: () => void;
  windowTitle?: WindowTitlePreference; account?: SettingsAccount; addDevice?: () => void;
}) {
  return <SettingsPage store={props.store} close={props.close}
    windowTitle={props.windowTitle} account={props.account} addDevice={props.addDevice} />;
}
