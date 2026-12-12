// The composer (Desktop-Thread.dc.html, canvas v25): a bordered box with optional chips (reply
// target, quoted snapshots), the input and a toolbar; a quiet meta row below it.
// The shortcuts follow the chat preferences. The stop button interrupts the active turn.
import { CarryOnChip } from "./PausedActions";
import { batch, cleanup, Clipboard, createAnimatedValue, Easing, effect, type InputRef, keymap, Picker, platform, reduceMotion, Scroll, signal, Text, token, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { pastedFileEntries, pendingFromPickedFiles, type PickedFileEntry } from "../data/attachment-storage";
import { buildLocalCommands, canMentionThreadFiles, composerPlaceholder, type LocalCommandId } from "../data/composer-menu";
import { canDispatchFromThread, dispatchDraft, dispatchTargets } from "../data/dispatch-targets";
import { switchProfile } from "../data/native-profiles";
import { DEFAULT_RUNTIME, runtimeByLabel } from "../data/runtime-registry";
import type { ProfileId } from "@bosun/protocol";
import { UnconfirmedComposerSend, type Store } from "../store";
import { projectLabel } from "../projects/label";
import { ComposerMentionChips, ComposerMenuPopup, createComposerMenu } from "./ComposerMenu";
import { createDispatchPicker, DispatchPickerPopup } from "./DispatchPicker";
import { Button, Chip, Dot, Icon, IconButton, ink, seriesColor } from "./kit";
import { LimitIcon } from "./limits/parts";
import { LimitQueueChips, LimitStrip, limitPlaceholder } from "./limits/Strip";
import { AttachmentTray, StorageUnavailableBanner } from "./media/Attachments";
import { sendBlockedHint } from "./media/model";
import type { ModelChoice } from "../models";
import { threadPicker } from "../threadPicker";
import { measured } from "./measure";
import { modalHeld } from "./modalGuard";
import { ModelPicker, type ModelPickerProps } from "./ModelPicker";
import { ModePicker } from "./ModePicker";
import { AdoptionNotice, ProfileChip } from "./ProfileChip";
import { chipOf, WorkspaceChip } from "./WorkspaceChip";
import { compositionTracker } from "./ime";

/** The send and stop buttons are one control in one 32pt circle: stop while a run is in progress and
 * the input is empty, send otherwise (disabled while there is nothing to send). The two icons cross-fade
 * and scale in place (opacity and transform, 150ms ease-out; none under reduced motion). While the
 * usage limit holds, the send face is the 排队 icon (#116 A2). */
function ActionSlot(props: {
  mode: () => "stop" | "send";
  ready: () => boolean;
  gated: () => boolean;
  label: () => string;
  size?: number;
  onSend: () => void;
  onStop: () => void;
}) {
  const size = props.size ?? 32;
  const swap = createAnimatedValue(props.mode() === "stop" ? 1 : 0);
  effect(() => {
    const to = props.mode() === "stop" ? 1 : 0;
    if (reduceMotion()) swap.set(to);
    else void swap.timing(to, { duration: 150, easing: Easing.bezier(0, 0, 0.2, 1) });
  });
  const face = { width: size, height: size };
  const inert = { pointerEvents: "none" as const };
  const sendFace = { ...face, ...inert, opacity: swap.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
    scale: swap.interpolate({ inputRange: [0, 1], outputRange: [1, 0.85] }) };
  const stopFace = { ...face, ...inert, opacity: swap, scale: swap.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) };
  return (
    <View
      ref={measured("desk:composer-send")}
      role="button"
      testID={props.mode() === "stop" ? "interrupt" : "send"}
      accessibilityLabel={props.mode() === "stop" ? "中断" : props.label()}
      disabled={props.mode() === "send" && !props.ready()}
      desktop={{ windowDrag: false }}
      onPress={() => { if (props.mode() === "stop") props.onStop(); else if (props.ready()) props.onSend(); }}
      class="shrink-0 items-center justify-center rounded-full active:opacity-80"
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
      style={face}
    >
      <View class="absolute items-center justify-center rounded-full"
        classList={{ "bg-primary": props.ready() && !props.gated(), "bg-fill": !props.ready() || props.gated() }} style={sendFace}>
        <If when={props.gated()} else={<Icon name="arrowUp" size={16} color={props.ready() ? ink.onPrimary : ink.description} />}>
          <LimitIcon name="queue" color={ink.title} />
        </If>
      </View>
      <View class="absolute items-center justify-center rounded-full bg-fill" style={stopFace}>
        <Icon name="stop" size={16} color={ink.subtitle} />
      </View>
    </View>
  );
}

export function DraftRecovery(props: { store: Store }) {
  const s = props.store;
  const copying = signal<string | null>(null);
  const retrying = signal<string | null>(null);
  const dismissing = signal<string | null>(null);
  const dismissFailed = signal<string | null>(null);
  const feedback = signal<{ receipt: string; label: string } | null>(null);
  async function copy(receipt: string) {
    copying.set(receipt);
    try {
      const text = await s.unresolvedDraftText(receipt);
      if (text === undefined) return;
      await Clipboard.writeText(text);
      feedback.set({ receipt, label: "已复制" });
    } catch {
      feedback.set({ receipt, label: "复制失败，重试" });
    } finally {
      copying.set(null);
    }
  }
  async function retry(receipt: string) {
    retrying.set(receipt);
    try { await s.retryUnresolvedDraft(receipt); }
    catch { /* The store reports why this send remains unconfirmed. */ }
    finally { retrying.set(null); }
  }
  async function dismiss(receipt: string) {
    dismissFailed.set(null);
    dismissing.set(receipt);
    try { await s.dismissUnresolvedDraft(receipt); }
    catch { dismissFailed.set(receipt); }
    finally { dismissing.set(null); }
  }

  return (
    <View testID="composer-draft-recovery" class="gap-1 border-b border-hairline px-4 py-2">
      <Text class="text-xs text-body">{() => s.unresolvedDrafts().every(s.unresolvedDraftRefusal)
        ? "未发送的消息"
        : s.summary()?.writerRevoked
        ? "接收机器的访问权限已撤销，发送结果未知。请核对历史记录，原文仍可复制。"
        : s.unresolvedDrafts().some(s.canRetryUnresolvedDraft)
        ? "发送结果未知。重试会沿用原消息。"
        : s.unresolvedDrafts().every(s.unresolvedDraftRetiredSender)
        ? "原发送设备已停用，发送结果未知。当前设备无法重试，请核对对话或复制原文。"
        : "发送结果未知。再次发送前，请先核对对话。"}</Text>
      <Scroll class="max-h-[80px]">
        <Each of={s.unresolvedDrafts()} key={receipt => receipt}>
          {(receipt) => (
            <View class="self-start gap-1">
              <If when={s.unresolvedDraftRefusal(receipt())}>
                {reason => <Text class="text-xs text-body">{reason}</Text>}
              </If>
              <If when={s.unresolvedDraftRetiredSender(receipt()) && (!!s.summary()?.writerRevoked || !s.unresolvedDrafts().every(s.unresolvedDraftRetiredSender))}>
                <Text class="text-xs text-body">原发送设备已停用，当前设备无法重试，原文仍可复制。</Text>
              </If>
              <If when={s.unresolvedDraftExpired(receipt())}>
                <Text class="text-xs text-body">安全重试期限已过，原文仍可复制。</Text>
              </If>
              <If when={s.unresolvedDraftChips(receipt()).length}>
                <View class="flex-row flex-wrap gap-1">
                  <Each of={s.unresolvedDraftChips(receipt())}>
                    {chip => <View class="max-w-full rounded-full bg-fill-weak px-2 py-1">
                      <Text class="text-xs text-subtitle">
                        {() => `${chip().kind === "attachment" ? "附件" : "引用"} · ${chip().label}${chip().replayable && !s.summary()?.writerRevoked ? "" : " · 不可恢复"}`}
                      </Text>
                    </View>}
                  </Each>
                </View>
              </If>
              <If when={s.unresolvedDraftRefusal(receipt()) && s.unresolvedDraftChips(receipt()).length > 0 && !s.readOnly()}>
                <Text class="text-xs text-description">请从输入框重新选择附件或添加引用。</Text>
              </If>
              <If when={dismissFailed() === receipt()}><Text class="text-xs text-danger">副本未删除，请重试。</Text></If>
              <View class="flex-row flex-wrap gap-2">
                <If when={s.canRetryUnresolvedDraft(receipt())}>
                  <Button variant="tertiary" testID={`retry-unresolved-draft:${receipt()}`} disabled={retrying() !== null || dismissing() !== null}
                    label={retrying() === receipt() ? "正在重试…" : "重试发送"} onPress={() => void retry(receipt())} />
                </If>
                <Button variant="tertiary" testID={`copy-unresolved-draft:${receipt()}`} disabled={copying() !== null}
                  label={feedback()?.receipt === receipt() ? feedback()!.label : s.unresolvedDrafts().length === 1
                    ? "复制原文" : `复制第 ${s.unresolvedDrafts().indexOf(receipt()) + 1} 条原文`}
                  onPress={() => void copy(receipt())} />
                <If when={s.canDismissUnresolvedDraft()}>
                  <Button variant="tertiary" testID={`dismiss-unresolved-draft:${receipt()}`}
                    disabled={retrying() !== null || dismissing() !== null || copying() !== null}
                    label="删除副本" onPress={() => void dismiss(receipt())} />
                </If>
              </View>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

export function Composer(props: {
  store: Store;
  onSent?: () => void;
  compact?: boolean;
  secondary?: boolean;
  modelPicker?: Omit<ModelPickerProps, "testID" | "machine">;
  /** Optional host overrides for split-pane composers whose main store owns navigation & bottom terminal. */
  onNewThread?: () => void;
  canTerminal?: () => boolean;
  onToggleTerminal?: () => void;
  /** True while a host-level dialog, drawer, or expanded split pane covers this composer. */
  covered?: () => boolean;
}) {
  const s = props.store;
  // The draft lives in the store, per thread: switching threads saves and restores it.
  const draft = s.draft;
  const settings = () => s.preferences.state().value;
  const commandEnter = () => platform.desktop && settings().device.sendShortcut === "command_enter";
  const queuesByDefault = () => settings().account.duringRun === "queue";
  let input: InputRef | undefined;
  let cardRef: ViewRef | undefined;
  const cardWidth = signal(0);
  const modelOpenRequest = signal(0);
  const modeOpenRequest = signal(0);
  const height = signal(44);
  const preview = signal<string | null>(null);
  const sendFailureThread = signal<string | null>(null);
  const failure = () => {
    const subtaskFailure = s.subtaskReplyError();
    if (!s.heldNotice() && sendFailureThread() !== null && sendFailureThread() === s.selectedId()) return "消息发送失败。";
    const first = s.firstMessage();
    if (first?.status === "failed" && first.failure) return first.failure;
    return subtaskFailure?.surface === "composer" ? subtaskFailure.message : null;
  };

  const send = (text: string, action: (text: string) => Promise<void>) => {
    const hasSubtask = s.replyTarget() !== null;
    const threadId = s.selectedId();
    sendFailureThread.set(null);
    void action(text).catch((error: unknown) => {
      if (!hasSubtask && !(error instanceof UnconfirmedComposerSend)) sendFailureThread.set(threadId);
    });
  };

  /** The text to send now, or null: nothing to send, a failed upload, or (`queue` says how it goes
   * then) attachments still uploading, in which case the store sends it once they are done and the
   * text stays in the draft until it goes. */
  const take = (queue: boolean) => {
    const text = draft().trim();
    // Quotes or attachments alone make a message too; a failed upload holds the message back.
    if ((!text && !s.quotes().length && s.attachments().length === 0) || !s.canSend() || s.waitingSend()) return null;
    // The thread's run state is still loading: sending now could pick the wrong mode. The draft stays.
    if (s.refuseUnsettled()) return null;
    if (s.uploadsOpen()) {
      void s.sendWhenUploaded(text, queue);
      return null;
    }
    return text;
  };
  /** Picked or pasted files become chips and start uploading at once; the store holds the count, `pendingFromPickedFiles` the size caps. */
  const attachEntries = async (entries: readonly PickedFileEntry[]) => {
    if (!entries.length) return;
    void s.addAttachments(await pendingFromPickedFiles(entries));
  };
  /** 添加附件: check storage availability BEFORE opening the picker; picked files start uploading at once. */
  const attach = async () => {
    const availability = await s.checkAttachmentStorage();
    if (!availability.available) return;
    const picked = await Picker.pickFiles({ multiple: true, maxSize: 50_000_000 }).catch(() => []);
    await attachEntries(picked.map((f) => ({ name: f.name, type: f.type, size: f.size, file: f.file })));
  };
  /** Files pasted with their bytes (a screenshot, a copied image) are attached as picked ones are, after the same storage
   * check; the pasted text goes in as text, as before. Files copied in Finder arrive only as `file:` URLs, which this app
   * has no filesystem grant to read: those stay with the picker. */
  const pasted = async (files: readonly File[]) => {
    if (!files.length) return;
    const availability = await s.checkAttachmentStorage();
    if (!availability.available) return;
    await attachEntries(pastedFileEntries(files));
  };
  const submit = (alternate = false) => {
    const text = take(alternate ? !queuesByDefault() : queuesByDefault());
    if (text === null) return;
    menu.setComposing(false);
    send(text, alternate ? s.submitAlternate : s.submit);
    props.onSent?.();
  };
  const primary = () => submit();
  const alternate = () => submit(true);

  const location = () => {
    const l = s.summary()?.location;
    return l && { ...l, project: projectLabel(l, s.registeredProjects()) };
  };
  const machine = () => {
    const l = location();
    return l ? s.machine(l.machineId) : null;
  };
  const canNewThread = () => !s.source.readOnly && (!!props.onNewThread || !props.secondary);
  const canTerminal = () => platform.os !== "ios" && (props.canTerminal ? props.canTerminal() : s.terminalEntry());
  /** 派给另一台机器: a committed, writable, non-scratch thread whose writer advertises `taskOrchestrationV1`. */
  const canDispatch = () => {
    const id = s.selectedId();
    return !!id && !id.startsWith("local:") && canDispatchFromThread({
      writer: machine(), writable: !s.readOnly(), scratch: !!location()?.scratch,
    });
  };
  const localCommands = () => buildLocalCommands({
    canModel: !!location() && !!(props.modelPicker?.onSelect || s.canChangeSettings()),
    canMode: !!s.modePicker()?.canChange,
    canNew: canNewThread(),
    stopState: s.working() ? "running" : "idle",
    canTerminal: canTerminal(),
    canDispatch: canDispatch(),
  });
  const runLocalCommand = (id: LocalCommandId) => {
    switch (id) {
      case "model": modelOpenRequest.update((n) => n + 1); break;
      case "mode": modeOpenRequest.update((n) => n + 1); break;
      case "new":
        if (props.onNewThread) props.onNewThread();
        else s.view.set("new");
        break;
      case "stop": void s.interrupt(); break;
      case "dispatch": if (canDispatch()) dispatch.open(); break;
      case "terminal":
        if (props.onToggleTerminal) props.onToggleTerminal();
        else batch(() => { s.split.restoreMain(); s.toggleTerminal(); });
        break;
    }
  };
  /** A dialog, drawer, find bar or covering pane is over this composer: its menus are not drawn and take no keys. */
  const covered = () =>
    Boolean(props.covered?.()) ||
    s.chatSettingsOpen() ||
    s.findOpen() ||
    s.approvalReviewOpen() ||
    s.lightbox() !== null ||
    s.preview() !== null ||
    s.chartFullscreen() !== null ||
    s.threadDeleteRequest() !== null ||
    s.taskRetryRequest() !== null ||
    (!props.secondary && s.split.layout().open && s.split.expanded()) ||
    modalHeld();
  const menu = createComposerMenu({
    draft,
    setDraft: (value) => draft.set(value),
    getInput: () => input,
    files: {
      enabled: () => canMentionThreadFiles({
        threadId: s.selectedId(),
        readOnly: s.readOnly(),
        scratch: !!s.summary()?.location.scratch,
        hasListFiles: typeof s.source.listFiles === "function",
      }),
      threadId: () => s.selectedId(),
      scopeKey: () => {
        const loc = s.summary()?.location;
        return loc ? `${loc.machineId}:${loc.projectId ?? (loc.path || loc.project)}` : (s.selectedId() ?? "");
      },
      machineName: () => machine()?.name ?? "目标机器",
      machineOnline: () => machine()?.online ?? true,
      connection: () => s.connection(),
      listFiles: (threadId, sig, path) => s.source.listFiles(threadId, sig, path),
    },
    commands: localCommands,
    onCommand: runLocalCommand,
    covered,
    enterInsertsNewline: commandEnter,
    testIDPrefix: props.secondary ? "split-composer-menu" : "composer-menu",
  });
  const dispatch = createDispatchPicker({
    targets: () => {
      const source = location()?.machineId;
      if (!source) return [];
      const projects = s.source.projectSource;
      return dispatchTargets({
        source, writer: s.machines().find((machine) => machine.id === source), machines: s.machines(), projects: s.registeredProjects(),
        inventoryReady: (id) => s.registeredProjectsLoaded() && (projects?.inventoryReady?.(id) ?? true),
      });
    },
    onPick: (choice) => {
      const next = dispatchDraft(draft(), choice);
      draft.set(next.text);
      input?.setSelection(next.cursor);
      input?.focus();
    },
    composing: () => menu.composing(),
    covered,
  });
  // The thread changed or stopped allowing it: the menu goes with it.
  effect(() => {
    void s.selectedId();
    if (!canDispatch()) dispatch.close();
  });
  const modEnter = () => {
    if (menu.composing()) return;
    if (dispatch.handleSubmitKey()) return;
    if (commandEnter() && menu.handleSubmitKey()) return;
    (commandEnter() ? primary : alternate)();
  };
  const modShiftEnter = () => { if (!menu.composing()) alternate(); };
  const placeholder = () => composerPlaceholder({
    kind: props.secondary && s.summary()?.parentThreadId ? "subtask" : "thread",
    canMentionFiles: menu.canMentionFiles(),
    canSlashCommands: menu.canSlashCommands(),
    limit: limitPlaceholder(s),
  });
  const shortcuts = { modEnter, modShiftEnter };
  const composition = compositionTracker();
  if (!props.secondary) s.composerShortcut.main = shortcuts;
  const focusQueue = () => { s.composerShortcut.right = props.secondary ? shortcuts : undefined };
  const blurQueue = () => { if (s.composerShortcut.right === shortcuts) s.composerShortcut.right = undefined };
  cleanup(() => {
    blurQueue();
    if (s.composerShortcut.main === shortcuts) s.composerShortcut.main = undefined;
  });
  // The thread's model, effort, next-turn settings and whether its runtime can be switched come from the rules the phone's composer shares
  // (`threadPicker`, one gate for both hosts); the switch itself is the store's `switchRuntime`.
  const picker = () => threadPicker({
    machine: machine(), location: location() ?? { runtime: DEFAULT_RUNTIME }, settings: s.threadSettings(),
    running: s.generating(), canChange: s.canChangeSettings(), canSwitchRuntime: s.canSwitchRuntime(), switchBusy: s.runtimeSwitchBusy(), switchPending: s.runtimeSwitchPending(),
    thread: s.summary()?.title ?? "这个线程",
    discoveryPending: s.discoveryPending(),
  });
  /** A choice in the thread's own runtime is the next turn's settings; another runtime is a switch (the picker asked first). */
  const choose = (choice: ModelChoice, _explicitEffort?: boolean, field?: "fast", profile?: ProfileId) =>
    choice.runtime !== picker().current.runtime ? s.switchRuntime(choice, profile) : s.changeSettings(choice, field);
  const chips = () => s.replyTarget() !== null || s.quotes().length > 0;
  /** What Send would carry: text, quotes or attachments. */
  const hasContent = () => draft().trim() !== "" || s.quotes().length > 0 || s.attachments().length > 0;

  return (
    <View ref={measured(props.secondary ? "split-composer-column" : "composer-column")} class="w-full max-w-[808px] gap-2 self-center" classList={{ "px-3": !!props.compact, "px-6": !props.compact }}>
      {/* What the last adoption of an execution profile on this thread got. */}
      <If when={!disabledThreadRuntime(s)} else={<DisabledRuntimeNotice store={s} />}>
      <AdoptionNotice store={s} />
      {/* The usage strip (#116 A1–A4) sits on the box's top edge, one per thread. */}
      <View>
      <LimitStrip store={s} />
      <CarryOnChip store={s} />
      <View ref={(v) => { cardRef = v; measured(props.secondary ? "split-composer-card" : "composer-card")(v); }}
        onLayout={({ bounds }) => cardWidth.set(bounds.size.width)}
        testID="composer-card" class="rounded-2xl border border-border bg-surface shadow-xs" classList={{ "rounded-t-none": !!s.limits.strip() }}>
        <If when={s.unresolvedDrafts().length > 0}><DraftRecovery store={s} /></If>
        <If when={s.summary()?.syncedDraft}>
          {(remote) => (
            <View testID="synced-draft" class="gap-0.5 px-4 pt-2">
              <Text class="text-xs text-description">
                {[`草稿 · ${remote().device}`, remote().refs ? `${remote().refs} 个引用` : "", remote().attachments ? `${remote().attachments} 个附件` : ""].filter(Boolean).join(" · ")}
              </Text>
              <If when={remote().text}>
                <View selectable>
                  <Text class="truncate text-xs text-body">{remote().text}</Text>
                </View>
              </If>
            </View>
          )}
        </If>
        {/* Queued messages are bubbles at the end of the conversation (ui/QueuedBubbles.tsx); a usage limit keeps its chips here. */}
        <If when={s.limits.gated() && s.queued().length + s.queuedEchoes().length > 0}>
          <LimitQueueChips store={s} />
        </If>
        <If when={chips()}>
          <View testID="composer-chips" class="flex-row flex-wrap gap-1.5 px-3 pt-2.5">
            <If when={s.replyTarget()}>
              {(t) => (
                <Chip testID="reply-target" onRemove={() => s.replyTarget.set(null)} removeLabel="改为回复主线程">
                  <Dot color={seriesColor(t().runtime)} />
                  <Text class="text-xs text-subtitle">{t().label}</Text>
                </Chip>
              )}
            </If>
            <Each of={s.quotes()} key={(q) => q.id}>
              {(q) => (
                <Chip testID={`quote:${q().id}`} onPress={q().ref
                    ? () => void s.openReference({ ref: q().ref!, label: q().label, ...(q().thread && { thread: q().thread }) })
                    : q().snapshot ? () => preview.update((id) => id === q().id ? null : q().id) : undefined} onRemove={() => s.quotes.update((list) => list.filter((x) => x.id !== q().id))} removeLabel="移除引用">
                  <Text class="font-mono text-xs text-title">{q().label}</Text>
                  <Text class="text-xs text-subtitle">快照</Text>
                </Chip>
              )}
            </Each>
          </View>
        </If>
        <StorageUnavailableBanner store={s} />
        <If when={s.attachments().length > 0}>
          <AttachmentTray store={s} />
        </If>
        <If when={s.quotes().find((quote) => quote.id === preview())?.snapshot}>
          {(snapshot) => (
            <Scroll class="max-h-[120px] px-4 pt-2">
              <View selectable>
                <Text testID="quote-snapshot" class="font-mono text-xs text-body">{snapshot()}</Text>
              </View>
            </Scroll>
          )}
        </If>
        <If when={s.quoteError()}>
          <Text class="px-4 pt-2 text-xs text-danger">无法创建引用</Text>
        </If>
        <ComposerMentionChips controller={menu} compact={props.compact} />
        <View class="px-4 pt-2">
          <Input
            ref={(ref) => { input = ref; }}
            testID="composer"
            accessibilityLabel="消息"
            multiline
            submitBehavior={commandEnter() ? "newline" : "submit"}
            returnKeyType={commandEnter() ? "default" : "send"}
            placeholder={placeholder()}
            value={draft()}
            onChange={({ value }) => menu.onChange(value)}
            onSelectionChange={menu.onSelectionChange}
            onCaretMove={menu.onCaretMove}
            onCompositionChange={({ composing }) => { menu.setComposing(composing); composition(composing); }}
            onPaste={(event) => void pasted(event.files)}
            onSubmit={() => { if (!dispatch.handleSubmitKey() && !menu.handleSubmitKey()) primary(); }}
            onFocus={() => { focusQueue(); menu.onFocus(); }}
            onBlur={() => { blurQueue(); menu.onBlur(); composition(false); }}
            onContentSizeChange={({ size }) => height.set(Math.min(176, Math.max(44, size.height)))}
            class="text-sm leading-[22px] text-body placeholder:text-helper"
            style={{ height: height() }}
          />
        </View>
        <ComposerMenuPopup controller={menu} anchorRef={() => cardRef} width={cardWidth} />
        <DispatchPickerPopup picker={dispatch} anchorRef={() => cardRef} width={cardWidth} />
        <View class="flex-row items-center gap-1 px-2.5 pb-2.5 pt-1">
          <View class="shrink-0"><IconButton icon="plus" label="添加附件" testID="attach" size={props.compact ? 27 : undefined} onPress={() => void attach()} /></View>
          <ModePicker store={s} compact={props.compact} openRequest={modeOpenRequest} />
          <ProfileChip store={s} compact={props.compact} />
          <View class="min-w-0 flex-1" />
          <If when={s.waitingSend() && !s.failedUploads()}>
            <Text testID="send-waiting" class="mr-1 min-w-0 shrink truncate text-xs text-description">
              附件上传完成后发送
            </Text>
          </If>
          <If when={!s.waitingSend() && !s.failedUploads() ? s.heldNotice() : null}>
            {(why) => (
              <Text testID="send-held-notice" class="mr-1 min-w-0 shrink truncate text-xs text-warning-fg">
                {why()}
              </Text>
            )}
          </If>
          <If when={sendBlockedHint(s.failedUploads())}>
            {(hint) => (
              <Text testID="send-blocked" class="mr-1 min-w-0 shrink truncate text-xs text-description">
                {hint()}
              </Text>
            )}
          </If>
          <If when={location()}>
            {(l) => (
              <ModelPicker testID="runtime" machine={machine()?.name ?? "目标机器"} contextKey={JSON.stringify([l().machineId, s.selectedId(), s.loadedId(), s.summary()?.runtimeEpoch ?? 0])}
                catalogs={props.modelPicker?.catalogs ?? picker().catalogs}
                value={props.modelPicker?.value ?? picker().current}
                onSelect={props.modelPicker?.onSelect ?? (s.canChangeSettings() ? choose : undefined)}
                inThread running={s.generating()} nextTurn={props.modelPicker?.nextTurn ?? picker().nextTurn}
                runtimeSwitch={props.modelPicker?.runtimeSwitch ?? picker().runtimeSwitch} runtimeSwitchReason={picker().switchReason ?? undefined} handoffSummary={props.modelPicker?.handoffSummary}
                shortcut={!props.secondary} disabledReason={props.modelPicker?.disabledReason}
                openRequest={modelOpenRequest}
                switchProfile={(choice) => switchProfile(machine(), choice.runtime, s.summary()?.title ?? "这个线程", picker().current.runtime)}
              />
            )}
          </If>
          <ActionSlot
            mode={() => s.working() && !hasContent() ? "stop" : "send"}
            ready={() => hasContent() && s.canSend()}
            gated={() => s.limits.gated()}
            label={() => s.limits.gated() ? "排队发送" : s.working() ? (queuesByDefault() ? "排队发送" : "插话发送") : "发送"}
            size={props.compact ? 27 : undefined}
            onSend={primary}
            onStop={() => void s.interrupt()}
          />
        </View>
      </View>
      <If when={failure()}>{(message) => <Text class="text-xs text-danger">{message()}</Text>}</If>
      </View>
      </If>
      <View ref={measured("desk:composer-meta")} testID="composer-meta" class="flex-row flex-wrap items-center gap-x-3.5 gap-y-1" classList={{ "gap-x-2": !!props.compact }}>
        <If when={settings().device.showExecutionLocation ? machine() : null}>
          {(m) => (
            <View class="min-w-0 max-w-full flex-row items-center gap-1.5">
              <View class="shrink-0"><Dot color={m().online ? "bg-success" : "bg-fill-strong"} /></View>
              <Text class="min-w-0 shrink text-xs text-description">{m().name}</Text>
            </View>
          )}
        </If>
        <If when={settings().device.showExecutionLocation ? location() : null}>
          {(l) => (
            <>
              <If when={chipOf(s, s.summary())?.kind !== "scratch"}>
                <View testID="composer-project" class="min-w-0 max-w-full shrink flex-row items-center gap-1.5" tooltip={l().path || undefined}>
                  <View class="shrink-0"><Icon name="folder" size={13} color={ink.description} /></View>
                  <Text class="min-w-0 shrink truncate text-xs text-description">{l().project}</Text>
                </View>
              </If>
              {/* Where the thread works: its worktree, the checkout or a scratch directory, with state and actions. A thread
                  whose directory is not known keeps the plain branch label. */}
              <If when={!!chipOf(s, s.summary())} else={
                <If when={l().branch}>
                  <View class="min-w-0 max-w-full flex-row items-center gap-1.5">
                    <View class="shrink-0"><Icon name="branch" size={13} color={ink.description} /></View>
                    <Text class="min-w-0 shrink text-xs text-description">{l().branch}</Text>
                  </View>
                </If>
              }>
                <WorkspaceChip store={s} />
              </If>
            </>
          )}
        </If>
      </View>
    </View>
  );
}

export function disabledThreadRuntime(s: Store) {
  const location = s.summary()?.location;
  const id = runtimeByLabel(location?.runtime)?.id;
  const machine = location && s.machine(location.machineId);
  const prefs = machine?.machineSettings?.runtimePreferences;
  return id && machine && prefs?.disabled.includes(id) ? { id, machine, prefs } : null;
}

export function DisabledRuntimeNotice(props: { store: Store }) {
  const target = () => disabledThreadRuntime(props.store);
  const error = signal(false);
  const enable = async () => {
    const t = target(), set = props.store.source.commandActions?.setRuntimeEnabled;
    if (!t || !set) return;
    error.set(false);
    try { await props.store.source.commandActions!.setRuntimeEnabled!(t.machine.id, t.id, true, t.prefs.revision); }
    catch { error.set(true); }
  };
  return <View class="gap-2">
    <Text>这台机器已停用 {props.store.summary()?.location.runtime}，启用后可继续发送消息。</Text>
    <Button label="启用运行时" disabled={!target()?.machine.online || !props.store.source.commandActions?.setRuntimeEnabled} onPress={() => void enable()} />
    <If when={error()}><Text class="text-xs text-danger">未能保存，请重试。</Text></If>
  </View>;
}
