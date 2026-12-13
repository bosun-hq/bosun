import { cleanup, effect, platform, untracked, UrlScheme } from "nsh";
import { currentWindow } from "nsh/desktop";
import { localStore } from "bosun/local-store";
import { attachmentExport } from "bosun/attachment-export";
import { AppShell, type EnrollmentActions } from "./src/AppShell";
import { MobileShell } from "./src/ui/mobile/MobileShell";
import type { ChatSettingsRepository } from "./src/data/chatSettings";
import type { AttachmentExporter } from "./src/data/export-attachment";
import type { SettingsAccount } from "./src/ui/settings/AccountPage";
import type { ProjectSource } from "./src/data/projects";
import type { DataSource } from "./src/data/source";
import { createEditors } from "./src/editors";
import type { LocalService } from "./src/ui/local-service/service";
import type { LocalThreadNavigation } from "./src/ui/Sidebar";
import { createNotifier } from "./src/notify/notifier";
import { createStore, type Store } from "./src/store";
import { PrPanel } from "./src/ui/pr-panel/PrPanel";
import { createAppearance } from "./src/appearance";
import { bindWindowTitle, createWindowTitlePreference } from "./src/windowTitle";
import { bindShortcut } from "./src/ui/shortcuts";
import { windowEscapeTarget } from "./src/data/shortcuts";
import { goToNextWaiting } from "./src/ui/waitingWalk";

export function createDesktopStore(source: DataSource, options: {
  fixture?: boolean; chatSettings?: ChatSettingsRepository; attachmentExporter?: AttachmentExporter;
} = {}) {
  const native = platform.os === "macos" || platform.os === "linux" || platform.os === "android" || platform.os === "ios";
  // Editor discovery also opens the native settings database. A fixture uses only its supplied sources.
  return createStore(source, options.fixture ? undefined : createEditors(), undefined, options.chatSettings,
    options.attachmentExporter ?? (native && !options.fixture ? (name, bytes) => attachmentExport.save(name, bytes) : undefined));
}

export function Desktop(props: { settingsAccount?: SettingsAccount; source: DataSource; chatSettings?: ChatSettingsRepository; enrollment?: EnrollmentActions; projectSource?: ProjectSource; fixture?: boolean; attachmentExporter?: AttachmentExporter;
  store?: Store; localThreads?: LocalThreadNavigation; returnToAccount?: () => void;
  /** This Mac's local service: shown in NewThread startup status & 设置 › 机器 › 这台 Mac. */ localService?: LocalService;
  /** Present in signed-out local mode: opens the optional sign-in dialog from Sidebar / Settings. */ onSignIn?: () => void }) {
  const desktop = platform.os === "macos" || platform.os === "linux";
  const android = platform.os === "android";
  const ios = platform.os === "ios";
  const store = props.store ?? createDesktopStore(props.source, props);
  if (!props.store) cleanup(store.dispose);
  const notifier = createNotifier(store);
  const appearance = createAppearance();
  const title = desktop ? createWindowTitlePreference(props.fixture ? undefined : localStore) : undefined;
  if (title) {
    const window = currentWindow();
    bindWindowTitle(store, title, (title) => window.set({ title }));
    cleanup(() => window.set({ title: "Bosun" }));
  }
  effect(() => {
    const stop = UrlScheme.on("open", ({ url }) => void untracked(() => notifier.open(url)));
    return () => {
      stop();
      notifier.dispose();
    };
  });
  bindShortcut("search", () => {
    if (store.chatSettingsOpen()) return;
    if (store.searchOpen()) {
      store.search.set("");
      store.searchOpen.set(false);
      return;
    }
    store.findOpen.set(false);
    store.searchOpen.set(true);
  });
  bindShortcut("find", () => {
    if (store.chatSettingsOpen()) return;
    if (store.view() === "thread" && store.loadedId()) {
      store.search.set("");
      store.searchOpen.set(false);
      store.findOpen.set(true);
    }
  });
  // Opens the next item waiting for the person and focuses its card; it never decides anything (ui/waitingWalk.ts).
  bindShortcut("next-waiting", () => {
    if (!store.chatSettingsOpen()) goToNextWaiting(store);
  });
  // Esc closes ⌘K's overlay or the find bar, one per press, and is bound only while one of them is open: bound when it
  // opens, it is newer than the layers below it (the details card), so they keep their own Esc until it is closed.
  const layers = () => ({ search: store.searchOpen(), find: store.findOpen() });
  effect(() => {
    if (!windowEscapeTarget(layers())) return;
    return bindShortcut("dismiss", () => {
      const target = untracked(() => windowEscapeTarget(layers()));
      store.search.set("");
      if (target === "search") store.searchOpen.set(false);
      else if (target === "find") store.findOpen.set(false);
    });
  });
  const mobile = ios || android;
  if (mobile) store.sidebarOpen.set(false);
  // A source that reads GitHub previews shows a PR as the shell's own page (MobileShell's opener). Only the cached, offline source has
  // none, so a PR it stored still opens as this full page over the shell.
  const mobilePr = () => mobile && store.view() === "thread" ? store.activePr() : undefined;
  if (!props.store) void store.load();
  const shell = () => mobile
    ? <MobileShell store={store} notifier={notifier} windowTitle={title} appearance={appearance}
      projectSource={props.projectSource} enrollment={props.enrollment} settingsAccount={props.settingsAccount} />
    : <AppShell store={store} notifier={notifier} windowTitle={title} appearance={appearance}
      projectSource={props.projectSource} enrollment={props.enrollment} settingsAccount={props.settingsAccount} localService={props.localService} onSignIn={props.onSignIn}
      localThreads={props.localThreads} returnToAccount={props.returnToAccount} />;
  return (
    <If when={mobilePr()} else={shell()}>
      {(pr) => <PrPanel store={store} onBack={store.closePr} target={() => ({ kind: "pr", repo: pr().repo, number: pr().number })} />}
    </If>
  );
}
