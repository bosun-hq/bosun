// Mobile-Composer's bar. Collapsed it is one row: `+`, the field, the agent's mark (the model button) and one trailing button. Focused
// (the keyboard is up) it expands: the text above, one row of controls below: `+`, the model and its effort, the permission mode, and
// the trailing button. The field is ONE input that never leaves the tree, so expanding or collapsing keeps the draft, the cursor and an
// input method's marked text; only the controls around it change places. Above the bar, only what is true right now: the usage strip,
// queued messages, the attachments, and why a send is held. Sending and the queue are the store's (`submit`, `submitAlternate`,
// `queued`), the model and the mode are the thread's own (`threadPicker.ts`, `modeSheetModel.ts`), the draft is the store's per-thread draft.
import { registerQuestionFocus } from "../cards/questionFocus";
import { CarryOnChip } from "../PausedActions";
import { computed, effect, type InputRef, keyboardFrame, keymap, Picker, safeArea, signal, Text, token, View, type ViewRef, windowSize } from "nsh";
import { Input } from "nsh/base";
import { createComposerPaste } from "../../data/composer-paste";
import { codexProbeFailed, runnableRuntimes } from "../../models";
import { LOGIN_PROBE_RUNTIME } from "../../data/runtime-registry";
import { buildLocalCommands, canMentionThreadFiles, type LocalCommandId } from "../../data/composer-menu";
import type { Attachment, ReferenceLink } from "../../data/types";
import type { Store } from "../../store";
import { UnconfirmedComposerSend } from "../../store";
import { pickerParts, pickerLabel, visibleSelection } from "../../threadPicker";
import { Glyph } from "../glyphs";
import { Chip, ink, Icon } from "../kit";
import { measured } from "../measure";
import { DraftRecovery } from "../Composer";
import { ComposerMentionChips, ComposerMenuPopup, createComposerMenu } from "../ComposerMenu";
import { LimitStrip, limitPlaceholder } from "../limits/Strip";
import { AttachmentTray, StorageUnavailableBanner } from "../media/Attachments";
import { sendBlockedHint } from "../media/model";
import { MODE_ICON } from "../ModePicker";
import { ChoiceSheet } from "./ChoiceSheet";
import { denied, fieldMaxHeight, pendingFromPicked, placeholderOf, queueRowText, sendActions, sendChoices, sendKindOf, sendLabel, sendMethod, shortcutsAllowed, trailing, type SendKind } from "./composerModel";
import type { MobileEnv } from "./env";
import { TOUCH } from "./kit";
import { RuntimeGlyph } from "./ModelSheet";
import { coverWhile } from "./nav";
import { modeEntry } from "./modeSheetModel";
import { storePicker } from "./threadPickerOf";
import { touch } from "./touch";

function QueuedMetaChips(props: { id: string; files?: readonly { attachmentId?: string; name: string; mime?: string }[]; refs?: readonly ReferenceLink[] }) {
  const hasMeta = () => Boolean(props.files?.length || props.refs?.length);
  return (
    <If when={hasMeta()}>
      <View testID={`queued-meta:${props.id}`} class="flex-row flex-wrap items-center gap-1.5 pb-2 pl-9 pr-3">
        <Each of={props.files ?? []} key={(f, idx) => `${f.attachmentId ?? f.name}:${idx}`}>
          {(f, idx) => (
            <View testID={`queued-file:${props.id}:${idx()}`} class="max-w-full flex-row items-center gap-1 rounded-md border border-hairline bg-surface px-2 py-0.5">
              <View class="shrink-0">
                <If when={/^image\//.test(f().mime ?? "") || /\.(png|jpe?g|gif|webp|heic)$/i.test(f().name)} else={<Icon name="file" size={12} color={ink.description} />}>
                  <Glyph name="image" size={12} />
                </If>
              </View>
              <Text class="min-w-0 shrink truncate text-xs leading-4 text-subtitle">{f().name}</Text>
            </View>
          )}
        </Each>
        <Each of={props.refs ?? []} key={(r) => r.ref}>
          {(r, idx) => (
            <View testID={`queued-ref:${props.id}:${idx()}`} class="max-w-full flex-row items-center gap-1 rounded-md border border-hairline bg-surface px-2 py-0.5">
              <View class="shrink-0"><Glyph name="quote" size={12} color={ink.description} /></View>
              <Text class="min-w-0 shrink truncate text-xs leading-4 text-subtitle">{r().label || "引用"}</Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

/** Queued messages: each row shows its place, text, any attached files/quotes, and (when writable) a 44pt remove button. */
export function QueuedRows(props: { store: Store; readOnly?: boolean }) {
  const s = props.store;
  return (
    <If when={s.queued().length + s.queuedEchoes().length > 0}>
      <View testID="queued" class="gap-1.5 pb-2">
        <Each of={s.queued()} key={(q) => q.id}>
          {(q, i) => {
            const files = () => q().files ?? q().attachments;
            const hasMeta = () => Boolean(files()?.length || q().refs?.length);
            return (
              <View ref={measured(`row:queued-row:${i()}`)} class="bg-fill-weak" classList={{ "rounded-2xl": hasMeta(), "rounded-full": !hasMeta() }}>
                <View class="flex-row items-center pl-4" classList={{ "pr-4": !!props.readOnly }} style={{ minHeight: TOUCH }}>
                  <Text class="w-5 shrink-0 text-[13px] text-description">{String(i() + 1)}</Text>
                  <Text ref={measured(`row:queued-text:${i()}`)} testID={`queued-text:${i()}`} class="min-w-0 flex-1 truncate text-[15px] text-body">{queueRowText(q().text, files()?.length, q().refs?.length)}</Text>
                  <If when={!props.readOnly && !q().taskResult} else={<Text class="shrink-0 text-[13px] text-helper">{q().taskResult ? "子任务结果" : "已排队"}</Text>}>
                    <View ref={touch(`queued-remove:${i()}`)} role="button" testID={`queued-remove:${i()}`} accessibilityLabel="取消这条排队"
                      onPress={() => void s.removeQueued(q().id)} class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
                      <Icon name="x" size={16} color={ink.subtitle} />
                    </View>
                  </If>
                </View>
                <QueuedMetaChips id={String(i())} files={files()} refs={q().refs} />
              </View>
            );
          }}
        </Each>
        {/* Just sent: shown at once, replaced by the queued entry when the machine confirms it. */}
        <Each of={s.queuedEchoes()} key={(q) => q.id}>
          {(q, i) => {
            const hasMeta = () => Boolean(q().attachments?.length || q().refs?.length);
            return (
              <View testID={`queued-sending:${i()}`} class="bg-fill-weak" classList={{ "rounded-2xl": hasMeta(), "rounded-full": !hasMeta() }}>
                <View class="flex-row items-center gap-2 px-4" style={{ minHeight: TOUCH }}>
                  <Text class="w-5 shrink-0 text-[13px] text-description">{String(s.queued().length + i() + 1)}</Text>
                  <Text class="min-w-0 flex-1 truncate text-[15px] text-body">{queueRowText(q().md, q().attachments?.length, q().refs?.length)}</Text>
                  <Text class="shrink-0 text-[13px] text-description">正在发送…</Text>
                </View>
                <QueuedMetaChips id={`s${i()}`} files={q().attachments} refs={q().refs} />
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

export function MobileComposer(props: { env: MobileEnv; thread: string; onSent?: () => void }) {
  const { store: s, nav } = props.env;
  const draft = s.draft;
  const { paste, pending: readingPaste } = createComposerPaste(s, { draft, identity: s.selectedId });
  let input: InputRef | undefined;
  registerQuestionFocus(s, () => input?.focus(), () => nav.covers(props.thread));
  let barRef: ViewRef | undefined;
  const barWidth = signal(0);
  const settings = () => s.preferences.state().value;
  const queuesByDefault = () => settings().account.duringRun === "queue";
  const height = signal(24);
  const line = signal(24);
  const focused = signal(false);
  /** An input method has marked text in the field that is not yet part of the draft. */
  const composing = signal(false);
  const attaching = signal(false);
  const choosingSend = signal(false);
  const photosDenied = signal(false);
  const filesDenied = signal(false);
  const sendFailureThread = signal<string | null>(null);
  const failure = () => !s.heldNotice() && sendFailureThread() !== null && sendFailureThread() === s.selectedId() ? "消息发送失败。" : null;
  const expanded = () => focused();

  const machine = () => {
    const id = s.summary()?.location.machineId;
    return id ? s.machine(id) : null;
  };
  const hasContent = () => draft().trim() !== "" || s.quotes().length > 0 || s.attachments().length > 0;
  const waitingForCodex = s.waitingForLogin;
  const action = () => trailing({ working: s.working(), hasContent: hasContent(), canSend: !readingPaste() && s.canSend() });
  const sendDisabled = () => { const a = action(); return a.kind === "send" && a.disabled; };
  const placeholder = () => placeholderOf({ working: s.working(), limit: limitPlaceholder(s) });
  const choices = () => sendChoices({ working: s.working(), gated: s.limits.gated() || waitingForCodex(), hasContent: hasContent() });
  const picker = computed(() => storePicker(s));
  const mode = () => modeEntry(s.modePicker(), !!s.modePicker()?.canChange);

  /** The text to send now, or null: nothing to send, a failed upload, or attachments still uploading (the store then sends it once
   * they are done and the draft stays until it goes). */
  const take = (queue: boolean) => {
    const text = draft().trim();
    if ((!text && !s.quotes().length && s.attachments().length === 0) || readingPaste() || !s.canSend() || s.waitingSend()) return null;
    // The thread's run state is still loading: sending now could pick the wrong mode. The draft stays.
    if (s.refuseUnsettled()) return null;
    if (s.uploadsOpen()) {
      void s.sendWhenUploaded(text, queue);
      return null;
    }
    return text;
  };
  /** A tap sends as the account's preference says; a chosen `kind` (long press, or the screen reader's action) is the other way
   * when the preference is not it: 排队 queues behind the turn, 立即插话 interjects now, both through the store's own entries. */
  const send = (kind?: SendKind) => {
    const queue = kind ? kind === "queue" : queuesByDefault();
    const text = take(queue);
    if (text === null) return;
    const threadId = s.selectedId();
    sendFailureThread.set(null);
    // A sent message ends any composition: a missed end-of-composition event must never leave the shortcuts off.
    composing.set(false);
    menu.setComposing(false);
    const deliver = kind ? s[sendMethod(kind, queuesByDefault())] : s.submit;
    void deliver(text).catch((error: unknown) => {
      if (!(error instanceof UnconfirmedComposerSend)) sendFailureThread.set(threadId);
    });
    props.onSent?.();
  };
  const sendChosen = (id: string | null) => { const kind = sendKindOf(id); if (kind) send(kind); };
  // The run ended (or the text went) while the long-press sheet was open: it has nothing to offer, so it closes instead of sitting empty.
  effect(() => { if (choosingSend() && choices().length === 0) choosingSend.set(false); });

  const add = async (pick: () => Promise<Parameters<typeof pendingFromPicked>[0]>, gate: typeof photosDenied) => {
    const picked = await pick().catch((error: unknown) => {
      if (denied(error)) gate.set(true);
      return [];
    });
    if (picked.length) void s.addAttachments(await pendingFromPicked(picked));
  };
  const pickPhotos = () => add(async () => (await Picker.pickImages({ multiple: true, maxDimension: 2560 }))
    .map(({ file }) => ({ name: file.name, type: file.type, size: file.size, file })), photosDenied);
  const pickFiles = () => add(async () => (await Picker.pickFiles({ multiple: true, maxSize: 50_000_000 }))
    .map(({ file, name, type, size }) => ({ name, type, size, file })), filesDenied);
  const attachChoices = () => [
    ...(photosDenied() ? [] : [{ id: "photos", label: "照片" }]),
    ...(filesDenied() ? [] : [{ id: "files", label: "文件" }]),
  ];
  const choose = (id: string | null) => void (id === "photos" ? pickPhotos() : id === "files" ? pickFiles() : undefined);
  const openAttach = async () => {
    const availability = await s.checkAttachmentStorage();
    if (!availability.available) return;
    const list = attachChoices();
    if (list.length === 1) choose(list[0]!.id);
    else if (list.length > 1) attaching.set(true);
  };
  const retryModel = () => waitingForCodex() || (codexProbeFailed(machine()) && !runnableRuntimes(machine()).length);
  const noRuntime = () => retryModel() || (!!machine() && !picker()?.loading && !runnableRuntimes(machine()).length);
  const missingLabel = () => retryModel() ? `${LOGIN_PROBE_RUNTIME.label} · 重新检测` : "暂无可用运行时 · 查看机器";
  const openModel = () => {
    if (retryModel()) nav.present({ kind: "thread-model" });
    else if (noRuntime()) nav.push({ kind: "machine", id: machine()!.id });
    else if (picker()?.interactive) nav.present({ kind: "thread-model" });
  };
  const localCommands = () => buildLocalCommands({
    canModel: retryModel() || !!picker()?.interactive,
    canMode: !picker()?.reason && !!mode(),
    canNew: !!props.env.picker && !s.source.readOnly,
    stopState: s.working() ? "running" : "idle",
    // Terminal is desktop-only and never listed on iPhone.
    canTerminal: false,
  });
  const runLocalCommand = (id: LocalCommandId) => {
    switch (id) {
      case "model": openModel(); break;
      case "mode": nav.present({ kind: "mode" }); break;
      case "new": nav.push({ kind: "new" }); break;
      case "stop": void s.interrupt(); break;
    }
  };
  const menu = createComposerMenu({
    draft,
    setDraft: (value) => draft.set(value),
    getInput: () => input,
    files: {
      enabled: () => canMentionThreadFiles({
        threadId: props.thread,
        readOnly: s.readOnly(),
        scratch: !!s.summary()?.location.scratch,
        hasListFiles: typeof s.source.listFiles === "function",
      }),
      threadId: () => props.thread,
      scopeKey: () => {
        const loc = s.summary()?.location;
        return loc ? `${loc.machineId}:${loc.projectId ?? (loc.path || loc.project)}` : props.thread;
      },
      machineName: () => machine()?.name ?? "目标机器",
      machineOnline: () => machine()?.online ?? true,
      connection: () => s.connection(),
      listFiles: (threadId, sig, path) => s.source.listFiles(threadId, sig, path),
    },
    commands: localCommands,
    onCommand: runLocalCommand,
    covered: () =>
      nav.covers(props.thread) ||
      s.approvalReviewOpen() ||
      s.lightbox() !== null ||
      s.preview() !== null ||
      s.chartFullscreen() !== null,
    enterInsertsNewline: () => true,
    testIDPrefix: "composer-menu",
  });
  // The attach and send sheets are this bar's own; every other overlay (route sheets, the page's sheets, a page pushed over) is the nav's.
  coverWhile(nav, () => attaching() || choosingSend());
  const shortcut = (act: () => void) => () => { if (shortcutsAllowed({ covered: nav.covers(props.thread), composing: composing() })) act(); };

  // A hardware keyboard: ⌘↵ sends as a tap does, ⇧⌘↵ the other way while a run is active (the desktop's pair; return itself is a
  // line break here), ⌘. opens the model sheet.
  keymap.bind({
    "mod+enter": shortcut(() => { if (menu.handleSubmitKey()) return; send(); }),
    "mod+shift+enter": shortcut(() => { if (choices().length) send(queuesByDefault() ? "interject" : "queue"); else send(); }),
    "mod+.": shortcut(openModel),
  }, { when: "always" });

  // The bar rides above the keyboard; at rest it clears the home indicator.
  const bottom = () => keyboardFrame().height > 0 ? keyboardFrame().height + 8 : Math.max(props.env.bottomInset(), 8);
  const maxField = () => fieldMaxHeight({ windowHeight: windowSize().height, keyboardHeight: keyboardFrame().height, topInset: safeArea().top }, line());

  const Attach = () => (
    <If when={attachChoices().length > 0}>
      <View ref={touch("attach")} role="button" testID="attach" accessibilityLabel="添加附件" onPress={() => void openAttach()}
        class="shrink-0 items-center justify-center rounded-full active:bg-fill-weak" style={{ width: TOUCH, height: TOUCH }}>
        <Icon name="plus" size={22} color={token("title")} />
      </View>
    </If>
  );

  const MachineLink = () => (
    <View ref={touch("model")} testID="model" role="button" accessibilityLabel={missingLabel()} onPress={openModel}
      class="shrink-0 justify-center" style={{ minHeight: TOUCH }}>
      <View class="h-9 justify-center rounded-full bg-fill-weak px-2.5 active:bg-fill">
        <Text class="text-[13px] text-subtitle">{missingLabel()}</Text>
      </View>
    </View>
  );

  /** The agent's mark alone (collapsed) opens the model sheet; with the thread's model unchangeable it is only a mark. */
  const ModelMark = () => (
    <If when={picker()}>
      {(p) => (
        <View ref={touch("model")} role={p().interactive ? "button" : "image"} testID="model"
          accessibilityLabel={`模型：${pickerLabel(p())}`} accessibilityHint={p().interactive ? "选择模型和思考强度" : undefined}
          accessibilityState={{ disabled: !p().interactive }} onPress={p().interactive ? openModel : undefined}
          class="shrink-0 items-center justify-center rounded-full active:bg-fill-weak" classList={{ "opacity-50": !!p().reason }} style={{ width: TOUCH, height: TOUCH }}>
          <If when={visibleSelection(p())} else={<Icon name="chevronDown" size={16} color={ink.description} />}>
            <RuntimeGlyph runtime={p().shown.runtime} size={18} />
          </If>
        </View>
      )}
    </If>
  );

  /** The model and its effort (expanded), a 36pt pill inside a 44pt target. */
  const ModelChip = () => (
    <If when={picker()}>
      {(p) => (
        <View ref={touch("model")} role={p().interactive ? "button" : "text"} testID="model"
          accessibilityLabel={`模型：${pickerLabel(p())}`} accessibilityHint={p().interactive ? "选择模型和思考强度" : undefined}
          accessibilityState={{ disabled: !p().interactive }} onPress={p().interactive ? openModel : undefined}
          class="min-w-0 shrink justify-center" classList={{ "opacity-50": !!p().reason }} style={{ minHeight: TOUCH }}>
          <View class="min-w-0 flex-row items-center gap-1.5 rounded-full px-2.5 active:bg-fill-weak" style={{ minHeight: 36 }}>
            <If when={visibleSelection(p())}><View class="shrink-0"><RuntimeGlyph runtime={p().shown.runtime} size={18} /></View></If>
            <Text ref={measured("row:model-text")} class="min-w-0 shrink truncate text-[15px]" classList={{ "text-title": p().interactive, "text-subtitle": !p().interactive }}>
              {pickerParts(p()).name}
              <If when={pickerParts(p()).effort}>{(effort) => <Text class="text-[13px] text-description">{` ${effort()}`}</Text>}</If>
            </Text>
            <If when={p().interactive}><View class="shrink-0"><Icon name="chevronDown" size={12} color={ink.description} /></View></If>
          </View>
        </View>
      )}
    </If>
  );

  /** The permission mode: only where the thread's mode can be changed, and not while the machine cannot take a change. */
  const Mode = () => (
    <If when={!picker()?.reason ? mode() : null}>
      {(entry) => (
        <View ref={touch("mode")} role="button" testID="mode" accessibilityLabel={entry().accessibility} accessibilityHint="选择权限模式"
          onPress={() => nav.present({ kind: "mode" })}
          class="shrink-0 items-center justify-center rounded-full active:bg-fill-weak" style={{ width: TOUCH, height: TOUCH }}>
          <Icon name={MODE_ICON[entry().mode]} size={18} color={entry().danger ? ink.danger : ink.subtitle} />
        </View>
      )}
    </If>
  );

  /** Send, or stop: one button. Long press (or the screen reader's actions) picks 排队 or 立即插话 while a run is active. */
  const Trailing = () => (
    <>
      <If when={action().kind === "send"}>
        <View ref={touch("send")} role="button" testID="send" accessibilityLabel={sendLabel({ working: s.working(), gated: s.limits.gated(), queuesByDefault: queuesByDefault() })}
          accessibilityHint={choices().length ? "长按选择排队或立即插话" : undefined}
          accessibilityState={{ disabled: sendDisabled() }} disabled={sendDisabled()}
          accessibilityActions={choices().length ? sendActions(choices()) : undefined}
          onAccessibilityAction={(event) => sendChosen(event.actionName)}
          onPress={() => send()} onLongPress={() => { if (choices().length) choosingSend.set(true); }}
          class="shrink-0 items-center justify-center rounded-full" classList={{ "bg-primary active:bg-primary-pressed": !sendDisabled(), "bg-fill": sendDisabled() }}
          style={{ width: TOUCH, height: TOUCH }}>
          <Icon name="arrowUp" size={18} color={sendDisabled() ? ink.helper : ink.onPrimary} />
        </View>
      </If>
      <If when={action().kind === "stop"}>
        <View ref={touch("interrupt")} role="button" testID="interrupt" accessibilityLabel="停止" onPress={() => void s.interrupt()}
          class="shrink-0 items-center justify-center rounded-full bg-primary active:bg-primary-pressed" style={{ width: TOUCH, height: TOUCH }}>
          <View class="rounded-[3px] bg-primary-foreground" style={{ width: 13, height: 13 }} />
        </View>
      </If>
    </>
  );

  return (
    <View testID="mobile-composer" class="px-3 pt-1" style={{ paddingBottom: bottom() }}>
      <LimitStrip store={s} />
      <CarryOnChip store={s} />
      <If when={s.unresolvedDrafts().length > 0}><DraftRecovery store={s} /></If>
      <QueuedRows store={s} />
      <StorageUnavailableBanner store={s} />
      <If when={s.quotes().length > 0}>
        <View testID="mobile-composer-quotes" class="flex-row flex-wrap gap-1.5 px-1 pb-2">
          <Each of={s.quotes()} key={(q) => q.id}>
            {(q) => (
              <View class="max-w-full">
                <Chip testID={`quote:${q().id}`} onRemove={() => s.quotes.update((list) => list.filter((x) => x.id !== q().id))} removeLabel="移除引用">
                  <Text class="min-w-0 shrink truncate font-mono text-xs text-title">{q().label}</Text>
                </Chip>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={s.attachments().length > 0}><AttachmentTray store={s} /></If>
      <If when={s.waitingSend() && !s.failedUploads()}>
        <Text testID="send-waiting" class="px-2 pb-1 text-[13px] text-description">附件上传完成后发送</Text>
      </If>
      <If when={!s.waitingSend() && !s.failedUploads() ? s.heldNotice() : null}>
        {(why) => <Text testID="send-held-notice" class="px-2 pb-1 text-[13px] text-warning-fg">{why()}</Text>}
      </If>
      <If when={sendBlockedHint(s.failedUploads())}>
        {(hint) => <Text testID="send-blocked" class="px-2 pb-1 text-[13px] text-description">{hint()}</Text>}
      </If>
      <If when={failure()}>{(message) => <Text testID="send-failed" class="px-2 pb-1 text-[13px] text-danger">{message()}</Text>}</If>
      {/* Why the model cannot be changed now: said, not a button that does nothing. */}
      <If when={picker()?.reason}>
        {(why) => <Text testID="model-blocked" class="px-2.5 pb-1.5 text-[13px] leading-[18px] text-description">{why()}</Text>}
      </If>
      <ComposerMentionChips controller={menu} compact />
      <View ref={(v) => { barRef = v; measured("row:composer-bar")(v); }} onLayout={({ bounds }) => barWidth.set(bounds.size.width)} testID="composer-bar" class="rounded-[28px] border border-hairline bg-surface p-1.5 shadow-md" style={{ minHeight: 56 }}>
        <View class="flex-row items-center gap-0.5">
          <If when={!expanded()}><Attach /></If>
          {/* The one input: it stays mounted through every change of layout. */}
          <View class="min-w-0 flex-1 justify-center" onPress={() => input?.focus()}
            style={{ minHeight: expanded() ? 56 : TOUCH, paddingTop: expanded() ? 8 : 0, paddingBottom: expanded() ? 4 : 0, paddingLeft: expanded() || attachChoices().length === 0 ? 12 : 4, paddingRight: expanded() ? 12 : 4 }}>
            <Input
              ref={(ref) => { input = ref; }}
              testID="composer"
              accessibilityLabel="消息"
              multiline
              autoCorrect={false}
              submitBehavior="newline"
              returnKeyType="default"
              placeholder={placeholder()}
              value={draft()}
              onChange={({ value }) => menu.onChange(value)}
              onSelectionChange={menu.onSelectionChange}
              onCaretMove={menu.onCaretMove}
              onFocus={() => { focused.set(true); menu.onFocus(); }}
              onBlur={() => { focused.set(false); composing.set(false); menu.onBlur(); }}
              onCompositionChange={({ composing: marked }) => { composing.set(marked); menu.setComposing(marked); }}
              pasteBehavior="report"
              onPaste={event => void paste(event, input)}
              onContentSizeChange={({ size }) => {
                if (draft() === "") line.set(Math.max(24, size.height));
                height.set(Math.min(maxField(), Math.max(line(), size.height)));
              }}
              class="text-[17px] leading-6 text-body placeholder:text-helper"
              style={{ height: expanded() ? Math.min(height(), maxField()) : line() }}
            />
          </View>
          <If when={!expanded()}><><If when={noRuntime()} else={<ModelMark />}><MachineLink /></If><Trailing /></></If>
        </View>
        <If when={expanded()}>
          <View class="flex-row items-center gap-0.5">
            <Attach />
            <If when={noRuntime()} else={<ModelChip />}><MachineLink /></If>
            <View class="min-w-0 flex-1" />
            <Mode />
            <Trailing />
          </View>
        </If>
      </View>
      <ComposerMenuPopup controller={menu} anchorRef={() => barRef} width={barWidth} mobile />
      <ChoiceSheet variant="card" open={attaching()} title="添加附件" choices={attachChoices()} selected={null} onSelect={choose} onClose={() => attaching.set(false)} />
      <ChoiceSheet variant="card" open={choosingSend()} title="发送方式" testID="send-choices" choices={choices()} selected={null} onSelect={sendChosen} onClose={() => choosingSend.set(false)} />
    </View>
  );
}
