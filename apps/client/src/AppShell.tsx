// The app's window content, over the store of the source the entry opened. It never builds a source of its own.
import { PausedDialogs } from "./ui/PausedActions";
import { announce, batch, cleanup, effect, lifecycle, platform, signal, Text, untracked, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { pointerWatch } from "./ui/decisionGuard";
import type { ProjectSource } from "./data/projects";
import type { AssistantItem } from "./data/types";
import { announcesStart, replyAnnouncement } from "./announce";
import type { Notifier } from "./notify/notifier";
import { createPicker } from "./projects/picker";
import { SCRATCH_LABEL } from "./projects/scratch";
import { SIDEBAR_WIDTH } from "./ui/Sidebar";
import { detailsReserve } from "./data/detailsLayout";
import { DRAWER_BREAKPOINT, MAX_SPLIT_WIDTH, MIN_SPLIT_WIDTH } from "./data/split";
import { createStore, type Store } from "./store";
import { SettingsPage, type SettingsSection } from "./ui/settings/SettingsPage";
import type { LocalService } from "./ui/local-service/service";
import type { SettingsAccount } from "./ui/settings/AccountPage";
import { DiffReview } from "./ui/DiffReview";
import { closePolicy } from "./ui/closePolicy";
import { bindShortcut } from "./ui/shortcuts";
import { modalHeld } from "./ui/modalGuard";
import { Button } from "./ui/kit";
import { MediaLayer } from "./ui/media/MediaLayer";
import { NewProjectDialog } from "./ui/NewProjectDialog";
import { createNewThreadState, NewThreadView } from "./ui/NewThread";
import { measured } from "./ui/measure";
import { NotificationBanners } from "./ui/Notifications";
import { Sidebar, type LocalThreadNavigation } from "./ui/Sidebar";
import { CommandPaletteDialog } from "./ui/Search";
import { ThreadDeleteDialog, ThreadRenameDialog } from "./ui/ThreadMenu";
import { SubtaskRetryDialog } from "./ui/SubtaskRetry";
import { ProfileExplainerDialog } from "./ui/ProfileChip";
import { ForkDialog } from "./ui/ForkSheet";
import { connectSplit, SplitPane } from "./ui/SplitPane";
import { StatusBar } from "./ui/StatusBar";
import { TerminalDock } from "./ui/TerminalPanel";
import { DetailsPopover, ImportView, inspectorOpen, MachinesView, ThreadView, TopBar } from "./ui/ThreadView";
import { UsageView } from "./ui/usage/UsageView";
import { TaskBoard } from "./ui/TaskBoard";
import type { Appearance } from "./appearance";
import type { WindowTitlePreference } from "./windowTitle";

export interface EnrollmentActions {
  openAccount(): void;
  addMachine(): void;
}

/** `projectSource` is the project inventory of an entry whose data source has none (the demo entry);
 * a source that registers projects itself always wins, and without either there is no picker. */
export function AppShell(props: { settingsAccount?: SettingsAccount; enrollment?: EnrollmentActions; store: Store; notifier?: Notifier; windowTitle?: WindowTitlePreference; appearance?: Appearance; projectSource?: ProjectSource; localService?: LocalService; onSignIn?: () => void;
  localThreads?: LocalThreadNavigation; returnToAccount?: () => void }) {
  const store = props.store;
  const projects = store.source.projectSource;
  // The live picker offers 无项目 only for a machine whose inventory advertises scratch threads (§5.2.1).
  const picker = projects ? createPicker(projects, store.machines, "advertised")
    : props.projectSource ? createPicker(props.projectSource, store.machines) : undefined;
  // The sidebar lists every registered project, so the inventory is watched for the whole window.
  if (picker) cleanup(picker.observe());
  // The same inventory names the projects a live thread summary only knows by id.
  effect(() => { if (picker) store.registeredProjects.set(picker.projects()); });
  effect(() => { if (picker) store.registeredProjectsLoaded.set(picker.loaded()); });
  const newThread = createNewThreadState();
  const settings = signal<SettingsSection | null>(null);
  const settingsMachine = signal<string | undefined>(undefined);
  // A dialog holding an unsaved recovery code (modalGuard) keeps Settings where it is: ⌘, and every other way here are ignored meanwhile.
  const showSettings = (page: SettingsSection | null, machineId?: string) => {
    if (modalHeld() && page !== settings()) return;
    batch(() => {
      store.chatSettingsOpen.set(page !== null);
      settingsMachine.set(page === "machines" ? machineId : undefined);
      settings.set(page);
    });
  };
  const closeSettings = () => showSettings(null);
  effect(() => {
    const target = store.requestedSettingsSection();
    if (!target) return;
    untracked(() => {
      const machineId = store.requestedSettingsMachine();
      store.requestedSettingsSection.set(null);
      store.requestedSettingsMachine.set(null);
      showSettings(target as SettingsSection, machineId ?? undefined);
    });
  });
  const addDevice = props.enrollment && (() => {
    closeSettings();
    props.enrollment?.openAccount();
  });
  // 新建项目 lists what the machines found (`project_add { candidate }`); it never depends on a path-registering source.
  // It is layered over whatever is open, Settings included, so closing it leaves the person where they were.
  const newProject = signal(false);
  let newProjectClosedAt = 0;
  const addProject = () => newProject.set(true);
  const closeNewProject = () => { newProjectClosedAt = Date.now(); newProject.set(false); };
  // Esc closes the dialog first; the same press must not also close Settings behind it.
  effect(() => { if (settings()) return bindShortcut("dismiss", () => { if (!newProject() && Date.now() - newProjectClosedAt > 100) closeSettings(); }); });
  // A folder pick in flight keeps the dialog: its result must land where the person can read it.
  let newProjectBusy = false;
  effect(() => { if (newProject()) return bindShortcut("dismiss", () => { if (closePolicy({ dirty: false, via: "escape", busy: newProjectBusy }) === "close") closeNewProject(); }); });
  cleanup(() => store.chatSettingsOpen.set(false));
  void store.split.restore();
  const right = createStore(store.source, store.editors, store);
  connectSplit(store, right);
  cleanup(right.dispose);
  const width = signal(1440);
  // The height of the box that holds the thread panel: the details card floats inside it.
  const panelBoxHeight = signal(900);
  // Its width (store.detailsCard.panelWidth, 0 until measured) decides where the card goes: beside the thread column
  // when that still fits, else over it (#603). A saved "open" that does not fit is not drawn and not rewritten.
  const detailsShown = () => store.view() === "thread" && platform.os !== "ios" && inspectorOpen(store) && store.detailsCard.mode() !== "hidden";
  const detailsOverlay = () => store.screen() === "thread" && detailsShown() && store.detailsCard.mode() === "overlay";
  const showingInspector = () => store.view() === "thread" && !store.readOnly() && !!store.diffReview();
  const narrow = () => width() < DRAWER_BREAKPOINT;
  const open = () => store.view() === "thread" && store.split.layout().open;
  effect(() => {
    const blocked = newProject() || settings() || store.searchOpen() || store.threadDeleteRequest() || store.threadRenameRequest() ||
      store.lightbox() || store.preview() || store.chartFullscreen() || modalHeld();
    if (blocked) store.taskRetryRequest.set(null);
    if (blocked || !open() || store.taskRetryRequest()) right.taskRetryRequest.set(null);
  });
  const retryStore = () => right.taskRetryRequest() ? right : store;
  const mainWidth = () => Math.max(0, width() - (store.sidebarOpen() && platform.desktop ? SIDEBAR_WIDTH : 0));
  const docked = () => open() && !narrow();
  // ⤢: the docked panel fills the main area and the thread steps aside; the drawer already covers it.
  const expanded = () => docked() && store.split.expanded();
  const shellCovered = () =>
    newProject() ||
    store.searchOpen() ||
    store.threadDeleteRequest() !== null ||
    retryStore().taskRetryRequest() !== null ||
    store.lightbox() !== null ||
    store.preview() !== null ||
    store.chartFullscreen() !== null ||
    modalHeld();
  const mainComposerCovered = () => shellCovered() || expanded() || (open() && narrow());
  const rightComposerCovered = () => shellCovered() || store.approvalReviewOpen();
  const dockWidth = () => Math.min(store.split.layout().width, Math.max(MIN_SPLIT_WIDTH, width() - (store.sidebarOpen() ? 280 : 0) - 430));
  const drawerWidth = () => Math.min(store.split.layout().width, Math.max(0, width() - 40));
  let mainCompletion = store.replyCompletion();
  let rightCompletion = right.replyCompletion();
  effect(() => {
    const main = store.replyCompletion();
    const secondary = right.replyCompletion();
    untracked(() => {
      const completed = main !== mainCompletion || (secondary !== rightCompletion && open() && store.loadedId() !== right.loadedId());
      const preference = store.preferences.state();
      if (completed && !settings() && lifecycle() === "active" &&
          (!store.preferences.actions || preference.ready.device) && preference.value.device.announceReplies) {
        // 播报 · 状态和消息 reads the finished reply too, as speech (Markdown stripped, the first 500 characters of the main thread's last reply).
        const reply = main !== mainCompletion && preference.value.device.announceMessages
          ? store.displayItems().findLast((item): item is AssistantItem => item.kind === "assistant" && !item.streaming)?.md : "";
        const spoken = reply ? replyAnnouncement(reply) : "";
        announce(spoken ? `回复已完成：${spoken}` : "回复已完成");
      }
    });
    mainCompletion = main;
    rightCompletion = secondary;
  });
  // 播报 also says when the current thread starts a run and when it starts waiting on the person.
  let wasWorking = store.working();
  let waitingNow = store.summary()?.waiting.length ?? 0;
  let announcedThread = store.loadedId();
  effect(() => {
    const thread = store.loadedId();
    const working = store.working();
    const waiting = store.summary()?.waiting.length ?? 0;
    untracked(() => {
      const preference = store.preferences.state();
      // Opening another thread is not a start: only a change inside the same thread is announced.
      if (thread === announcedThread && !settings() && lifecycle() === "active" && (!store.preferences.actions || preference.ready.device) && preference.value.device.announceReplies) {
        if (announcesStart({ working, wasWorking, sentAt: store.lastSendAt(), now: Date.now() })) announce("开始处理");
        if (waiting > waitingNow) announce("等你处理");
      }
      announcedThread = thread;
      wasWorking = working;
      waitingNow = waiting;
    });
  });
  let resizingOwner: string | null = null;
  // Set when ⤢ expands or restores the panel; the next press on the handle (a drag) ends it.
  let layoutChanged = false;
  let wasExpanded = false;
  effect(() => {
    const now = expanded();
    if (now !== wasExpanded) layoutChanged = true;
    wasExpanded = now;
  });
  const activeComposer = () => {
    if (store.chatSettingsOpen() || store.view() !== "thread") return;
    // While the panel fills the main area the thread's composer is out of sight: ⌘↵ never sends its draft.
    return expanded() ? store.composerShortcut.right : store.composerShortcut.right ?? store.composerShortcut.main;
  };
  bindShortcut("sidebar", () => store.sidebarOpen.update(open => !open));
  bindShortcut("settings", () => showSettings(settings() ? null : "chat"));
  // ⌘↵ is the send key with ⌘↵ chosen and the other way of sending without it (data/shortcuts.ts): one binding, made once,
  // and the composer's `modEnter` decides which by the preference. Bound once so it stays older than the new-thread page's own.
  bindShortcut("send", () => activeComposer()?.modEnter(), { prefs: { commandEnter: true } });
  effect(() => {
    if (platform.desktop && store.preferences.state().value.device.sendShortcut === "command_enter") {
      return bindShortcut("alternate-send", () => activeComposer()?.modShiftEnter(), { prefs: { commandEnter: true } });
    }
  });
  bindShortcut("find", () => {
    if (store.chatSettingsOpen() || store.screen() !== "thread") return;
    // The find bar belongs to the thread column: bring it back before opening it.
    store.split.restoreMain();
    store.search.set("");
    store.searchOpen.set(false);
    store.findOpen.update(open => !open);
  });
  bindShortcut("split", () => {
    if (!store.chatSettingsOpen() && store.view() === "thread") store.split.toggle();
  });
  // ⌘J toggles the bottom terminal, like the top-bar button; nothing else opens it.
  bindShortcut("terminal", () => {
    if (!store.chatSettingsOpen() && store.screen() === "thread" && platform.os !== "ios") {
      // The bottom panel sits under the thread column: bring the column back first.
      store.split.restoreMain();
      store.toggleTerminal();
    }
  });
  // ⌘W closes the right pane while it is open and does nothing else here: it never stops a run, archives or deletes.
  effect(() => {
    if (open() && !store.chatSettingsOpen()) return bindShortcut("close-split", () => store.split.close());
  });

  return (
    <View class="flex-1 bg-background" onLayout={({ bounds }) => width.set(bounds.size.width)} {...pointerWatch}>
      <View class="relative min-h-0 flex-1">
        <View class="min-h-0 flex-1 flex-row" classList={{ hidden: settings() !== null }} accessibilityElementsHidden={settings() !== null}
          style={{ pointerEvents: settings() !== null ? "none" : "auto" }}>
          <If when={store.sidebarOpen() && (platform.desktop || !showingInspector())}>
            <Sidebar
              store={store}
              registered={picker?.projects}
              settingsOpen={settings() !== null}
              onSettings={() => showSettings("chat")}
              onMachines={() => showSettings("machines")}
              onNewThread={picker ? () => {
                store.view.set("new");
                picker.show();
              } : undefined}
              onNewProject={addProject}
              onSignIn={props.onSignIn}
              localThreads={props.localThreads}
              returnToAccount={props.returnToAccount}
              appearance={props.appearance}
            />
          </If>
          <View class="relative min-w-0 flex-1">
              <TopBar store={store} project={() => {
                const choice = picker?.choice();
                return choice?.kind === "project" ? picker!.displayName(choice.project) : choice?.kind === "none" && choice.machineId ? SCRATCH_LABEL : null;
              }} />
              <If when={store.connection() === "needs_recovery"}>
                <View testID="live-sync-recovery" class="items-start gap-2 border-b border-hairline p-4">
                  <Text class="text-sm text-warning">历史验证失败，同步已暂停</Text>
                  <Text class="text-xs text-description">仍可查看已验证的本地记录。中继历史修复后，可以重新验证。</Text>
                  <If when={store.source.retryVerifiedHistory}>
                    <Button label="重新验证历史" testID="retry-verified-history"
                      onPress={() => void store.source.retryVerifiedHistory?.()} />
                  </If>
                </View>
              </If>
            <ResizablePanelGroup
              class="flex-1"
              handleClass="w-px group-hover:bg-series-codex"
              handleAccessibilityLabel="调整右栏宽度"
              renderHandle={({ state }) => {
                if (state === "pressed" || state === "dragging") layoutChanged = false;
                if ((state === "pressed" || state === "dragging") && resizingOwner === null) resizingOwner = store.selectedId();
                return <View class="h-full w-px" />;
              }}
              onResize={({ sizes }) => {
                const owner = resizingOwner ?? store.selectedId();
                resizingOwner = null;
                // Sizes reported while the panel fills the main area, or in the layout change of coming back, are the group's
                // doing, not a drag: they are never saved as the dock's width (the full width would clamp to the maximum).
                if (layoutChanged || !docked() || expanded()) return;
                if (sizes[1] !== undefined) store.split.resize(sizes[1], owner);
              }}
            >
              <ResizablePanel minSize={430} class="min-w-0" visible={!expanded()}>
                {/* The thread card; the details float over it as a popover under the first toggle. */}
                <View class="relative mx-3 mb-3 min-h-0 flex-1 flex-row gap-3" onLayout={({ bounds }) => batch(() => { panelBoxHeight.set(bounds.size.height); store.detailsCard.panelWidth.set(bounds.size.width); })}>
                <View ref={measured("workspace-panel")} testID="workspace-panel" class="min-h-0 min-w-0 flex-1 flex-row overflow-hidden rounded-[24px] border border-hairline bg-surface shadow-xs">
                  <If when={store.screen() === "thread"}>
                    <If when={platform.desktop || !showingInspector()}>
                      <ThreadView store={store} right={right} splitDocked={docked()} reserve={detailsShown() ? detailsReserve(store.detailsCard.mode()) : 0} composerCovered={mainComposerCovered} timelineCovered={detailsOverlay} />
                    </If>
                    <If when={store.readOnly() ? null : store.diffReview()}>
                      {(review) => (
                        <Each of={[review()]} key={(entry) => entry.id}>
                          {(entry) => <DiffReview store={store} review={entry()} />}
                        </Each>
                      )}
                    </If>
                  </If>
                  <If when={store.view() === "import"}><ImportView store={store} /></If>
                  <If when={store.view() === "usage"}><UsageView store={store} /></If>
                  <If when={store.view() === "machines"}><MachinesView store={store} onAddMachine={props.enrollment?.addMachine} /></If>
                  <If when={store.view() === "tasks"}><TaskBoard store={store} /></If>
                  <If when={store.screen() === "new"}>
                    <If when={picker} else={<View testID="new-thread-view" class="p-6">
                      <Text class="text-sm text-description">等待同步已登记的项目。</Text>
                    </View>}>
                      {(model) => <NewThreadView store={store} picker={model()} state={newThread} localService={props.localService} covered={shellCovered} />}
                    </If>
                  </If>
                </View>
                <If when={store.screen() === "thread" && detailsShown()}>
                  <DetailsPopover store={store} area={panelBoxHeight} />
                </If>
                </View>
                {/* The bottom terminal panel (Desktop-Panels figure 2). */}
                <If when={store.screen() === "thread" && platform.os !== "ios" && store.terminalOpen() && store.terminalEntry()}>
                  <TerminalDock store={store} />
                </If>
              </ResizablePanel>
              <ResizablePanel
                visible={docked()}
                fixed={!expanded()}
                size={expanded() ? null : dockWidth()}
                minSize={MIN_SPLIT_WIDTH}
                maxSize={expanded() ? null : MAX_SPLIT_WIDTH}
                class="min-w-0"
              >
                <If when={docked()}><SplitPane main={store} right={right} docked composerCovered={rightComposerCovered} /></If>
              </ResizablePanel>
            </ResizablePanelGroup>
            {/* Only the main area: the sidebar runs the full window height beside it. */}
            <If when={!settings()}><StatusBar store={store} width={mainWidth()} relayHost={props.settingsAccount?.relay} localDeviceId={props.localService?.device()} /></If>
            <If when={open() && narrow()}>
              {/* The drawer stops above the 32pt status bar: that bar belongs to the main area and stays usable. */}
              <View class="absolute inset-x-0 bottom-8 top-12 flex-row justify-end">
                <View testID="split-scrim" role="button" accessibilityLabel="关闭右栏抽屉" class="flex-1 bg-black/20" onPress={store.split.hide} />
                <View class="border-l border-hairline shadow-md" style={{ width: drawerWidth() }}>
                  <SplitPane main={store} right={right} drawer composerCovered={rightComposerCovered} />
                </View>
              </View>
            </If>
          </View>
        </View>
        <If when={settings()}>{page =>
          <SettingsPage store={store} close={closeSettings} initialPage={page()} initialMachine={settingsMachine()}
            notifier={props.notifier} windowTitle={props.windowTitle} account={props.settingsAccount}
            addDevice={addDevice} addMachine={props.enrollment?.addMachine} localService={props.localService}
            onSignIn={props.onSignIn ? () => { closeSettings(); props.onSignIn?.(); } : undefined}
            addProject={picker?.canAddDiscovered ? addProject : undefined} appearance={props.appearance} />
        }</If>
      </View>
      <If when={store.searchOpen() && !settings() && platform.desktop}>
        <CommandPaletteDialog
          store={store}
          host={{
            appearance: props.appearance,
            onNewThread: picker ? () => {
              store.view.set("new");
              picker.show();
            } : undefined,
            onSettings: () => showSettings("chat"),
            onMachines: () => showSettings("machines"),
          }}
        />
      </If>
      <If when={newProject() && platform.desktop}>
        <NewProjectDialog picker={picker} machines={store.machines()} localFolder={store.localProjectRegistration} close={closeNewProject} onBusy={busy => { newProjectBusy = busy; }} />
      </If>
      <If when={props.notifier && !settings()}>{() => <NotificationBanners notifier={props.notifier!} />}</If>
      <If when={open()}><MediaLayer store={right} /></If>
      <MediaLayer store={store} />
      {/* The one delete confirmation: it outlives the row or top-bar menu that asked for it. */}
      <ThreadDeleteDialog store={store} />
      <ThreadRenameDialog store={store} />
      <If when={retryStore() === right} else={<SubtaskRetryDialog store={store} />}>
        <SubtaskRetryDialog store={right} />
      </If>
      <PausedDialogs store={store} />
      <If when={open()}><PausedDialogs store={right} /></If>
      {/* The execution profile explainer and adoption confirmation of each composer's thread. */}
      <ProfileExplainerDialog store={store} />
      <ForkDialog store={store} />
      <If when={open()}><ProfileExplainerDialog store={right} /><ForkDialog store={right} /></If>
    </View>
  );
}
