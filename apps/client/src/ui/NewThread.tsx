// New thread composition from Desktop-Model-Picker.png.
import { cleanup, computed, effect, Image, type InputRef, Picker as FilePicker, platform, Scroll, signal, Text, token, untracked, View, type ViewRef, windowSize } from "nsh";
import paperclip from "../../assets/icons/paperclip.svg";
import { Dialog, Input, Menu, MenuItem, Sheet } from "nsh/base";
import type { NewThread } from "../commands/types";
import { createComposerPaste } from "../data/composer-paste";
import { pendingFromPickedFiles } from "../data/attachment-storage";
import { buildLocalCommands, composerPlaceholder } from "../data/composer-menu";
import { DIRTY_WORKTREE_REASON, WORKSPACE_CHOICE_LABEL } from "../data/new-thread-workspace";
import type { Project } from "../data/projects";
import { runningWarning, sharedLabel, SHARING_LIMITS } from "../data/workspace-sharing";
import { createWorkspaceChoice, type WorkspaceChoiceModel } from "./newThreadWorkspace";
import { newThreadDestination, newThreadUploadKey } from "./newThreadUpload";
import { AttachPicker, BaseControl } from "./AttachWorkspace";
import { LOGIN_PROBE_RUNTIME, runtimeNames } from "../data/runtime-registry";
import type { Machine, PendingAttachment, Runtime } from "../data/types";
import { recheckRuntimes } from "./RuntimeRetry";
import { codexProbeFailed, carriedChoice, installedRuntimes, modelCatalogLoading, newThreadPreference, previewMachine, runtimeCatalogs, validChoice, withProfileOffers, type ModelCatalog, type ModelChoice } from "../models";
import { consentSheet, machineRelaysQuestions, profileOffer, type ProfileConsentSheet } from "../data/native-profiles";
import { ProtocolError, type ProfileId } from "@bosun/protocol";
import { Bullets, Modal } from "./settings/AccountPage";
import { threadTarget, type Picker } from "../projects/picker";
import { advertisesScratch, SCRATCH_LABEL, scratchUnsupportedText } from "../projects/scratch";
import type { Store } from "../store";
import { ComposerMenuPopup, createComposerMenu } from "./ComposerMenu";
import { Button, Icon, ink } from "./kit";
import { segmentGlide, segmentLabel } from "./segments";
import { measured } from "./measure";
import { modalHeld } from "./modalGuard";
import { AttachmentListTray, StorageUnavailableBanner } from "./media/Attachments";
import { sendBlockedHint } from "./media/model";
import { ModelPicker } from "./ModelPicker";
import { MODE_ICON, modeTint } from "./ModePicker";
import { modeConfirmation, modeMenuDescription, newThreadMode } from "../data/modePicker";
import { MODE_LABEL, offers, PERMISSION_MODES, type PermissionMode } from "../data/permissions";
import { extractTaskFromPrompt } from "../data/sidebar-tasks";
import { TITLE_MAX } from "../data/thread-actions";
import { createFirstMessageQueue, type LocalService } from "./local-service/service";
import { ProjectPicker } from "./ProjectPicker";
import { compositionTracker, imeComposing } from "./ime";
import { bindShortcut } from "./shortcuts";
import { Spinner } from "./kit";

export function createNewThreadState() {
  return {
    draft: signal(""),
    models: signal<Record<string, ModelChoice>>({}),
    last: signal<ModelChoice | undefined>(undefined),
  };
}

export function NewThreadView(props: { store: Store; picker: Picker; state: ReturnType<typeof createNewThreadState>;
  /** Explicit fixture/integration input, never a fabricated live model catalog. */
  catalogs?: (machineId: string) => ModelCatalog[];
  /** P3 local daemon startup status: shows thin >300ms banner & queues first send while starting. */
  localService?: LocalService;
  /** True while a host-level dialog covers this composer. */
  covered?: () => boolean;
}) {
  const s = props.store;
  const p = props.picker;
  const state = props.state;
  const mobile = () => platform.os === "ios" || windowSize().width < 600;
  cleanup(p.observe());
  const chosen = (): Project | null => {
    const c = p.choice();
    return c?.kind === "project" ? c.project : null;
  };
  // The machine a thread would run on. Before a project is chosen the composer already shows that
  // machine’s runtimes. Explicit choices win, then this Mac, then the last usable preview.
  const localDevice = () => props.localService?.device();
  const auto = signal<string | null>(null);
  effect(() => {
    if (p.machineFilter() || chosen()) return;
    const pick = previewMachine(s.machines(), null, untracked(auto), localDevice())?.id ?? null;
    if (pick !== untracked(auto)) auto.set(pick);
  });
  /** 无项目 (§5.2.1): the thread runs in a scratch directory of the machine that advertised it. */
  const scratch = () => {
    const c = p.choice();
    return c?.kind === "none" ? c : null;
  };
  const machine = (): Machine | null => {
    const project = chosen();
    const none = scratch();
    if (none?.machineId) return s.machine(none.machineId);
    return project ? s.machine(project.machineId) : previewMachine(s.machines(), p.machineFilter(), auto(), localDevice());
  };
  /** 新工作树 · 主目录 · 临时对话 over the picker's choice (ui/newThreadWorkspace). */
  const ws = createWorkspaceChoice(s, () => p, () => {
    const id = machine()?.id;
    return id && (id === localDevice() || id === p.machineFilter() || s.machines().length === 1) ? id : undefined;
  });
  /** The project the thread would run in: none while 临时对话 is chosen, even when the picker still names one. */
  const placedProject = (): Project | null => ws.scratch() ? null : chosen();
  /** The choice can be sent: a project, or 临时对话 on a machine that still advertises scratch threads. */
  const placed = () => !!placedProject() || (ws.scratch() && ws.machine()?.id === machine()?.id && advertisesScratch(machine()));
  const available = (): Runtime[] => placedProject()?.runtimes ?? (machine() ? installedRuntimes(machine()!) : []);
  const catalogs = () => (props.catalogs
    ? withProfileOffers(props.catalogs(machine()?.id ?? ""), machine()).filter(c => available().includes(c.runtime))
    : runtimeCatalogs(machine(), available(), s.discoveryPending())).filter(c => !c.disabled);
  const localStarting = () => {
    const st = props.localService?.state().status;
    return st === "starting" || st === "restarting";
  };
  const machineName = () => machine()?.unnamed && machine()?.id === localDevice() ? "这台 Mac" : machine()?.name;
  const localTarget = () => {
    const target = machine()?.id ?? p.machineFilter() ?? chosen()?.machineId ?? scratch()?.machineId;
    return !target || target === localDevice();
  };
  const awaitingInventory = computed(() => {
    const target = machine();
    if (target?.runtimes != null) return false;
    if (localTarget() && props.localService) {
      const status = props.localService.state().status;
      return status === "ready" || localStarting();
    }
    if (target) return true;
    return modelCatalogLoading(null, s.discoveryPending()) ||
      s.machines().some(candidate => (candidate.online || candidate.presenceUnknown) && candidate.runtimes == null);
  });
  const timedOut = signal(false);
  const retryAttempt = signal(0);
  effect(() => {
    retryAttempt();
    timedOut.set(false);
    if (!awaitingInventory()) return;
    const timer = setTimeout(() => timedOut.set(true), 20_000);
    cleanup(() => clearTimeout(timer));
  });
  const timeoutText = () => localTarget() && props.localService
    ? localStarting() ? "本机服务启动超时" : "未收到本机运行时信息"
    : "未收到机器的运行时信息";
  const startupBanner = () => timedOut() && awaitingInventory()
    ? { kind: "failed" as const, text: timeoutText() } : props.localService?.banner();
  const retry = () => {
    retryAttempt.update(n => n + 1);
    if (localTarget() || props.localService?.state().status === "failed") void props.localService?.retry();
    s.source.retryMachineDiscovery?.();
  };
  const enableRuntime = "启用或登录运行时 →";
  const manageRuntimes = () => s.openSettingsSection("runtimes");
  const unavailable = () => {
    if (awaitingInventory()) return timedOut() ? "运行时信息未就绪" : "正在检测运行时…";
    if (localTarget() && props.localService?.state().status === "failed" && machine()?.runtimes == null) return "本机服务没有启动";
    if (machine()?.runtimes != null || (s.machines().length > 0 && s.machines().every(m => m.runtimes != null))) return enableRuntime;
    return "尚未发现可用机器";
  };
  const stored = (machineId: string) => state.models()[machineId] ?? s.modelChoices.machines()[machineId];
  // What was picked last, on any machine: choosing a project on another machine keeps it when that
  // machine's catalog has the same runtime and model.
  const remembered = (machineId: string) => stored(machineId) ?? carriedChoice(catalogs(), state.last());
  const remember = (machineId: string, next: ModelChoice, explicitEffort?: boolean) => {
    const preference = newThreadPreference(next, stored(machineId), explicitEffort);
    state.models.update(saved => ({ ...saved, [machineId]: preference }));
    // Only an effort the user picked travels to another machine; otherwise that model's default applies.
    state.last.set(newThreadPreference(next, undefined, explicitEffort));
    s.modelChoices.rememberMachine(machineId, preference);
  };
  // Keep a draft's implicit default while the daemon retries a failed probe. A different
  // runtime must be explicitly selected before it can receive this message.
  const lastDefault = signal<string | null>(null);
  effect(() => {
    if (codexProbeFailed(machine())) return;
    lastDefault.set(validChoice(catalogs())?.runtime === LOGIN_PROBE_RUNTIME.label ? machine()?.id ?? null : null);
  });
  /** The runtime and model a thread would start with; null when no runtime here can start one. Nothing is made up. */
  const selection = () => {
    const saved = remembered(machine()?.id ?? "");
    if (codexProbeFailed(machine()) && (saved ? saved.runtime === LOGIN_PROBE_RUNTIME.label : lastDefault() === machine()?.id)) return null;
    return validChoice(catalogs(), saved);
  };
  const pickerValue = (): ModelChoice | null => selection() ?? (codexProbeFailed(machine()) ? { runtime: LOGIN_PROBE_RUNTIME.label } : null);
  const requestedMode = signal<PermissionMode | null>(null);
  const modeMenuOpen = signal(false);
  const askingFullAccess = signal(false);
  const currentCaps = () => selection() ? s.permissionCaps(machine()?.id ?? "", selection()!.runtime) : null;
  const modeOptions = () => {
    const caps = currentCaps();
    return caps ? PERMISSION_MODES.filter((m) => offers.mode(caps, m)) : [];
  };
  // What new threads start in: the person's explicit selection when offered, else the contract default (never above cap).
  const activeMode = () => {
    const req = requestedMode();
    const opts = modeOptions();
    if (req && opts.includes(req)) return req;
    return newThreadMode(currentCaps());
  };
  const chooseMode = (mode: PermissionMode) => {
    modeMenuOpen.set(false);
    if (mode === "full_access" && activeMode() !== "full_access") {
      askingFullAccess.set(true);
    } else {
      requestedMode.set(mode);
    }
  };
  effect(() => {
    if (askingFullAccess() && !modeOptions().includes("full_access")) untracked(() => askingFullAccess.set(false));
    if (modeMenuOpen() && modeOptions().length <= 1) untracked(() => modeMenuOpen.set(false));
  });
  const destination = () => newThreadDestination(ws.pickerChoice(), ws);
  const composition = compositionTracker();
  const { paste, pending: readingPaste } = createComposerPaste(s, {
    draft: state.draft,
    machine: () => machine()?.id,
    identity: destination,
    insertText: (text) => { menu.setComposing(false); composition(false); menu.insertText(text); },
  });
  const uploadKey = () => newThreadUploadKey({
    machine: machine(), destination: destination(), selected: selection(), mode: activeMode(),
    attachments: s.newThreadAttachments(),
  });
  const queuedSend = createFirstMessageQueue();
  const startupTarget = () => ({
    machine: machine()?.id ?? p.machineFilter() ?? localDevice(),
    filter: p.machineFilter(),
    destination: ws.pickerChoice() ? destination() : null,
    options: selection() ? newThreadUploadKey({ machine: machine(), destination: "", selected: selection(), mode: activeMode(), attachments: [] }) : null,
  });
  let queuedTarget: ReturnType<typeof startupTarget> | undefined;
  const waitingUploadSend = signal<{ text: string; key: string } | null>(null);
  const hasPayload = () => !!state.draft().trim() || s.newThreadAttachments().length > 0;
  const hasTodoPayload = () => !!state.draft().trim();
  const uploadsBlocked = () => s.failedNewThreadUploads() > 0;
  const ready = () => !readingPaste() && s.canStartThread() && s.connection() === "connected" && !!machine()
    && placed() && ws.complete() && !!selection() && hasPayload() && !uploadsBlocked();
  const canSaveTodo = () => s.newThreadAttachments().length === 0 && !readingPaste() && s.canStartThread() && s.connection() === "connected" && !!machine()
    && placed() && ws.complete() && !!selection() && hasTodoPayload() && !uploadsBlocked();
  const savingTodo = signal(false);
  const canSubmitOrQueue = () => !savingTodo() && (ready() || (!readingPaste() && localStarting() && !timedOut() && hasPayload() && !uploadsBlocked()));
  const needsProject = () => !p.choice() && !ws.scratch() && !awaitingInventory() && !!selection() && hasPayload() && !localStarting();
  const todoError = signal<string | null>(null);

  const attach = async () => {
    const availability = await s.checkAttachmentStorage();
    if (!availability.available) return;
    const picked = await FilePicker.pickFiles({ multiple: true, maxSize: 50_000_000 }).catch(() => []);
    if (!picked.length) return;
    const list = await pendingFromPickedFiles(
      picked.map((f) => ({ name: f.name, type: f.type, size: f.size, file: f.file })),
    );
    void s.addNewThreadAttachments(list, machine()?.id);
  };

  /** The DSH consent this page shows before it signs a creation with the profile: what it was opened for, so a change closes it. */
  const consent = signal<{ text: string; attached: PendingAttachment[]; key: string; profile: ProfileId; sheet: ProfileConsentSheet; todoOnly?: true } | null>(null);
  const consentKey = () => JSON.stringify([machine()?.id ?? "", p.choice() ? threadTarget(p.choice()!) : null, ws.current(), selection()?.runtime ?? ""]);
  // The project, machine or runtime changed while the sheet was open: it closes and nothing is sent.
  effect(() => { const open = consent(); if (open && open.key !== consentKey()) untracked(() => consent.set(null)); });

  const dispatchMessage = async (text: string, attached: PendingAttachment[] = s.newThreadAttachments(), profile?: ProfileId) => {
    const project = placedProject();
    const scratchNow = ws.scratch();
    const target = scratchNow ? { machine: machine()?.id ?? null, project: null } : threadTarget(p.choice()!);
    const selected = selection()!;
    const runtimeId = Object.entries(runtimeNames).find(([, label]) => label === selected.runtime)?.[0];
    if (!target.machine || !runtimeId) return;
    // A runtime that runs only under a profile is created only after the person confirmed the consent sheet, every time.
    const offer = profileOffer(machine() ?? { name: "", runtimes: [] }, runtimeId);
    if (offer && (!offer.offered || profile !== offer.profile)) {
      if (!offer.offered || !machine()) return;
      consent.set({ text, attached, key: consentKey(), profile: offer.profile,
        sheet: consentSheet(offer.profile, machine()!.name, !scratchNow && project ? { kind: "create", project: p.displayName(project) } : { kind: "scratch" },
          machineRelaysQuestions(machine()!, offer.profile)) });
      return;
    }
    const projectPart = scratchNow ? { projectId: null } : ws.projectFields();
    if (!projectPart) return;
    const mode = activeMode();
    const input: NewThread = {
      machineId: target.machine, runtime: runtimeId, ...projectPart, ...(profile !== undefined && { profile }),
      ...(mode && { mode }),
      ...(selected.model && { model: selected.model }),
      ...(selected.effort !== undefined && { effort: selected.effort }),
      ...(selected.fast !== undefined && { fast: selected.fast }) };
    remember(target.machine, selected);
    // What was created is remembered for its project; a toggle never is.
    ws.remember(ws.current() ?? "shared");
    const { ticket: finalTicket, title } = extractTaskFromPrompt(text);
    const finalTitle = finalTicket ? title : "";
    const snapshot = attached.length > 0 ? [...attached] : undefined;
    const started = s.startProjectThread(input, text, { machineId: target.machine, runtime: selected.runtime,
      project: project ? p.displayName(project) : SCRATCH_LABEL, ...(!project && { scratch: true as const }),
      path: project?.path ?? "", branch: project?.branch ?? "",
      model: selected.model ?? "默认模型", mode: modeLabel() }, snapshot);
    if (s.view() === "thread") {
      state.draft.set("");
      todoError.set(null);
      if (snapshot) s.clearNewThreadAttachments({ keepLocal: true });
    }
    const created = await started.catch(() => undefined);
    const threadId = created?.thread;
    if (threadId && (finalTitle || finalTicket)) {
      const boundedTitle = finalTitle ? [...finalTitle].slice(0, TITLE_MAX).join("") : undefined;
      void s.applyInitialTaskMeta(threadId, {
        ...(boundedTitle ? { title: boundedTitle } : {}),
        ...(finalTicket ? { ticket: finalTicket } : {}),
      });
    }
  };

  const saveTodo = async (profile?: ProfileId) => {
    if (!canSaveTodo() || savingTodo()) return;
    const project = placedProject();
    const scratchNow = ws.scratch();
    const target = scratchNow ? { machine: machine()?.id ?? null, project: null } : threadTarget(p.choice()!);
    const selected = selection()!;
    const runtimeId = Object.entries(runtimeNames).find(([, label]) => label === selected.runtime)?.[0];
    if (!target.machine || !runtimeId) return;
    const offer = profileOffer(machine() ?? { name: "", runtimes: [] }, runtimeId);
    if (offer && (!offer.offered || profile !== offer.profile)) {
      if (!offer.offered || !machine()) return;
      consent.set({ text: state.draft().trim(), attached: [], key: consentKey(), profile: offer.profile, todoOnly: true,
        sheet: consentSheet(offer.profile, machine()!.name, !scratchNow && project ? { kind: "create", project: p.displayName(project) } : { kind: "scratch" },
          machineRelaysQuestions(machine()!, offer.profile)) });
      return;
    }
    const { ticket: ticketValue, title } = extractTaskFromPrompt(state.draft());
    const titleValue = [...(title || ticketValue || "")].slice(0, TITLE_MAX).join("");
    const projectPart = scratchNow ? { projectId: null } : ws.projectFields();
    if (!projectPart) return;
    const mode = activeMode();
    const input: NewThread = {
      machineId: target.machine, runtime: runtimeId, ...projectPart, ...(profile !== undefined && { profile }),
      ...(mode && { mode }),
      ...(selected.model && { model: selected.model }),
      ...(selected.effort !== undefined && { effort: selected.effort }),
      ...(selected.fast !== undefined && { fast: selected.fast }) };
    remember(target.machine, selected);
    // What was created is remembered for its project; a toggle never is.
    ws.remember(ws.current() ?? "shared");
    savingTodo.set(true);
    todoError.set(null);
    const savedDraft = state.draft();
    try {
      await s.createTodoThread({
        thread: input,
        ...(titleValue && { title: titleValue }),
        ...(ticketValue && { ticket: ticketValue }),
        ...(savedDraft.trim() && { notes: savedDraft.trim() }),
      });
      if (state.draft() === savedDraft) state.draft.set("");
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : "";
      switch (code) {
        case "list_behind": todoError.set("设备列表仍在同步，请稍后再保存待做任务。"); break;
        case "unknown_project": todoError.set("项目已不可用，请重新选择项目。"); break;
        case "not_readable": todoError.set("机器无法读取项目目录，请检查访问权限。"); break;
        case "busy": case "mailbox_full": case "not_sent": todoError.set("机器或连接暂时繁忙，请稍后再保存。"); break;
        default: todoError.set("待做任务保存结果未确认，请先查看任务列表。");
      }
    } finally {
      savingTodo.set(false);
    }
  };

  // Auto-send once all pending new-thread attachments finish encrypting & uploading.
  // A change cancels the original submission, even if the target later returns.
  effect(() => {
    const held = waitingUploadSend();
    if (!held) return;
    if (readingPaste() || uploadsBlocked() || state.draft().trim() !== held.text || held.key !== uploadKey()) {
      waitingUploadSend.set(null);
      return;
    }
    if (!s.newThreadUploadsOpen() && ready()) {
      waitingUploadSend.set(null);
      void dispatchMessage(held.text);
    }
  });

  // Expire a queued startup send independently of the inventory timer. Keep the draft.
  effect(() => {
    if (!queuedSend.pending()) return;
    const timer = setTimeout(() => queuedSend.clear(), 20_000);
    cleanup(() => clearTimeout(timer));
  });
  effect(() => {
    const pending = queuedSend.pending();
    if (!pending) return;
    const expected = queuedTarget;
    const current = startupTarget();
    // Only the local service may fill in a missing target, and only with its
    // automatic temporary directory. A project selection always needs a new send.
    if (!expected || current.filter !== expected.filter ||
        (expected.machine ? expected.machine !== current.machine : current.machine && current.machine !== localDevice()) ||
        (expected.destination ? expected.destination !== current.destination : !!p.choice()) ||
        (expected.options && current.options !== expected.options) ||
        (!localStarting() && props.localService?.state().status !== "ready") ||
        !["connecting", "connected"].includes(s.connection()) || timedOut() || codexProbeFailed(machine()) && !selection() ||
        readingPaste() || s.newThreadAttachments().length || state.draft().trim() !== pending.text) {
      queuedSend.clear();
      return;
    }
    if (ready() && props.localService?.state().status === "ready") {
      const taken = untracked(() => queuedSend.take());
      if (taken) void dispatchMessage(taken.text);
    }
  });

  const submit = async () => {
    const text = state.draft().trim();
    const attached = s.newThreadAttachments();
    if ((!text && attached.length === 0) || uploadsBlocked()) return;
    menu.setComposing(false);
    composition(false);
    if (!canSubmitOrQueue()) return;
    queuedSend.clear();
    if (attached.length && (s.newThreadUploadsOpen() || !ready())) {
      waitingUploadSend.set({ text, key: uploadKey() });
    } else if (ready()) {
      await dispatchMessage(text, attached);
    } else {
      queuedTarget = startupTarget();
      queuedSend.enqueue(text);
    }
  };
  const modeLabel = () => activeMode() ? MODE_LABEL[activeMode()!] : "需审批";
  const locationLabel = () => {
    const c = ws.pickerChoice();
    if (!c) return machineName() ? `${machineName()}，选择项目` : "选择项目";
    if (c.kind === "none" || ws.scratch()) return `${SCRATCH_LABEL}，${machine()?.name ?? ""}`;
    return `${p.displayName(c.project)}，${machine()?.name ?? ""}`;
  };
  let input: InputRef | undefined;
  let cardRef: ViewRef | undefined;
  const cardWidth = signal(0);
  const modelOpenRequest = signal(0);
  const localCommands = () => buildLocalCommands({
    canModel: !!pickerValue(),
    canMode: modeOptions().length > 1,
    canNew: false,
    stopState: "omit",
    canTerminal: false,
  });
  // Return follows the chat preference, as in a thread: it sends, or with ⌘↵ chosen it breaks the line and ⌘↵ sends.
  const enterSends = () => platform.desktop && s.preferences.state().value.device.sendShortcut !== "command_enter";
  // NewThread has no threadId yet so §5.6 fs.listTree is unavailable; only `/` local commands are offered here.
  const menu = createComposerMenu({
    draft: state.draft,
    setDraft: (value) => state.draft.set(value),
    getInput: () => input,
    commands: localCommands,
    onCommand: (id) => {
      if (id === "model") modelOpenRequest.update((n) => n + 1);
      else if (id === "mode" && modeOptions().length > 1) modeMenuOpen.set(true);
    },
    covered: () => Boolean(props.covered?.()) || s.chatSettingsOpen() || p.open() || modeMenuOpen() || askingFullAccess() || modalHeld(),
    enterInsertsNewline: () => !enterSends(),
    testIDPrefix: "new-thread-menu",
  });
  const placeholder = () => composerPlaceholder({
    kind: "new",
    canMentionFiles: false,
    canSlashCommands: menu.canSlashCommands(),
  });
  bindShortcut("project-picker", p.toggle);
  // ⌘↵ sends from this page with either preference: it is the send key with ⌘↵ chosen, and this page has no other way of sending.
  bindShortcut("send", () => { if (menu.composing() || menu.handleSubmitKey()) return; void submit(); }, { prefs: { commandEnter: true } });
  return (
    <View testID="new-thread-view" class="relative min-h-0 flex-1">
      {/* Leave room below the card for the model popover. Its open state never participates in layout. */}
      <Scroll class="min-h-0 flex-1" contentClass={`items-center pb-8 ${mobile() ? "px-4" : "px-8"}`}
        contentStyle={{ paddingTop: Math.min(88, Math.max(8, windowSize().height - 650)) }}>
      <View class="w-full max-w-[600px] gap-4">
        <View class="items-center pb-0.5">
          <Text class="text-center text-2xl font-medium leading-8 text-title">{placedProject() ? `要在 ${p.displayName(placedProject()!)} 里做什么？` : "想做什么？"}</Text>
        </View>
        <View class="gap-2">
          <View ref={(v) => { cardRef = v; }} onLayout={({ bounds }) => cardWidth.set(bounds.size.width)} class="rounded-2xl border border-border bg-surface shadow-xs">
            <StorageUnavailableBanner store={s} />
            <If when={s.newThreadAttachments().length > 0}>
              <AttachmentListTray
                testID="new-thread-attachments"
                items={s.newThreadAttachments}
                sending={() => !!waitingUploadSend()}
                onRetry={(id) => void s.retryNewThreadAttachment(id, machine()?.id)}
                onRemove={(id) => s.removeNewThreadAttachment(id)}
              />
            </If>
            <View ref={measured("desk:newthread-input")} class="px-4 pb-1.5 pt-3.5">
              <Input ref={(ref) => { input = ref; }} testID="new-thread-input" accessibilityLabel="任务" multiline autoFocus autoCorrect={false}
                placeholder={placeholder()} value={state.draft()}
                pasteBehavior="report" onPaste={event => void paste(event, input)}
                submitBehavior={enterSends() ? "submit" : "newline"}
                onChange={({ value }) => menu.onChange(value)}
                onSelectionChange={menu.onSelectionChange}
                onCaretMove={menu.onCaretMove}
                onCompositionChange={({ composing }) => { menu.setComposing(composing); composition(composing); }}
                onFocus={menu.onFocus}
                onBlur={() => { menu.onBlur(); composition(false); }}
                onSubmit={() => {
                  if (platform.desktop) { menu.setComposing(false); composition(false); }
                  if (!menu.handleSubmitKey()) void submit();
                }}
                class="h-16 text-sm leading-[22px] text-body placeholder:text-helper" />
            </View>
            <ComposerMenuPopup controller={menu} anchorRef={() => cardRef} width={cardWidth} />
            <View class="flex-row items-center gap-1 px-3 pb-3">
              <View
                role="button"
                testID="new-thread-attach"
                accessibilityLabel="添加附件"
                tooltip="添加附件"
                onPress={() => void attach()}
                focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
                class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"
              >
                <Image src={paperclip} style={{ width: 14, height: 14, tintColor: token("subtitle") }} />
              </View>
              <View class="min-w-0 flex-1" />
              <If when={waitingUploadSend() && !uploadsBlocked()}>
                <Text testID="new-thread-send-waiting" class="mr-1 min-w-0 shrink truncate text-xs text-description">
                  附件上传完成后发送
                </Text>
              </If>
              <If when={sendBlockedHint(s.failedNewThreadUploads())}>
                {(hint) => (
                  <Text testID="new-thread-send-blocked" class="mr-1 min-w-0 shrink truncate text-xs text-description">
                    {hint()}
                  </Text>
                )}
              </If>
              {/* A machine with no usable runtime says so; no runtime is made up for it. */}
              <If when={pickerValue()} else={
                <View testID="runtime-pill" role="button" disabled={unavailable() !== enableRuntime} accessibilityLabel={`模型：${unavailable()}`}
                  onPress={manageRuntimes} class="h-8 shrink-0 flex-row items-center rounded-full px-2.5"
                  classList={{ "bg-warning-bg": unavailable() === enableRuntime }}>
                  <Text class={`shrink-0 whitespace-nowrap text-[13px] ${unavailable() === enableRuntime ? "text-warning-fg" : "text-helper"}`}>{unavailable()}</Text>
                </View>}>
                {(value) => <ModelPicker testID="runtime-pill" machine={machine()?.name ?? "目标机器"} catalogs={catalogs()} value={value()}
                  allowRuntimeDefault inventory={machine()} onManage={manageRuntimes} onRecheck={id => recheckRuntimes(s, id)} openRequest={modelOpenRequest} onSelect={(next, explicitEffort) => {
                    const id = machine()?.id;
                    if (id) remember(id, next, explicitEffort);
                  }} />}
              </If>
              <If when={canSaveTodo() || savingTodo()}>
                <Button
                  testID="save-todo-thread"
                  compact
                  variant="tertiary"
                  label={savingTodo() ? "保存中…" : "存为待做"}
                  disabled={!canSaveTodo() || savingTodo()}
                  onPress={() => void saveTodo()}
                />
              </If>
              <View role="button" testID="start-project-thread" accessibilityLabel="发送" disabled={!canSubmitOrQueue()}
                onPress={() => void submit()} class="h-8 w-8 shrink-0 items-center justify-center rounded-full focus:border-2 focus:border-primary"
                classList={{ "bg-primary": canSubmitOrQueue(), "bg-fill-medium": !canSubmitOrQueue() }}>
                <Icon name="arrowUp" size={16} color={token("primary-foreground")} />
              </View>
            </View>
          </View>
          <If when={needsProject()}>
            <Button testID="new-thread-pick-destination" label={p.scratchOffered() ? "选择项目或临时目录后发送" : "选择项目后发送"} compact variant="tertiary" onPress={p.show} />
          </If>
          <If when={todoError()}>
            {(err) => <Text testID="new-thread-todo-error" class="px-3 text-xs text-danger">{err()}</Text>}
          </If>
          <If when={startupBanner()}>
            {(b) => (
              <View testID="local-startup-status" class="flex-row items-center justify-between gap-2 px-2">
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <If when={b().kind === "starting"}><Spinner size={12} /></If>
                  <Text
                    testID="local-startup-status-text"
                    class={`min-w-0 flex-1 text-xs leading-4 ${b().kind === "failed" ? "text-danger" : "text-description"}`}
                  >
                    {queuedSend.pending() && b().kind === "starting" ? `${b().text} 已暂存消息，就绪后自动发送` : b().text}
                  </Text>
                </View>
                <If when={b().kind === "failed"}>
                  <Button
                    testID="local-startup-retry"
                    label="重试"
                    compact
                    variant="tertiary"
                    disabled={localTarget() && props.localService?.busy() === true}
                    onPress={retry}
                  />
                </If>
              </View>
            )}
          </If>
          <View ref={measured("desk:newthread-row")} class="flex-row items-start justify-between gap-2 px-1">
            <View ref={measured("desk:newthread-loc")} role="button" testID="location-pill" accessibilityLabel={`位置：${locationLabel()}`}
              accessibilityState={{ expanded: p.open() }} onPress={p.toggle} class="min-h-8 min-w-0 shrink flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-2xl px-2 py-1 active:bg-fill-weak focus:bg-fill">
              <View class="min-w-0 max-w-full flex-row items-center gap-1.5">
                <View class="shrink-0"><Icon name="monitor" size={13} color={token("description")} /></View>
                <Text class="min-w-0 shrink text-xs text-description">{machineName() ?? "选择机器"}</Text>
              </View>
              <Text class="shrink-0 text-xs text-description">/</Text>
              <View class="min-w-0 max-w-full shrink flex-row items-center gap-1.5">
                <View class="shrink-0"><Icon name="folder" size={13} color={token("description")} /></View>
                <Text class="min-w-0 shrink truncate text-xs text-description">{placedProject() ? p.displayName(placedProject()!) : ws.scratch() ? SCRATCH_LABEL : "选择项目"}</Text>
              </View>
            </View>
            <If
              when={modeOptions().length > 1}
              else={
                <View ref={measured("desk:newthread-mode")} accessible testID="new-thread-mode" accessibilityLabel={`运行模式：${modeLabel()}`} class="h-8 shrink-0 flex-row items-center gap-1 px-2">
                  <View class="shrink-0">
                    <Icon name={activeMode() ? MODE_ICON[activeMode()!] : "shield"} size={13} color={activeMode() ? (modeTint(activeMode()!) ?? token("description")) : token("description")} />
                  </View>
                  <Text class="text-xs" classList={{ "text-description": activeMode() !== "full_access", "text-danger": activeMode() === "full_access" }}>{modeLabel()}</Text>
                </View>
              }
            >
              <Menu placement="bottom" align="end" offset={6} open={modeMenuOpen()} onOpenChange={({ open }) => modeMenuOpen.set(open)}
                popupClass="min-w-[280px] max-w-[360px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md"
                trigger={
                  <View ref={measured("desk:newthread-mode")} role="button" testID="new-thread-mode"
                    accessibilityLabel={`运行模式：${modeLabel()}`} accessibilityState={{ expanded: modeMenuOpen() }}
                    focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
                    class="h-8 shrink-0 flex-row items-center gap-1 rounded-full px-2 hover:bg-fill-weak active:bg-fill">
                    <View class="shrink-0">
                      <Icon name={activeMode() ? MODE_ICON[activeMode()!] : "shield"} size={13} color={activeMode() ? (modeTint(activeMode()!) ?? token("description")) : token("description")} />
                    </View>
                    <Text class="shrink-0 text-xs" classList={{ "text-description": activeMode() !== "full_access", "text-danger": activeMode() === "full_access" }}>{modeLabel()}</Text>
                    <View class="shrink-0"><Icon name="chevronDown" size={12} color={token("description")} /></View>
                  </View>
                }>
                <Each of={modeOptions()} key={(mode) => mode}>
                  {(mode) => (
                    <MenuItem testID={`new-thread-mode-option:${mode()}`} role="menuitemradio" checked={activeMode() === mode()}
                      accessibilityLabel={`${MODE_LABEL[mode()]}，${modeMenuDescription(mode(), true, selection()?.runtime)}`}
                      onSelect={() => chooseMode(mode())}
                      class="min-h-11 flex-row items-start gap-2 rounded-lg px-2 py-1.5 active:bg-fill-weak"
                      classList={{ "bg-fill-weak": activeMode() === mode() }}>
                      <View class="mt-0.5 w-5 shrink-0 items-center">
                        <Icon name={MODE_ICON[mode()]} size={16} color={mode() === "full_access" ? ink.danger : ink.subtitle} />
                      </View>
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-sm font-medium text-title">{MODE_LABEL[mode()]}</Text>
                        <Text testID={`new-thread-mode-desc:${mode()}`} class="text-xs leading-4 text-description">
                          {modeMenuDescription(mode(), true, selection()?.runtime)}
                        </Text>
                      </View>
                      <View class="mt-0.5 w-5 shrink-0 items-center">
                        <If when={activeMode() === mode()}><Icon name="check" size={16} color={ink.title} /></If>
                      </View>
                    </MenuItem>
                  )}
                </Each>
              </Menu>
            </If>
          </View>
          <If when={ws.shown()}>
            <WorkspaceSegments ws={ws} />
          </If>
          <If when={placed() && !machine()?.online}>
            <Text testID="queued-note" class="px-3 text-sm text-description">{s.canStartThread() && s.connection() !== "connected" ? "连接中继后可发送任务" : `${machine()?.name ?? ""} 离线，任务会在它上线后发送`}</Text>
          </If>
          {/* A project registered from the palette stays chosen while its machine has not listed it yet. */}
          <If when={chosen() ? p.registration(chosen()!) : null}>
            {(state) => <Text testID={`project-${state()}`} class="px-3 text-sm text-description">
              {state() === "pending" ? `等待 ${machine()?.name ?? "机器"} 确认登记` : `${machine()?.name ?? "机器"} 还没有确认登记这个项目`}
            </Text>}
          </If>
          {/* The machine stopped advertising scratch threads after it was chosen: nothing is sent to it. */}
          <If when={ws.scratch() && !!machine() && !placed()}><Text testID="scratch-unsupported" class="px-3 text-sm text-description">{scratchUnsupportedText}</Text></If>
        </View>
      </View>
      </Scroll>
      <If when={consent()}>
        {(open) => (
          <Modal id="new-thread-profile-consent" title={open().sheet.title} close={() => consent.set(null)} height={560} constrainHeight footer={
            <View class="shrink-0 flex-row justify-end gap-2">
              <Button testID="new-thread-profile-cancel" label={open().sheet.cancel} variant="tertiary" onPress={() => consent.set(null)} />
              <Button testID="new-thread-profile-confirm" label={open().sheet.confirm} variant="primary" onPress={() => {
                const shown = consent();
                // The Return or click that ends an input method's composition is not a decision; a sheet opened for another
                // project, machine or runtime never signs.
                if (!shown || imeComposing() || shown.key !== consentKey()) return;
                consent.set(null);
                if (shown.todoOnly) void saveTodo(shown.profile);
                else void dispatchMessage(shown.text, shown.attached, shown.profile);
              }} />
            </View>
          }>
            <Text class="text-sm leading-[22px] text-body">{open().sheet.intro}</Text>
            <Bullets lines={open().sheet.lines} />
            <Text class="text-xs leading-5 text-description">{open().sheet.footer}</Text>
          </Modal>
        )}
      </If>
      <Dialog open={askingFullAccess()} onOpenChange={({ open }) => { if (!open) askingFullAccess.set(false); }}
        accessibilityLabel="切换到完全放行" backdropClass="bg-overlay"
        style={{ width: Math.min(440, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 440) / 2), marginTop: Math.max(24, (windowSize().height - 220) / 2 + 16) }}
        class="max-w-full gap-4 rounded-2xl bg-surface p-6 shadow-lg">
        <Text class="text-base font-medium text-title">切换到完全放行</Text>
        <Text class="text-sm leading-6 text-body">{modeConfirmation("full_access", selection()?.runtime) ?? "智能体会直接运行命令、修改文件，不再逐条询问。"}</Text>
        <View class="flex-row justify-end gap-2">
          <Button testID="new-thread-mode-full-cancel" label="取消" variant="tertiary" onPress={() => askingFullAccess.set(false)} />
          <Button testID="new-thread-mode-full-confirm" label="完全放行" variant="danger"
            onPress={() => {
              if (imeComposing() || !modeOptions().includes("full_access")) return;
              requestedMode.set("full_access");
              askingFullAccess.set(false);
            }} />
        </View>
      </Dialog>
      <If when={!mobile() && p.open() && !s.chatSettingsOpen()}>
        <Dialog open accessibilityLabel="选择项目" onOpenChange={({ open }) => { if (!open) p.hide(); }}
          backdropClass="bg-overlay"
          style={{ width: Math.min(640, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 640) / 2), marginTop: Math.max(24, (windowSize().height - 560) / 2) }}>
          <ProjectPicker picker={p} machines={s.machines()} />
        </Dialog>
      </If>
      <If when={mobile()}>
        <Sheet open={p.open()} side="bottom" closeOnSwipe accessibilityLabel="选择项目"
          popupClass="rounded-t-2xl bg-surface" backdropClass="bg-overlay" onOpenChange={({ open }) => { if (!open) p.hide(); }}>
          <View testID="project-sheet" class="pb-3">
            <View class="flex-row items-center justify-between px-4 pt-3"><Text class="text-base font-medium text-title">选择项目</Text><Button testID="project-sheet-close" label="关闭" variant="tertiary" onPress={p.hide} /></View>
            <If when={p.open()}>{() => <ProjectPicker picker={p} machines={s.machines()} sheet />}</If>
          </View>
        </Sheet>
      </If>
    </View>
  );
}

/** 新工作树 · 主目录 · 临时对话 under the composer. 新工作树 is disabled with its reason on a machine without worktrees; 临时对话
 * is there only where the machine advertises scratch threads. 主目录 says how many synced threads already work in the
 * checkout and warns when some run: information only, sending is never blocked. */
function WorkspaceSegments(props: { ws: WorkspaceChoiceModel }) {
  const ws = props.ws;
  const glide = segmentGlide();
  const others = () => ws.sharers().length;
  const running = () => ws.running().length;
  const label = (id: string) => id === "shared" ? sharedLabel(others()) : WORKSPACE_CHOICE_LABEL[id as keyof typeof WORKSPACE_CHOICE_LABEL];
  return (
    <View class="gap-1.5 px-3">
      <View testID="new-thread-workspace" role="radiogroup" accessibilityLabel="工作区" class="flex-row flex-wrap items-center gap-2">
        <Scroll horizontal class="max-w-full shrink" contentClass={glide.railClass}>
          <View class={glide.thumbClass} style={glide.style()} />
          <Each of={ws.options()} key={(option) => option.id}>
            {(option) => {
              const selected = () => ws.current() === option().id;
              const binding = glide.item(selected, () => !!option().disabled);
              return (
                <View role="radio" testID={`new-thread-workspace:${option().id}`} accessibilityLabel={`工作区：${label(option().id)}`}
                  accessibilityState={{ checked: selected(), selected: selected(), disabled: option().disabled }} disabled={option().disabled}
                  tooltip={option().reason ?? (option().id === "shared" && others() > 0 ? SHARING_LIMITS : undefined)}
                  onPress={() => { if (!option().disabled) ws.set(option().id); }}
                  focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}
                  {...binding} class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-[6px] px-2.5"
                  classList={{ "hover:bg-fill": !selected() && !option().disabled, "opacity-40": option().disabled }}>
                  <If when={option().id === "worktree"}><Icon name="branch" size={12} color={token(selected() ? "title" : "subtitle")} /></If>
                  <Text class={`shrink-0 text-xs tabular-nums ${segmentLabel(selected())}`}>{label(option().id)}</Text>
                  <If when={option().id === "shared" && running() > 0}>
                    <View testID="new-thread-workspace-running" accessibilityLabel="有线程正在主目录运行" class="h-1.5 w-1.5 rounded-full bg-warning" />
                  </If>
                </View>
              );
            }}
          </Each>
        </Scroll>
        <If when={ws.dirtyDefault()}>
          <Text testID="new-thread-worktree-reason" class="text-xs text-warning-fg">{DIRTY_WORKTREE_REASON}</Text>
        </If>
      </View>
      <If when={ws.current() === "shared" ? runningWarning(running()) : null}>
        {(warning) => <Text testID="new-thread-shared-warning" class="text-xs text-warning-fg" tooltip={SHARING_LIMITS}>{warning()}</Text>}
      </If>
      <If when={ws.current() === "worktree" && ws.base()}><BaseControl ws={ws} /></If>
      <If when={ws.current() === "attach"}><AttachPicker ws={ws} /></If>
    </View>
  );
}
