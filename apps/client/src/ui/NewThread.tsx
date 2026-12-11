// New thread composition from Desktop-Model-Picker.png.
import { cleanup, effect, Image, type InputRef, Picker as FilePicker, platform, signal, Text, token, untracked, View, type ViewRef, windowSize } from "nsh";
import paperclip from "../../assets/icons/paperclip.svg";
import { Dialog, Input, Sheet } from "nsh/base";
import type { NewThread } from "../commands/types";
import { pendingFromPickedFiles } from "../data/attachment-storage";
import { buildLocalCommands, composerPlaceholder } from "../data/composer-menu";
import { DIRTY_WORKTREE_REASON, WORKSPACE_CHOICE_LABEL } from "../data/new-thread-workspace";
import type { Project } from "../data/projects";
import { runningWarning, sharedLabel, SHARING_LIMITS } from "../data/workspace-sharing";
import { createWorkspaceChoice, type WorkspaceChoiceModel } from "./newThreadWorkspace";
import { AttachPicker, BaseControl } from "./AttachWorkspace";
import { runtimeNames } from "../data/runtime-labels";
import type { Machine, PendingAttachment, Runtime } from "../data/types";
import { carriedChoice, installedRuntimes, modelCatalogLoading, newThreadPreference, previewMachine, runtimeCatalogs, validChoice, withProfileOffers, type ModelCatalog, type ModelChoice } from "../models";
import { consentSheet, machineRelaysQuestions, profileOffer, type ProfileConsentSheet } from "../data/native-profiles";
import type { ProfileId } from "@bosun/protocol";
import { Bullets, Modal } from "./settings/AccountPage";
import { threadTarget, type Picker } from "../projects/picker";
import { advertisesScratch, SCRATCH_LABEL, scratchUnsupportedText } from "../projects/scratch";
import type { Store } from "../store";
import { ComposerMenuPopup, createComposerMenu } from "./ComposerMenu";
import { Button, Icon } from "./kit";
import { measured } from "./measure";
import { modalHeld } from "./modalGuard";
import { AttachmentListTray, StorageUnavailableBanner } from "./media/Attachments";
import { sendBlockedHint } from "./media/model";
import { ModelPicker } from "./ModelPicker";
import { MODE_ICON } from "./ModePicker";
import { newThreadMode } from "../data/modePicker";
import { MODE_LABEL } from "../data/permissions";
import { extractTaskFromPrompt, ticketEdit } from "../data/sidebar-tasks";
import { TITLE_MAX, TITLE_TOO_LONG, titleEdit } from "../data/thread-actions";
import { createFirstMessageQueue, type LocalService } from "./local-service/service";
import { ProjectPicker } from "./ProjectPicker";
import { compositionTracker, imeComposing } from "./ime";
import { bindShortcut } from "./shortcuts";
import { Spinner } from "./kit";

export function createNewThreadState() {
  return {
    draft: signal(""),
    ticket: signal(""),
    title: signal(""),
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
  const composerAtBottom = signal(false);
  let modelOpen = false;
  let pointerDown = false;
  let centerFrame: number | undefined;
  const centerComposer = () => {
    if (modelOpen || !composerAtBottom() || centerFrame !== undefined) return;
    // The popover dismisses on pointer down. Keep the pressed control in
    // place until NSH has handled the release and dispatched its press.
    centerFrame = requestAnimationFrame(() => {
      centerFrame = undefined;
      if (!modelOpen && !pointerDown) composerAtBottom.set(false);
    });
  };
  const modelOpenChanged = (open: boolean) => {
    modelOpen = open;
    if (open) composerAtBottom.set(true);
    else centerComposer();
  };
  const releasePointer = () => {
    pointerDown = false;
    centerComposer();
  };
  cleanup(() => {
    if (centerFrame !== undefined) cancelAnimationFrame(centerFrame);
  });
  const mobile = () => platform.os === "ios" || windowSize().width < 600;
  cleanup(p.observe());
  const chosen = (): Project | null => {
    const c = p.choice();
    return c?.kind === "project" ? c.project : null;
  };
  /** 新工作树 · 主目录 · 临时对话 over the picker's choice (ui/newThreadWorkspace). */
  const ws = createWorkspaceChoice(s, () => p);
  /** The project the thread would run in: none while 临时对话 is chosen, even when the picker still names one. */
  const placedProject = (): Project | null => ws.scratch() ? null : chosen();
  // The machine a thread would run on. Before a project is chosen the composer already shows that
  // machine's runtimes: the palette's machine filter, else the first reachable machine that has one.
  // That automatic pick is kept while the machine still has a runtime, so it never changes under the
  // user when another machine goes offline or comes online. `auto` records it; reading never writes.
  const auto = signal<string | null>(null);
  effect(() => {
    if (p.machineFilter() || chosen()) return;
    const pick = previewMachine(s.machines(), null, untracked(auto))?.id ?? null;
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
    return project ? s.machine(project.machineId) : previewMachine(s.machines(), p.machineFilter(), auto());
  };
  /** The choice can be sent: a project, or 临时对话 on a machine that still advertises scratch threads. */
  const placed = () => !!placedProject() || (ws.scratch() && !!(scratch()?.machineId ?? chosen()?.machineId) && advertisesScratch(machine()));
  const available = (): Runtime[] => placedProject()?.runtimes ?? (machine() ? installedRuntimes(machine()!) : []);
  // DSH is offered only where the machine's verified inventory advertises its execution profile; otherwise it says why.
  const catalogs = () => withProfileOffers(props.catalogs?.(machine()?.id ?? "") ?? runtimeCatalogs(machine(), available(), s.discoveryPending()), machine())
    .map(c => ({ ...c, disabled: c.disabled || !available().includes(c.runtime) }));
  const unavailable = () => modelCatalogLoading(machine(), s.discoveryPending()) ? "正在读取模型…" : "无可用运行时";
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
  /** The runtime and model a thread would start with; null when no runtime here can start one. Nothing is made up. */
  const selection = () => validChoice(catalogs(), remembered(machine()?.id ?? ""));
  const queuedSend = createFirstMessageQueue();
  const waitingUploadSend = signal<{ text: string } | null>(null);
  const localStarting = () => {
    const st = props.localService?.state().status;
    return st === "starting" || st === "restarting";
  };
  const hasPayload = () => !!state.draft().trim() || s.newThreadAttachments().length > 0;
  const hasTodoPayload = () => !!state.ticket().trim() || !!state.title().trim() || !!state.draft().trim();
  const uploadsBlocked = () => s.failedNewThreadUploads() > 0;
  const ready = () => s.canStartThread() && s.connection() === "connected" && !!machine()
    && placed() && ws.complete() && !!selection() && hasPayload() && !uploadsBlocked();
  const canSaveTodo = () => s.canStartThread() && s.connection() === "connected" && !!machine()
    && placed() && ws.complete() && !!selection() && hasTodoPayload() && !uploadsBlocked();
  const canSubmitOrQueue = () => ready() || (localStarting() && hasPayload() && !uploadsBlocked());
  const savingTodo = signal(false);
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
    const input: NewThread = {
      machineId: target.machine, runtime: runtimeId, ...projectPart, ...(profile !== undefined && { profile }),
      ...(selected.model && { model: selected.model }),
      ...(selected.effort !== undefined && { effort: selected.effort }),
      ...(selected.fast !== undefined && { fast: selected.fast }) };
    remember(target.machine, selected);
    // What was created is remembered for its project; a toggle never is.
    ws.remember(ws.current() ?? "shared");
    const extracted = extractTaskFromPrompt(text);
    const explicitTicket = state.ticket().trim();
    const explicitTitle = state.title().trim();
    const finalTicket = explicitTicket || extracted.ticket || "";
    const finalTitle = explicitTitle || (explicitTicket && extracted.title ? extracted.title : "");
    const snapshot = attached.length > 0 ? [...attached] : undefined;
    const started = s.startProjectThread(input, text, { machineId: target.machine, runtime: selected.runtime,
      project: project ? p.displayName(project) : SCRATCH_LABEL, ...(!project && { scratch: true as const }),
      path: project?.path ?? "", branch: project?.branch ?? "",
      model: selected.model ?? "默认模型", mode: modeLabel() }, snapshot);
    if (s.view() === "thread") {
      state.draft.set("");
      state.ticket.set("");
      state.title.set("");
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
    const extracted = extractTaskFromPrompt(state.draft());
    const ticketValue = state.ticket().trim() || extracted.ticket || "";
    const explicitTitle = state.title().trim();
    if (explicitTitle) {
      const checkTitle = titleEdit(explicitTitle);
      if (!checkTitle.ok && checkTitle.reason === "too_long") {
        todoError.set(TITLE_TOO_LONG);
        return;
      }
    }
    const rawTitle = explicitTitle || extracted.title || ticketValue;
    const titleValue = rawTitle ? [...rawTitle].slice(0, TITLE_MAX).join("") : "";
    if (ticketValue) {
      const checkTicket = ticketEdit(ticketValue);
      if (!checkTicket.ok) {
        todoError.set(checkTicket.reason === "too_long" ? "Ticket 编号最多 64 个字" : "Ticket 编号不能包含控制字符");
        return;
      }
    }
    const projectPart = scratchNow ? { projectId: null } : ws.projectFields();
    if (!projectPart) return;
    const input: NewThread = {
      machineId: target.machine, runtime: runtimeId, ...projectPart, ...(profile !== undefined && { profile }),
      ...(selected.model && { model: selected.model }),
      ...(selected.effort !== undefined && { effort: selected.effort }),
      ...(selected.fast !== undefined && { fast: selected.fast }) };
    remember(target.machine, selected);
    // What was created is remembered for its project; a toggle never is.
    ws.remember(ws.current() ?? "shared");
    savingTodo.set(true);
    todoError.set(null);
    try {
      await s.createTodoThread({
        thread: input,
        ...(titleValue && { title: titleValue }),
        ...(ticketValue && { ticket: ticketValue }),
        ...(state.draft().trim() && { notes: state.draft().trim() }),
      });
      state.draft.set("");
      state.ticket.set("");
      state.title.set("");
    } catch {
      todoError.set("没能保存待做任务，请重试。");
    } finally {
      savingTodo.set(false);
    }
  };

  // Auto-send once all pending new-thread attachments finish encrypting & uploading.
  // Clear the hold if uploads fail, attachments are emptied, or the user edits the draft.
  effect(() => {
    const held = waitingUploadSend();
    const currentDraft = state.draft().trim();
    const currentAttachments = s.newThreadAttachments();
    if (!held) return;
    if (s.failedNewThreadUploads() > 0 || currentAttachments.length === 0 || currentDraft !== held.text) {
      waitingUploadSend.set(null);
      return;
    }
    if (!s.newThreadUploadsOpen() && ready()) {
      waitingUploadSend.set(null);
      void dispatchMessage(held.text);
    }
  });

  // P3.A.3: If the user typed and sent while local bosund was still starting, auto-send the moment it's ready!
  effect(() => {
    const pending = queuedSend.pending();
    if (!pending) return;
    if (s.canStartThread() && s.connection() === "connected" && !!machine() && placed() && !!selection() && !s.newThreadUploadsOpen() && !uploadsBlocked()) {
      const taken = untracked(() => queuedSend.take());
      if (taken) void dispatchMessage(taken.text);
    }
  });

  const submit = async () => {
    const text = state.draft().trim();
    const attached = s.newThreadAttachments();
    if ((!text && attached.length === 0) || uploadsBlocked()) return;
    menu.setComposing(false);
    if (ready()) {
      if (s.newThreadUploadsOpen()) {
        waitingUploadSend.set({ text });
        return;
      }
      await dispatchMessage(text, attached);
      return;
    }
    if (localStarting()) {
      queuedSend.enqueue(text);
    }
  };
  // What new threads start in (the contract's default, 需审批, never above the runtime's cap); without caps, 需审批.
  const startMode = () => selection() ? newThreadMode(s.permissionCaps(machine()?.id ?? "", selection()!.runtime)) : null;
  const modeLabel = () => startMode() ? MODE_LABEL[startMode()!] : "需审批";
  const locationLabel = () => {
    const c = p.choice();
    if (!c) return "选择项目";
    if (c.kind === "none" || ws.scratch()) return `${SCRATCH_LABEL}，${machine()?.name ?? ""}`;
    return `${p.displayName(c.project)}，${machine()?.name ?? ""}`;
  };
  let input: InputRef | undefined;
  let cardRef: ViewRef | undefined;
  const cardWidth = signal(0);
  const modelOpenRequest = signal(0);
  const localCommands = () => buildLocalCommands({
    canModel: !!selection(),
    canMode: false,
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
    onCommand: (id) => { if (id === "model") modelOpenRequest.update((n) => n + 1); },
    covered: () => Boolean(props.covered?.()) || s.chatSettingsOpen() || p.open() || modalHeld(),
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
  const composition = compositionTracker();
  return (
    <View testID="new-thread-view" class={`relative flex-1 items-center ${composerAtBottom() ? "justify-end pb-4" : "justify-center pt-1.5"} ${mobile() ? "px-4" : "px-8"}`}
      onTouchStartCapture={() => { pointerDown = true; }} onTouchEndCapture={releasePointer} onTouchCancelCapture={releasePointer}>
      <View class="w-full max-w-[600px] gap-5">
        <View class="items-center pb-1">
          <Text class="text-center text-2xl font-medium leading-8 text-title">{placedProject() ? `要在 ${p.displayName(placedProject()!)} 里做什么？` : "想做什么？"}</Text>
        </View>
        <View class="gap-2">
          <View ref={(v) => { cardRef = v; }} onLayout={({ bounds }) => cardWidth.set(bounds.size.width)} class="rounded-2xl border border-border bg-surface">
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
            <View class="flex-row items-center gap-2 border-b border-hairline px-4" classList={{ "py-2": !mobile(), "py-1": mobile() }}>
              <Input
                testID="new-thread-ticket"
                accessibilityLabel="Ticket 编号"
                placeholder="Ticket (如 BOS-412)"
                autoCorrect={false}
                value={state.ticket()}
                onChange={({ value }) => { state.ticket.set(value); todoError.set(null); }}
                onCompositionChange={({ composing }) => composition(composing)}
                onBlur={() => composition(false)}
                class={`${mobile() ? "min-h-11 w-[124px]" : "h-6 w-[132px]"} shrink-0 font-mono text-xs text-title placeholder:text-helper`}
              />
              <View class="h-3.5 w-px shrink-0 bg-hairline" />
              <Input
                testID="new-thread-title"
                accessibilityLabel="任务标题"
                placeholder="任务标题（可选）"
                autoCorrect={false}
                value={state.title()}
                onChange={({ value }) => { state.title.set(value); todoError.set(null); }}
                onCompositionChange={({ composing }) => composition(composing)}
                onBlur={() => composition(false)}
                class={`${mobile() ? "min-h-11" : "h-6"} min-w-0 flex-1 text-xs text-body placeholder:text-helper`}
              />
            </View>
            <View class="px-4 pb-2 pt-3">
              <Input ref={(ref) => { input = ref; }} testID="new-thread-input" accessibilityLabel="任务" multiline autoFocus
                placeholder={placeholder()} value={state.draft()}
                submitBehavior={enterSends() ? "submit" : "newline"}
                onChange={({ value }) => menu.onChange(value)}
                onSelectionChange={menu.onSelectionChange}
                onCaretMove={menu.onCaretMove}
                onCompositionChange={({ composing }) => { menu.setComposing(composing); composition(composing); }}
                onFocus={menu.onFocus}
                onBlur={() => { menu.onBlur(); composition(false); }}
                onSubmit={() => { if (!menu.handleSubmitKey()) void submit(); }}
                class="h-[40px] text-sm leading-5 text-body placeholder:text-helper" />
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
              <If when={selection()} else={
                <View testID="runtime-pill" role="button" disabled accessibilityLabel={`模型：${unavailable()}`}
                  tooltip={catalogs().find(c => c.unavailable)?.unavailable} class="h-8 shrink-0 flex-row items-center px-2.5">
                  <Text class="text-sm text-helper">{unavailable()}</Text>
                </View>}>
                {(value) => <ModelPicker testID="runtime-pill" machine={machine()?.name ?? "目标机器"} catalogs={catalogs()} value={value()}
                  allowRuntimeDefault onOpenChange={modelOpenChanged} openRequest={modelOpenRequest} onSelect={(next, explicitEffort) => {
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
          <If when={todoError()}>
            {(err) => <Text testID="new-thread-todo-error" class="px-3 text-xs text-danger">{err()}</Text>}
          </If>
          <If when={props.localService?.banner()}>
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
                <If when={b().kind === "failed" && props.localService}>
                  <Button
                    testID="local-startup-retry"
                    label="重试"
                    compact
                    variant="tertiary"
                    disabled={props.localService!.busy()}
                    onPress={() => void props.localService!.retry()}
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
                <Text class="min-w-0 shrink text-xs text-description">{machine()?.name ?? "选择机器"}</Text>
              </View>
              <Text class="shrink-0 text-xs text-description">/</Text>
              <View class="min-w-0 max-w-full shrink flex-row items-center gap-1.5">
                <View class="shrink-0"><Icon name="folder" size={13} color={token("description")} /></View>
                <Text class="min-w-0 shrink truncate text-xs text-description">{placedProject() ? p.displayName(placedProject()!) : ws.scratch() ? SCRATCH_LABEL : "选择项目"}</Text>
              </View>
            </View>
            <View ref={measured("desk:newthread-mode")} accessible testID="new-thread-mode" accessibilityLabel={`运行模式：${modeLabel()}`} class="h-8 shrink-0 flex-row items-center gap-1 px-2">
              <View class="shrink-0"><Icon name={startMode() ? MODE_ICON[startMode()!] : "shield"} size={13} color={token("description")} /></View><Text class="text-xs text-description">{modeLabel()}</Text>
            </View>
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
  const others = () => ws.sharers().length;
  const running = () => ws.running().length;
  const label = (id: string) => id === "shared" ? sharedLabel(others()) : WORKSPACE_CHOICE_LABEL[id as keyof typeof WORKSPACE_CHOICE_LABEL];
  return (
    <View class="gap-1.5 px-3">
      <View testID="new-thread-workspace" role="radiogroup" accessibilityLabel="工作区" class="flex-row flex-wrap items-center gap-2">
        <View class="flex-row items-center rounded-full bg-fill-weak p-0.5">
          <Each of={ws.options()} key={(option) => option.id}>
            {(option) => {
              const selected = () => ws.current() === option().id;
              return (
                <View role="radio" testID={`new-thread-workspace:${option().id}`} accessibilityLabel={`工作区：${label(option().id)}`}
                  accessibilityState={{ selected: selected(), disabled: option().disabled }} disabled={option().disabled}
                  tooltip={option().reason ?? (option().id === "shared" && others() > 0 ? SHARING_LIMITS : undefined)}
                  onPress={() => { if (!option().disabled) ws.set(option().id); }}
                  focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}
                  class="h-7 flex-row items-center gap-1.5 rounded-full px-2.5"
                  classList={{ "bg-surface shadow-sm": selected(), "hover:bg-fill": !selected() && !option().disabled, "opacity-40": option().disabled }}>
                  <If when={option().id === "worktree"}><Icon name="branch" size={12} color={token(selected() ? "title" : "subtitle")} /></If>
                  <Text class="text-xs" classList={{ "font-medium text-title": selected(), "text-subtitle": !selected() }}>{label(option().id)}</Text>
                  <If when={option().id === "shared" && running() > 0}>
                    <View testID="new-thread-workspace-running" accessibilityLabel="有线程正在主目录运行" class="h-1.5 w-1.5 rounded-full bg-warning" />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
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
