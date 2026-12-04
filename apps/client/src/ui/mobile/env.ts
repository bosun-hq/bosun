// What every iPhone screen receives: the store (the only way to read or change data), the navigation, and the
// pieces the entry hands the window (project inventory, notifier, account actions).
import type { ProjectSource } from "../../data/projects";
import type { Notifier } from "../../notify/notifier";
import type { Picker } from "../../projects/picker";
import type { Store } from "../../store";
import type { Appearance } from "../../appearance";
import type { EnrollmentActions } from "../../AppShell";
import type { SettingsAccount } from "../settings/AccountPage";
import type { WindowTitlePreference } from "../../windowTitle";
import type { MobileNav } from "./nav";

export interface MobileEnv {
  store: Store;
  nav: MobileNav;
  /** The project inventory's picker; absent when the source has no projects. */
  picker?: Picker;
  notifier?: Notifier;
  enrollment?: EnrollmentActions;
  settingsAccount?: SettingsAccount;
  appearance?: Appearance;
  windowTitle?: WindowTitlePreference;
  projectSource?: ProjectSource;
  /** The clock of relative times ("11 小时"); tests drive it. */
  now: () => number;
  /** Reactive clock ticking on incoming offer expiry, shared by MobileShell and tabs. */
  incomingNow?: () => number;
  /** The home-indicator inset the tab bar and composers keep clear. */
  bottomInset: () => number;
}
