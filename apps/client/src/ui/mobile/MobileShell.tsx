// The iPhone window: four tabs (线程, 子任务, 用量, 设置) at the root, pages pushed over them, one sheet at a time.
// It is the iOS counterpart of `AppShell` over the same `Store`; every screen reads and changes data through it.
import { PausedDialogs } from "../PausedActions";
import { cleanup, computed, effect, safeArea, Text, untracked, View } from "nsh";
import { NavPage, NavStack } from "nsh/base";
import { pointerWatch } from "../decisionGuard";
import { useIncomingClock } from "../IncomingTasks";
import { pendingIncomingCount } from "../incomingTasksModel";
import type { EnrollmentActions } from "../../AppShell";
import type { Appearance } from "../../appearance";
import type { ProjectSource } from "../../data/projects";
import type { Notifier } from "../../notify/notifier";
import { createPicker } from "../../projects/picker";
import type { Store } from "../../store";
import type { WindowTitlePreference } from "../../windowTitle";
import { setArtifactOpener } from "../artifact-opener";
import { setGitHubOpener } from "../github-opener";
import type { SettingsAccount } from "../settings/AccountPage";
import { shouldShowRecoveryBackupBanner } from "../../enrollment/recovery-sync";
import { attachApprovals } from "./account/Approve";
import { MobileSubtaskRetrySheet } from "./cards/SubtaskRetry";
import { MobileProfileSheet } from "./ProfileSheet";
import { MobileForkSheet } from "../ForkSheet";
import type { MobileEnv } from "./env";
import { MobileTabBar, type TabSpec } from "./kit";
import { createMobileNav, type MobileTab } from "./nav";
import { routeScreen, sheetScreen, tabScreens } from "./screens";

const tabs: readonly (TabSpec & { id: MobileTab })[] = [
  { id: "threads", title: "线程", icon: "tabThreads" },
  { id: "subtasks", title: "子任务", icon: "tabSubtasks" },
  { id: "usage", title: "用量", icon: "tabUsage" },
  { id: "settings", title: "设置", icon: "tabSettings" },
];

export function MobileShell(props: {
  store: Store;
  notifier?: Notifier;
  enrollment?: EnrollmentActions;
  settingsAccount?: SettingsAccount;
  appearance?: Appearance;
  windowTitle?: WindowTitlePreference;
  projectSource?: ProjectSource;
  /** Tests drive the clock of relative times. */
  now?: () => number;
}) {
  const { store, notifier, enrollment, settingsAccount, appearance, windowTitle, projectSource } = props;
  const projects = store.source.projectSource;
  // The phone's new-thread session (newThreadSession.ts) only starts threads in a project, so the live sheet does not
  // offer 无项目 yet; the desktop's picker does (AppShell.tsx, "advertised").
  const picker = projects ? createPicker(projects, store.machines, false)
    : projectSource ? createPicker(projectSource, store.machines) : undefined;
  if (picker) cleanup(picker.observe());
  effect(() => { if (picker) store.registeredProjects.set(picker.projects()); });
  const nav = createMobileNav();
  effect(() => {
    const link = notifier?.openedRoute();
    if (!link) return;
    untracked(() => {
      nav.dismiss();
      nav.select("threads");
      if (link.kind === "thread") nav.push({ kind: "thread", id: link.id });
    });
  });
  effect(() => {
    const section = store.requestedSettingsSection();
    if (!section) return;
    untracked(() => {
      store.requestedSettingsSection.set(null);
      if (section === "storage" || section === "privacy" || section === "account" || section === "chat" || section === "alerts" || section === "import") {
        nav.dismiss();
        nav.push({ kind: "settings", page: section });
      }
    });
  });
  // A pull request or issue the open thread names (a message link, a card, the header's PR button) opens its page here. A source
  // that cannot read GitHub previews (the cached, offline one) leaves it to the caller's own way.
  cleanup(setGitHubOpener(store, (target) => {
    const thread = store.selectedId();
    if (!thread || !store.source.githubPreviews) return false;
    nav.push({ kind: "github", thread, target });
    return true;
  }));
  cleanup(setArtifactOpener(store, (thread, artifactId) => {
    nav.push({ kind: "artifact", thread, artifactId });
    return true;
  }));
  const inset = safeArea;
  const bottomInset = () => inset().bottom;
  const readNow = props.now ?? Date.now;
  const incomingNow = useIncomingClock(store.incomingTasks, readNow, false);
  const pendingIncoming = computed(() =>
    store.incomingTasks ? pendingIncomingCount(store.incomingTasks.entries(), incomingNow()) : 0);
  effect(() => {
    const top = nav.stack.routes().at(-1);
    const sheet = nav.sheet();
    store.taskRetryRequest.set(null);
    store.setIncomingSurfaceOpen(top?.kind === "incoming" && sheet === null);
    if (top?.kind !== "incoming") store.clearIncomingFocus();
  });
  cleanup(() => {
    store.setIncomingSurfaceOpen(false);
    store.clearIncomingFocus();
  });
  const env: MobileEnv = {
    store, nav, picker, notifier, enrollment, settingsAccount, appearance, windowTitle, projectSource,
    now: readNow, incomingNow, bottomInset,
  };
  const selectTab = (id: string) => nav.select(id as MobileTab);
  const stack = nav.stack;
  const showBackupBanner = () => {
    const acct = props.settingsAccount;
    const backup = acct?.recoveryBackup?.state();
    if (!backup) return false;
    const activeMachineCount = (acct?.devices ?? []).filter(device => device.kind === "machine" && !device.removed).length;
    return shouldShowRecoveryBackupBanner({
      readiness: backup.readiness,
      loaded: backup.loaded,
      localOnly: backup.localOnly,
      bannerSnoozed: backup.bannerSnoozed,
      recoveryConfirmed: !!acct?.recoverySaved,
      threadCount: store.threads().length,
      activeMachineCount,
    });
  };
  // A pairing request from another device opens its approval sheet (nothing happens without a signed-in account's sponsor flow).
  attachApprovals(env);
  return (
    <View testID="mobile-shell" class="flex-1 bg-background" style={{ paddingTop: inset().top, paddingLeft: inset().left, paddingRight: inset().right }} {...pointerWatch}>
      <NavStack state={stack} testID="mobile-stack" class="min-h-0 flex-1">
        {(route) => {
          if (route.kind === "root") return (
            <NavPage testID="page:root" headerVisible={false} popOnSwipe={false} class="min-h-0 flex-1">
              <View class="min-h-0 flex-1 bg-background">
                <If when={showBackupBanner()}>
                  <View testID="recovery-backup-banner" class="gap-2 border-b border-hairline bg-fill-weak px-4 py-2.5">
                    <Text class="text-xs leading-[18px] text-subtitle">这台设备是目前唯一的加密钥匙。再登录一台设备或设置恢复口令，换机不丢记录。</Text>
                    <View class="flex-row items-center gap-2">
                      <View testID="recovery-backup-banner-open" role="button" accessibilityLabel="去备份"
                        onPress={() => nav.push({ kind: "settings", page: "account" })}
                        class="h-7 items-center justify-center rounded-full bg-primary px-3">
                        <Text class="text-xs font-medium text-primary-foreground">去备份</Text>
                      </View>
                      <View testID="recovery-backup-banner-snooze" role="button" accessibilityLabel="稍后"
                        onPress={() => void props.settingsAccount?.recoveryBackup?.snoozeBanner()}
                        class="h-7 items-center justify-center rounded-full px-2.5">
                        <Text class="text-xs font-medium text-description">稍后</Text>
                      </View>
                    </View>
                  </View>
                </If>
                <View class="min-h-0 flex-1">{tabScreens[nav.tab()](env)}</View>
                <MobileTabBar tabs={tabs} selected={nav.tab()} onSelect={selectTab} bottomInset={bottomInset()}
                  badgeTab="subtasks" badgeCount={pendingIncoming()} />
              </View>
            </NavPage>
          );
          const pageId = `page:${route.kind}`;
          return (
            <NavPage testID={pageId} headerVisible={false} hidesBottomBarWhenPushed class="min-h-0 flex-1">
              <View class="min-h-0 flex-1 bg-background">{routeScreen(route, env)}</View>
            </NavPage>
          );
        }}
      </NavStack>
      <If when={nav.sheet()}>{(current) => sheetScreen(current(), env)}</If>
      <If when={store.taskRetryRequest()}>{(request) => <Each of={[JSON.stringify(request())]} key={(k) => k}>{() => <MobileSubtaskRetrySheet store={store} />}</Each>}</If>
      <PausedDialogs store={store} />
      <If when={store.profileExplainer()}><MobileProfileSheet store={store} /></If>
      <If when={store.forkSheet()}><MobileForkSheet store={store} /></If>
    </View>
  );
}
