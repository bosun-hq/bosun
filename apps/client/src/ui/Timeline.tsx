// Timeline rows (Desktop-Thread.dc.html). Rows are recycled by the List: everything reads the
// row's item through the accessor, and per-item UI state (expanded, drafts) lives in the store.
import { classifyReadAttachmentError } from "../data/attachment-storage";
import { matchesTimelineItem } from "../data/limits";
import { messageTimeParts } from "../data/reset-time";
import { withoutCodeSuffix } from "../data/runtime-registry";
import { cleanup, Clipboard, computed, effect, type JSX, signal, Text, token, untracked, View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import type { Store } from "../store";
import { lastThoughtId, liveThoughtPreview, opens, thoughtDuration, thoughtPartsRow } from "../data/thought-row";
import type { AssistantItem, Attachment, BriefItem, ThoughtPart, TimelineItem, UserItem, WorkLogItem } from "../data/types";
import { type BlockContext, REPLY_EXTENSIONS, renderReplyBlock } from "./charts/ChartBlock";
import { fenceTables, openFence } from "./charts/markdown";
import { PlainCodeBlock } from "./Code";
import { ApprovalCard } from "./cards/ApprovalCard";
import { ArtifactCard } from "./cards/ArtifactCard";
import { FileChanges } from "./cards/FileChanges";
import { Notice } from "./cards/Notice";
import { WarningGroup } from "./cards/WarningGroup";
import { PlanCard, PlanReviewCard } from "./cards/PlanReviewCard";
import { QuestionCard } from "./cards/QuestionCard";
import { SecretCard } from "./cards/SecretCard";
import { GeneratedImage } from "./cards/GeneratedImage";
import { ToolCalls } from "./cards/ToolCalls";
import { disclosure, DisclosureArrow, stepArrivals, ThinkingDot } from "./cards/CardMotion";
import { ToolRun } from "./cards/ToolRun";
import { Glyph } from "./glyphs";
import { Button, Chip, Icon, ink } from "./kit";
import { createLoadPhase } from "./loadState";
import { bubbleMarkdown, cardMarkdown, phoneBubbleMarkdown, phoneReplyMarkdown, replyMarkdown } from "./markdown";
import { SafeMarkdown } from "./SafeMarkdown";
import { FileList } from "./media/Files";
import { AgentImages, MessageImages } from "./media/Images";
import { isRasterAttachment, TimelineAttachmentThumbnails } from "./media/ResourceImages";
import { ThreadEventRow } from "./ThreadEventRow";
import { LimitRow } from "./limits/TimelineRows";
import { LiveSubtaskDiffLinks } from "./LiveDiffLinks";
import { openMessageLink } from "./links";
import { openArtifact } from "./artifact-opener";
import { PullRequestCard } from "./PullRequests";
import { holdFor } from "./hold-anchor";
import { runOpening } from "./cards/runOpen";
import { measured, measuredAs } from "./measure";
import { QuoteSelection, ReferenceChips } from "./References";
import { SubagentCard } from "./SubagentCard";
import { SubagentGroup } from "./SubagentGroup";
import { SubtaskCard } from "./SubtaskCard";
import { FORK_COPY } from "../data/thread-fork";
import { TaskResultRow } from "./TaskResultRow";
import { mobileCard } from "./mobile/cards/registry";

/** A worklog row is a file-change card (rows of changed files) when it carries files. */
function fileChanges(item: TimelineItem) {
  return item.kind === "worklog" && (item.files?.length || item.rollup) ? item : null;
}

/** A run of exactly one call is not a run: it is its own tool-call row (a card), with no header over it. */
function soleCall(item: TimelineItem) {
  return item.kind === "worklog" && item.calls?.length === 1;
}

function as<K extends TimelineItem["kind"]>(item: TimelineItem, kind: K) {
  return item.kind === kind ? (item as Extract<TimelineItem, { kind: K }>) : null;
}

function AttachmentChip(props: { attachment: () => Attachment; item: () => string; store: Store; phone?: boolean }) {
  const attachment = props.attachment;
  const status = signal<{ item: string; id: string; text: string; retryable?: boolean } | null>(null);
  const unsupportedStorage = () =>
    !!attachment().unsupportedStorage ||
    (!!attachment().storageId && !props.store.knowsStorageId(attachment().storageId!));
  const currentState = () => {
    const state = status();
    return state?.item === props.item() && state.id === attachment().attachmentId ? state : null;
  };
  const hint = () => {
    if (unsupportedStorage()) return "需要更新 Bosun";
    return currentState()?.text ?? "";
  };
  const retryable = () => !unsupportedStorage() && !!currentState()?.retryable;
  const previewable = () => !unsupportedStorage() && /^(?:text\/|image\/(?:png|jpeg|gif|webp)$|application\/json$)/.test(attachment().mime ?? "");
  const exportable = () => !unsupportedStorage() && !!attachment().attachmentId && !attachment().previewId && !previewable() &&
    props.store.canExportAttachment;
  const press = async () => {
    if (unsupportedStorage()) return;
    const { attachmentId: id, previewId } = attachment();
    if (previewId) {
      await props.store.openSource(previewId, true);
      return;
    }
    if (!id || hint() === "正在读取" || hint() === "正在保存") return;
    const item = props.item();
    const show = (text: string, canRetry = false) => status.set(text ? { item, id, text, retryable: canRetry } : null);
    if (previewable()) {
      show("正在读取");
      try {
        show(await props.store.openAttachment(item, id) ? "" : "格式不支持预览");
      } catch (error) {
        const info = classifyReadAttachmentError(error);
        show(info.message, info.retryable);
      }
    } else if (exportable()) {
      show("正在保存");
      const result = await props.store.exportAttachment(item, id);
      switch (result) {
        case "saved":
        case "cancelled":
          show("");
          break;
        case "unsupported_storage":
          show("需要更新 Bosun", false);
          break;
        case "expired":
          show("附件已过期", false);
          break;
        case "corrupted":
          show("校验失败（内容不一致）", true);
          break;
        case "not_synced":
        case "unavailable":
          show("还没同步到这台设备", true);
          break;
        case "save_failed":
          show("无法保存附件", true);
          break;
      }
    }
  };
  const id = () => attachment().previewId || attachment().attachmentId ? `attachment:${attachment().previewId ?? attachment().attachmentId}` : undefined;
  const pressable = () => attachment().previewId || (attachment().attachmentId && previewable()) || exportable() ? () => void press() : undefined;
  const detailText = () => [attachment().name, props.phone ? "" : attachment().size, hint() || (!props.phone && exportable() ? "另存为" : ""), retryable() ? "点击重试" : ""].filter(Boolean).join(" · ");
  // The iPhone's chip (Mobile-Thread): an 8pt-radius chip on the surface with its type glyph and the name; a 44pt hit area.
  if (props.phone) {
    return (
      <View testID={id()} role={pressable() ? "button" : undefined} accessible onPress={pressable()} accessibilityLabel={detailText()}
        hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
        class="h-7 min-w-0 max-w-full flex-row items-center gap-1.5 overflow-hidden rounded-lg border border-hairline bg-surface px-2.5">
        <View class="shrink-0">
          <If when={/^image\//.test(attachment().mime ?? "") || /\.(png|jpe?g|gif|webp|heic)$/i.test(attachment().name)} else={<Icon name="file" size={14} color={ink.subtitle} />}>
            <Glyph name="image" size={14} />
          </If>
        </View>
        <Text class="min-w-0 shrink truncate text-[13px] text-body">{detailText()}</Text>
      </View>
    );
  }
  return (
    <View ref={id() ? measured(`p5:${id()}`) : undefined} class="min-w-0 max-w-full">
      <Chip testID={id()} onPress={pressable()}>
        <Text class="min-w-0 shrink truncate text-xs text-subtitle">{detailText()}</Text>
      </Chip>
    </View>
  );
}

export function MessageAttachments(props: { item: () => UserItem | BriefItem; store: Store; right?: boolean; phone?: boolean }) {
  const all = () => props.item().attachments ?? [];
  const chips = () => props.store.source.readAttachment
    ? all().filter((a) => !isRasterAttachment(a))
    : all();
  return (
    <If when={all().length > 0}>
      <View class={`max-w-full gap-1.5 ${props.right ? "items-end" : "items-start"}`}>
        <TimelineAttachmentThumbnails itemId={() => props.item().id} attachments={all} store={props.store} right={props.right} />
        <If when={chips().length > 0}>
          <View class={`max-w-full flex-row flex-wrap gap-1.5 ${props.right ? "justify-end" : ""}`}>
            <Each of={chips()}>
              {(f) => <AttachmentChip attachment={f} item={() => props.item().id} store={props.store} phone={props.phone} />}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

/** Fixed height of the quiet desktop message action row: reserved in every state so showing/hiding or ending a stream never shifts layout. */
export const MESSAGE_ACTION_HEIGHT = 24;

const copyFlash = signal<{ id: string; state: "copied" | "failed" } | undefined>(undefined);
let copyFlashTimer: ReturnType<typeof setTimeout> | undefined;
let activeDesktopFooters = 0;

function clearCopyFlashTimer() {
  if (copyFlashTimer !== undefined) {
    clearTimeout(copyFlashTimer);
    copyFlashTimer = undefined;
  }
}

function flashMessageCopy(id: string, state: "copied" | "failed") {
  clearCopyFlashTimer();
  copyFlash.set({ id, state });
  copyFlashTimer = setTimeout(() => {
    copyFlashTimer = undefined;
    if (copyFlash()?.id === id) copyFlash.set(undefined);
  }, 1500);
}

export function copyMessageMarkdown(itemId: string, md: string) {
  void Clipboard.writeText(md).then(
    () => flashMessageCopy(itemId, "copied"),
    () => flashMessageCopy(itemId, "failed"),
  );
}

function MessageActionButton(props: {
  testID: string;
  label: string;
  onPress: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  children: JSX.Element;
}) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      onPress={props.onPress}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}
      class="h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-fill-weak active:bg-fill"
    >
      {props.children}
    </View>
  );
}

function DesktopMessageFooter(props: {
  item: () => UserItem | AssistantItem;
  store: Store;
  align: "left" | "right";
  streaming: () => boolean;
  hovered: () => boolean;
  meta?: () => string | undefined;
  metaTestID?: () => string | undefined;
}) {
  const focused = signal<{ id: string; control: string } | null>(null);
  activeDesktopFooters++;
  cleanup(() => {
    activeDesktopFooters = Math.max(0, activeDesktopFooters - 1);
    const currentId = untracked(() => props.item().id);
    if (activeDesktopFooters === 0 || untracked(copyFlash)?.id === currentId) {
      clearCopyFlashTimer();
      copyFlash.set(undefined);
    }
  });
  const focusProps = (control: string) => ({
    onFocus: () => focused.set({ id: props.item().id, control }),
    onBlur: () => {
      const cur = focused();
      if (cur?.id === props.item().id && cur.control === control) focused.set(null);
    },
  });
  const copyState = () => (copyFlash()?.id === props.item().id ? copyFlash()!.state : undefined);
  const copyLabel = () => (copyState() === "copied" ? "已复制" : copyState() === "failed" ? "无法复制" : "复制");
  const isFailed = () => props.item().kind === "user" && Boolean((props.item() as UserItem).failed);
  const isLast = () => props.store.lastMessageId() === props.item().id;
  const isActive = () =>
    props.hovered() ||
    focused()?.id === props.item().id ||
    isLast() ||
    copyState() !== undefined ||
    isFailed();
  const time = () => messageTimeParts(props.item().ts);
  const canCopy = () => props.item().md.length > 0;
  const canQuote = () => !props.store.readOnly() && props.item().md.trim().length > 0 && !isFailed();

  const actions = () => (
    <View
      testID={`msg-actions:${props.item().id}`}
      class="shrink-0 flex-row items-center gap-0.5"
      style={{ opacity: isActive() ? 1 : 0 }}
      focusWithinStyle={{ opacity: 1 }}
    >
      <If when={props.align === "right" ? time() : null}>
        {(t) => (
          <Text testID={`msg-time:${props.item().id}`} tooltip={t().full} class="shrink-0 px-1 text-xs tabular-nums text-helper">
            {t().compact}
          </Text>
        )}
      </If>
      <If when={canCopy()}>
        <MessageActionButton
          testID={`msg-copy:${props.item().id}`}
          label={copyLabel()}
          onPress={() => copyMessageMarkdown(props.item().id, props.item().md)}
          {...focusProps("copy")}
        >
          <If when={copyState()} else={<Glyph name="copy" size={13} color={ink.description} />}>
            <Icon name={copyState() === "failed" ? "alert" : "check"} size={13} color={copyState() === "failed" ? ink.danger : ink.successFg} />
          </If>
        </MessageActionButton>
      </If>
      <If when={canQuote()}>
        <MessageActionButton
          testID={`msg-quote:${props.item().id}`}
          label="引用到输入框"
          onPress={() => props.store.quoteMessageItem(props.item())}
          {...focusProps("quote")}
        >
          <Glyph name="quote" size={13} color={ink.description} />
        </MessageActionButton>
      </If>
      <If when={props.store.forkKind(props.item().id)}>
        <MessageActionButton
          testID={`msg-fork:${props.item().id}`}
          label={FORK_COPY.fork}
          onPress={() => void props.store.openFork(props.item().id, false)}
          {...focusProps("fork")}
        >
          <Icon name="branch" size={13} color={ink.description} />
        </MessageActionButton>
      </If>
      <If when={props.store.forkKind(props.item().id) === "message"}>
        <MessageActionButton
          testID={`msg-restart:${props.item().id}`}
          label={FORK_COPY.restart}
          onPress={() => void props.store.openFork(props.item().id, true)}
          {...focusProps("restart")}
        >
          <Glyph name="refresh" size={13} color={ink.description} />
        </MessageActionButton>
      </If>
      <If when={props.align === "left" ? time() : null}>
        {(t) => (
          <Text testID={`msg-time:${props.item().id}`} tooltip={t().full} class="shrink-0 px-1 text-xs tabular-nums text-helper">
            {t().compact}
          </Text>
        )}
      </If>
    </View>
  );

  const retryButton = () => (
    <If when={isFailed()}>
      <View
        role="button"
        testID={`msg-retry:${props.item().id}`}
        accessibilityLabel={props.store.retryingMessage(props.item().id) ? "正在重试" : "重试"}
        disabled={!props.store.canRetryMessage(props.item().id)}
        accessibilityState={{ disabled: !props.store.canRetryMessage(props.item().id) }}
        onPress={() => void props.store.retryFailedMessage(props.item().id)}
        {...focusProps("retry")}
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}
        class="h-6 shrink-0 flex-row items-center gap-1 rounded-full bg-fill px-2 hover:bg-fill-medium active:bg-fill-strong"
        classList={{ "opacity-[.45]": !props.store.canRetryMessage(props.item().id) }}
      >
        <Glyph name="refresh" size={12} color={ink.title} />
        <Text class="text-xs font-medium text-title">{props.store.retryingMessage(props.item().id) ? "重试中…" : "重试"}</Text>
      </View>
    </If>
  );

  const metaEl = () => (
    <If when={props.meta?.()}>
      {(meta) => (
        <Text testID={props.metaTestID?.()} class="min-w-0 shrink truncate text-xs text-helper" classList={{ "text-right": props.align === "right" }}>
          {meta()}
        </Text>
      )}
    </If>
  );

  return (
    <View
      testID={`msg-footer:${props.item().id}`}
      class="min-w-0 max-w-full flex-row items-center gap-1.5 overflow-hidden"
      classList={{ "justify-end": props.align === "right" }}
      style={{ height: MESSAGE_ACTION_HEIGHT }}
    >
      <If when={!props.streaming()} else={props.align === "right" ? metaEl() : null}>
        <If when={props.align === "left"} else={<>{retryButton()}{actions()}{metaEl()}</>}>
          {metaEl()}
          {actions()}
        </If>
      </If>
    </View>
  );
}

function mobileMenuSignature(item: UserItem | AssistantItem, store: Store): string {
  const copy = item.md.length > 0 ? "c" : "";
  const quote = !store.readOnly() && item.md.trim().length > 0 && !(item.kind === "user" && item.failed) ? "q" : "";
  const retry = item.kind === "user" && item.failed && store.canRetryMessage(item.id) ? "r" : "";
  const kind = store.forkKind(item.id);
  return `${copy}${quote}${retry}${kind ? "f" : ""}${kind === "message" ? "s" : ""}`;
}

function mobileAccessibilityActionsFor(sig: string) {
  if (!sig) return undefined;
  const actions: { name: string; label: string }[] = [];
  if (sig.includes("c")) actions.push({ name: "copy", label: "复制" });
  if (sig.includes("q")) actions.push({ name: "quote", label: "引用到输入框" });
  if (sig.includes("r")) actions.push({ name: "retry", label: "重试" });
  if (sig.includes("f")) actions.push({ name: "fork", label: FORK_COPY.fork });
  if (sig.includes("s")) actions.push({ name: "restart", label: FORK_COPY.restart });
  return actions.length ? actions : undefined;
}

function runMobileMessageAction(name: string, item: UserItem | AssistantItem, store: Store) {
  if (name === "copy" && item.md.length > 0) copyMessageMarkdown(item.id, item.md);
  else if (name === "quote") store.quoteMessageItem(item);
  else if (name === "retry") void store.retryFailedMessage(item.id);
  else if (name === "fork") void store.openFork(item.id, false);
  else if (name === "restart") void store.openFork(item.id, true);
}

function mobileSelectionMenuFor(
  sig: string,
  getItem: () => UserItem | AssistantItem,
  store: Store,
  onMessageMenu?: (item: UserItem | AssistantItem) => void,
): MenuItem[] | undefined {
  if (!sig) return undefined;
  const items: MenuItem[] = [];
  if (sig.includes("c")) {
    items.push({ label: "复制整条消息", onSelect: () => { const cur = getItem(); copyMessageMarkdown(cur.id, cur.md); } });
  }
  if (sig.includes("q")) {
    items.push({ label: "引用到输入框", onSelect: () => { store.quoteMessageItem(getItem()); } });
  }
  if (sig.includes("r")) {
    items.push({ label: "重试", onSelect: () => { void store.retryFailedMessage(getItem().id); } });
  }
  if (sig.includes("f")) items.push({ label: FORK_COPY.fork, onSelect: () => { void store.openFork(getItem().id, false); } });
  if (sig.includes("s")) items.push({ label: FORK_COPY.restart, onSelect: () => { void store.openFork(getItem().id, true); } });
  if (onMessageMenu && items.length > 0) {
    items.push({ label: "更多操作…", onSelect: () => onMessageMenu(getItem()) });
  }
  return items.length ? items : undefined;
}

function desktopSelectionMenuFor(
  getItem: () => UserItem | AssistantItem,
  store: Store,
  streaming: boolean,
): MenuItem[] | undefined {
  const item = getItem();
  const items: MenuItem[] = [];
  const selected = store.messageSelection();
  if (!streaming && selected?.itemId === item.id && selected.text.trim().length > 0 && store.canQuoteMessage(item.id)) {
    items.push({ label: "引用选中文字", onSelect: () => { void store.quoteMessage(item.id); } });
  }
  if (item.md.length > 0) {
    items.push({ label: "复制整条消息", onSelect: () => { const cur = getItem(); copyMessageMarkdown(cur.id, cur.md); } });
  }
  if (!streaming) {
    if (!store.readOnly() && item.md.trim().length > 0 && !(item.kind === "user" && item.failed)) {
      items.push({ label: "引用到输入框", onSelect: () => { store.quoteMessageItem(getItem()); } });
    }
    if (item.kind === "user" && item.failed && store.canRetryMessage(item.id)) {
      items.push({ label: "重试", onSelect: () => { void store.retryFailedMessage(getItem().id); } });
    }
    const kind = store.forkKind(item.id);
    if (kind) items.push({ label: FORK_COPY.fork, onSelect: () => { void store.openFork(getItem().id, false); } });
    if (kind === "message") items.push({ label: FORK_COPY.restart, onSelect: () => { void store.openFork(getItem().id, true); } });
  }
  return items.length ? items : undefined;
}

function desktopLinkExtraFor(getItem: () => UserItem | AssistantItem, store: Store, streaming: boolean): MenuItem[] {
  const item = getItem();
  const extra: MenuItem[] = [];
  if (item.md.length > 0) {
    extra.push({ label: "复制整条消息", onSelect: () => { const cur = getItem(); copyMessageMarkdown(cur.id, cur.md); } });
  }
  if (!streaming && !store.readOnly() && item.md.trim().length > 0 && !(item.kind === "user" && item.failed)) {
    extra.push({ label: "引用到输入框", onSelect: () => { store.quoteMessageItem(getItem()); } });
  }
  return extra;
}

function UserRow(props: { item: () => UserItem; store: Store; phone?: boolean; rowHovered?: () => boolean; onMessageMenu?: (item: UserItem | AssistantItem) => void }) {
  const hovered = signal<string | null>(null);
  const sending = () => props.item().deliveryStatus === "sending";
  const sendPhase = createLoadPhase(sending, () => props.item().id);
  const displayMeta = () => {
    const meta = props.item().meta || undefined;
    if (!sending() || sendPhase() !== "slow") return meta;
    return props.store.preparingWorktree() ? "正在准备新工作树，完成后自动发送…" : "正在等待机器确认发送…";
  };
  const menuSig = computed(() =>
    props.phone && !sending() && props.onMessageMenu ? mobileMenuSignature(props.item(), props.store) : "",
  );
  const canMenu = () => menuSig().length > 0;
  const a11yActions = computed(() => mobileAccessibilityActionsFor(menuSig()));
  const selectionMenu = computed(() =>
    props.phone
      ? mobileSelectionMenuFor(menuSig(), props.item, props.store, props.onMessageMenu)
      : desktopSelectionMenuFor(props.item, props.store, sending()),
  );
  const openMenuIfIdle = () => {
    // Keep active text selection handles undisturbed; iOS's native edit menu exposes message actions via `selectionMenu`.
    if (props.store.messageSelection()?.itemId === props.item().id) return;
    props.onMessageMenu?.(props.item());
  };
  const time = () => messageTimeParts(props.item().ts);
  // The whole group sits flush right in the column: bubble, attachment chips and meta/actions line.
  return (
    <View
      class="w-full items-end"
      onMouseEnter={!props.phone ? () => hovered.set(props.item().id) : undefined}
      onMouseLeave={!props.phone ? () => { if (hovered() === props.item().id) hovered.set(null); } : undefined}
    >
      <View
        testID={`msg-body:${props.item().id}`}
        onLongPress={canMenu() ? openMenuIfIdle : undefined}
        accessibilityActions={a11yActions()}
        onAccessibilityAction={canMenu() ? (e) => runMobileMessageAction(e.actionName, props.item(), props.store) : undefined}
        class="items-end gap-1.5"
        classList={{ "max-w-[80%]": !props.phone, "max-w-[300px]": !!props.phone }}
      >
        <If when={props.item().steer}>
          <Chip>
            <Text class="text-xs text-info-fg">插话</Text>
          </Chip>
        </If>
        <If when={props.item().via?.kind === "artifact" ? props.item().via : undefined}>
          {(via) => {
            const target = () => props.store.artifact(via().artifact);
            const active = () => target()?.state === "active";
            const threadId = () => props.store.loadedId() ?? props.store.selectedId();
            const label = () => {
              const title = target()?.title;
              return title ? `来自产物 · ${title} v${via().version}` : `来自产物 · v${via().version}`;
            };
            return (
              <Chip
                testID={`user-via-artifact:${via().artifact}`}
                onPress={!props.store.isSecondary && active() && threadId() ? () => openArtifact(props.store, threadId()!, via().artifact) : undefined}
              >
                <Text class="min-w-0 shrink truncate text-xs text-subtitle">{label()}</Text>
              </Chip>
            );
          }}
        </If>
        <If when={props.item().md}>
          <View
            testID={`msg-bubble:${props.item().id}`}
            selectable
            selectionMenu={selectionMenu()}
            onSelectionChange={({ text }) => props.store.selectMessageText(props.item().id, text)}
            class="border px-3.5 py-2.5"
            classList={{
              "border-hairline bg-fill-weak": sending(),
              "border-transparent bg-fill": !sending(),
              "rounded-2xl": !props.phone,
              "rounded-[18px] rounded-br-[6px]": !!props.phone,
            }}
          >
            <SafeMarkdown
              pullRequests={props.store}
              scope={props.item().id}
              markdown={props.item().md}
              selectable
              classes={props.phone ? phoneBubbleMarkdown : bubbleMarkdown}
              renderCodeBlock={PlainCodeBlock}
              onLinkPress={(event) => openMessageLink(props.store, event.url)}
              linkMenuExtra={!props.phone ? () => desktopLinkExtraFor(props.item, props.store, sending()) : undefined}
            />
          </View>
        </If>
        <QuoteSelection itemId={props.item().id} store={props.store} />
        <If when={props.item().refs?.length ? props.item().refs : undefined}>
          {(refs) => <ReferenceChips refs={refs()} store={props.store} right />}
        </If>
        <If when={props.item().images?.length ? props.item().images : null}>
          {(images) => <MessageImages itemId={() => props.item().id} images={images} store={props.store} />}
        </If>
        <If when={props.item().files?.length ? props.item().files : null}>
          {(files) => <FileList right files={files} itemId={() => props.item().id} store={props.store} />}
        </If>
        <MessageAttachments item={props.item} store={props.store} right phone={props.phone} />
        <If when={props.phone} else={
          <DesktopMessageFooter
            item={props.item}
            store={props.store}
            align="right"
            streaming={sending}
            hovered={() => Boolean(props.rowHovered?.() || hovered() === props.item().id)}
            meta={displayMeta}
          />
        }>
          <If when={props.item().failed}>
            <View class="flex-row items-center justify-end gap-2">
              <View
                role="button"
                testID={`msg-retry:${props.item().id}`}
                accessibilityLabel={props.store.retryingMessage(props.item().id) ? "正在重试" : "重试"}
                disabled={!props.store.canRetryMessage(props.item().id)}
                accessibilityState={{ disabled: !props.store.canRetryMessage(props.item().id) }}
                hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                onPress={() => void props.store.retryFailedMessage(props.item().id)}
                class="h-7 shrink-0 flex-row items-center gap-1 rounded-full bg-fill px-2.5 active:bg-fill-strong"
                classList={{ "opacity-[.45]": !props.store.canRetryMessage(props.item().id) }}
              >
                <Glyph name="refresh" size={12} color={ink.title} />
                <Text class="text-xs font-medium text-title">{props.store.retryingMessage(props.item().id) ? "重试中…" : "重试"}</Text>
              </View>
              <If when={displayMeta()}>{(meta) => <Text class="text-right text-xs text-description">{meta()}</Text>}</If>
            </View>
          </If>
          <If when={!props.item().failed && displayMeta()}>
            {(meta) => <Text class="text-right text-xs text-description">{meta()}</Text>}
          </If>
          <If when={!props.item().failed && !displayMeta() ? time() : null}>
            {(t) => <Text testID={`msg-time:${props.item().id}`} class="text-right text-xs tabular-nums text-description">{t().compact}</Text>}
          </If>
        </If>
      </View>
    </View>
  );
}

/** Live elapsed duration text ("1 秒", "3 分 35 秒") while `active()` is true; empty under 1s so short flashes stay quiet.
 * Uses `originMs()` when available so long thinking timers survive virtualized list recycles. */
function useLiveElapsed(active: () => boolean, originMs?: () => number | undefined) {
  const localStart = signal<number | null>(null);
  const now = signal(Date.now());
  effect(() => {
    if (!active()) {
      localStart.set(null);
      return;
    }
    const start = originMs?.() ?? untracked(localStart) ?? Date.now();
    localStart.set(start);
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  return () => {
    const start = originMs?.() ?? localStart();
    if (start === null) return "";
    const elapsed = now() - start;
    return elapsed >= 1000 ? thoughtDuration(elapsed) : "";
  };
}

/** The quiet "thinking" line: a pulsing dot, label, and live elapsed timer (motion.md: a background state; the pulse
 * is opacity only and stands still for reduced motion). A fixed 24pt line, so the row that replaces it
 * does not move what is above it. */
function WorkingMark() {
  const elapsed = useLiveElapsed(() => true);
  return (
    <View accessible testID="working" accessibilityLabel="思考中" class="h-6 flex-row items-center gap-2">
      <ThinkingDot />
      <Text class="text-sm text-description">思考中</Text>
      <If when={elapsed()}>{(text) => <Text class="text-xs tabular-nums text-helper">{text()}</Text>}</If>
    </View>
  );
}

function AssistantRow(props: { item: () => AssistantItem; store: Store; phone?: boolean; rowHovered?: () => boolean; onMessageMenu?: (item: UserItem | AssistantItem) => void }) {
  const hovered = signal<string | null>(null);
  const live = () => props.store.liveFor(props.item().id);
  // One turn is one message: only the turn's last assistant message has a footer; the commentary before it has none, and the
  // turn still being written keeps its blank, fixed-height footer line until it ends (data/turn-footer.ts).
  const footer = () => props.store.footerOf(props.item().id);
  const isStreaming = computed(() => Boolean(live() || props.item().streaming || footer().open));
  const menuSig = computed(() =>
    props.phone && !isStreaming() && props.onMessageMenu ? mobileMenuSignature(props.item(), props.store) : "",
  );
  const canMenu = () => menuSig().length > 0;
  const a11yActions = computed(() => mobileAccessibilityActionsFor(menuSig()));
  const selectionMenu = computed(() =>
    props.phone
      ? mobileSelectionMenuFor(menuSig(), props.item, props.store, props.onMessageMenu)
      : desktopSelectionMenuFor(props.item, props.store, isStreaming()),
  );
  const time = () => messageTimeParts(props.item().ts);
  // A reply row that exists but has no text yet is the agent still thinking: the mark takes the
  // place of the first line (unless reasoning is already shown above it).
  const empty = () => live()?.md === "" && ![...props.store.reasoning().values()].some(r => r.streaming);
  // Desktop-Thread: the line under a finished reply names where it ran ("Mac mini · Claude Code"). A live
  // assistant record carries no time, so only the machine and the runtime show, under the thread's last
  // reply and never while it is still being written; a record that brings its own line keeps it. The runtime is the one
  // the reply's own run had (store.runLabelOf), so a 换 agent after it does not rename it; none recorded, none shown.
  const runLine = () => {
    if (props.phone || props.item().meta || props.item().streaming || live()) return undefined;
    const last = props.store.displayItems().findLast(item => item.kind === "assistant" && !("subagent" in item && item.subagent));
    const run = props.item().run;
    const models = props.store.summary()?.reportedModels;
    const model = run && models && Object.hasOwn(models, run) ? models[run] : undefined;
    if (!model && last?.id !== props.item().id) return undefined;
    const location = props.store.summary()?.location;
    if (!location) return undefined;
    return [props.store.machine(location.machineId)?.name, props.store.runLabelOf(props.item().id).runtime, model].filter(Boolean).join(" · ") || undefined;
  };
  // Charts, stat tiles and tables render natively (./charts): Markdown tables are fenced as
  // ```bosun-table first, and a block the reply is still writing shows a placeholder.
  const streamLive = () => Boolean(live() || props.item().streaming);
  const blocks: BlockContext = {
    store: props.store,
    itemId: () => props.item().id,
    streaming: streamLive,
    streamingOpen: (lang, text) => {
      const l = live();
      const open = l ? openFence(l.md) : null;
      return !!open && open.lang === lang && open.body.trim() === text.trim();
    },
  };
  const openMenuIfIdle = () => {
    if (props.store.messageSelection()?.itemId === props.item().id) return;
    props.onMessageMenu?.(props.item());
  };
  return (
    // The live reply row is the streaming marker. Its activity dot sits in the gutter and the
    // composer's 生成中 says the rest: the desktop action footer keeps a fixed 24pt height in both
    // streaming and settled states so ending a stream or revealing actions never moves the layout.
    <View
      testID={live() ? "streaming" : undefined}
      class="relative gap-1.5"
      onMouseEnter={!props.phone ? () => hovered.set(props.item().id) : undefined}
      onMouseLeave={!props.phone ? () => { if (hovered() === props.item().id) hovered.set(null); } : undefined}
    >
      <If when={live() && !empty()}>
        <View class="absolute -left-3 top-2 h-1.5 w-1.5 rounded-full bg-helper" />
      </If>
      <If when={empty()}><WorkingMark /></If>
      <View
        testID={`msg-body:${props.item().id}`}
        onLongPress={canMenu() ? openMenuIfIdle : undefined}
        accessibilityActions={a11yActions()}
        onAccessibilityAction={canMenu() ? (e) => runMobileMessageAction(e.actionName, props.item(), props.store) : undefined}
        class="gap-1.5"
      >
        <View
          selectable
          selectionMenu={selectionMenu()}
          onSelectionChange={({ text }) => props.store.selectMessageText(props.item().id, text)}
        >
          <SafeMarkdown
            pullRequests={props.store}
            scope={props.item().id}
            testID={`assistant:${props.item().id}`}
            markdown={fenceTables(live()?.md ?? props.item().md)}
            extensions={REPLY_EXTENSIONS}
            renderCustom={(node) => renderReplyBlock(node, blocks)}
            streaming={streamLive()}
            selectable
            classes={props.phone ? phoneReplyMarkdown : replyMarkdown}
            renderCodeBlock={PlainCodeBlock}
            onLinkPress={(event) => openMessageLink(props.store, event.url)}
            linkMenuExtra={!props.phone ? () => desktopLinkExtraFor(props.item, props.store, isStreaming()) : undefined}
          />
        </View>
        <QuoteSelection itemId={props.item().id} store={props.store} />
        <If when={props.item().refs?.length ? props.item().refs : undefined}>
          {(refs) => <ReferenceChips refs={refs()} store={props.store} />}
        </If>
        <If when={props.item().images?.length ? props.item().images : null}>
          {(images) => <AgentImages itemId={() => props.item().id} images={images} store={props.store} />}
        </If>
        <If when={props.item().attachments?.length ? props.item().attachments : null}>
          {(attached) => <TimelineAttachmentThumbnails itemId={() => props.item().id} attachments={attached} store={props.store} />}
        </If>
        <If when={props.item().files?.length ? props.item().files : null}>
          {(files) => <FileList files={files} itemId={() => props.item().id} store={props.store} />}
        </If>
      </View>
      <If when={footer().shown}>
      <If when={props.phone} else={
        <DesktopMessageFooter
          item={props.item}
          store={props.store}
          align="left"
          streaming={isStreaming}
          hovered={() => Boolean(props.rowHovered?.() || hovered() === props.item().id)}
          meta={() => props.item().meta ?? runLine()}
          metaTestID={() => `assistant-meta:${props.item().id}`}
        />
      }>
        <If when={props.item().meta ?? runLine()}>
          {(meta) => <Text testID={`assistant-meta:${props.item().id}`} class="text-xs text-description">{meta()}</Text>}
        </If>
        <If when={!isStreaming() && !(props.item().meta ?? runLine()) ? time() : null}>
          {(t) => <Text testID={`msg-time:${props.item().id}`} class="text-xs tabular-nums text-description">{t().compact}</Text>}
        </If>
      </If>
      </If>
    </View>
  );
}

function WorkLogRow(props: { item: () => WorkLogItem; store: Store; phone?: boolean }) {
  // A run of calls is one collapsed line over the tool-call rows, as on the desktop (cards/runOpen.ts): the reader's choice wins, a
  // failed call opens it by itself, and a run the reader opened stays as they chose. Other work logs (a thought) are `expanded`.
  const run = runOpening(props.store, () => props.item().id, () => props.item().calls ?? []);
  const isRun = () => !!props.item().calls;
  const open = () => isRun() ? run.open() : props.store.expanded().has(props.item().id);
  const identity = () => `${props.store.loadedId()}:${props.item().id}`;
  const details = disclosure(open, identity);
  const arrivalFor = stepArrivals(identity, () => props.item().steps);
  const toggle = () => {
    if (isRun()) void run.toggle();
    else void holdFor(props.store, props.item().id, () => props.store.toggleWorkLog(props.item().id));
  };
  // Reasoning the runtime is streaming or has streamed: one quiet line, its text only when opened.
  // A recorded `reasoning` item brings its text with it; a frame still arriving wins over it.
  // Consecutive thoughts with nothing visible between them are one row (data/work-groups.ts): its parts are read by id from the
  // live frames, and the row keeps the first part's id, so it stays put and open while a part joins it.
  const frameOf = (id: string) => props.item().calls ? undefined : props.store.reasoning().get(id);
  const parts = (): ThoughtPart[] => {
    const item = props.item();
    return item.thoughtParts ?? [{ id: item.id, ...(item.reasoning !== undefined && { text: item.reasoning }), ...(item.reasoningMs !== undefined && { ms: item.reasoningMs }) }];
  };
  // The line is `思考了 12 秒` (`思考中` while the last part streams); a thought with no text has nothing to open and is plain text.
  const line = () => {
    const all = parts();
    const known = !!props.item().thoughtParts || all.some(part => frameOf(part.id) || part.text !== undefined);
    return known && !props.item().calls ? thoughtPartsRow(all, frameOf) : undefined;
  };
  const thoughtText = () => { const row = line(); return row && opens(row) ? row.text : undefined; };
  const liveHeading = () => streaming() && !open() ? liveThoughtPreview(thoughtText()) : undefined;
  const title = () => {
    const row = line();
    return row ? (row.mode === "none" ? "" : row.label) : props.item().summary;
  };
  const fixed = () => { const row = line(); return !!row && !opens(row); };
  const streaming = () => line()?.mode === "streaming";
  const elapsed = useLiveElapsed(streaming, () => {
    const first = parts()[0]?.id ?? props.item().id;
    const last = lastThoughtId(props.item());
    return frameOf(first)?.startedAt ?? frameOf(last)?.startedAt;
  });
  return (
    <View ref={details.ref} class="min-w-0 gap-1.5 overflow-hidden">
      <If when={fixed()} else={
        <View
          role="button"
          testID={`worklog:${props.item().id}`}
          accessibilityState={{ expanded: open() }}
          onPress={toggle}
          class="self-start"
        >
          <If when={props.phone} else={
            // One 24pt line: flush-left pulsing dot while streaming (or chevron when settled), label, and elapsed timer.
            <View class="min-h-6 flex-row items-center gap-1.5">
              <If when={streaming()} else={<DisclosureArrow open={open()} size={12} />}>
                <ThinkingDot />
              </If>
              <Text class="shrink-0 text-sm tabular-nums text-description">{title()}</Text>
              <If when={liveHeading()}>{(heading) => <Text class="min-w-0 shrink truncate text-xs text-helper">· {heading()}</Text>}</If>
              <If when={streaming() && elapsed()}>{(t) => <Text class="shrink-0 text-xs tabular-nums text-helper">{t()}</Text>}</If>
              <If when={streaming()}><DisclosureArrow open={open()} size={12} /></If>
            </View>
          }>
            {/* Mobile-Thread: "工作记录 · 3 步 ›", the names of the steps stay in the opened row. */}
            <View class="min-h-11 flex-row items-center gap-1.5">
              <If when={streaming()}><ThinkingDot /></If>
              <Text class="text-[15px] text-subtitle">{title().replace(/（.*）$/, "")}</Text>
              <If when={streaming() && elapsed()}>{(t) => <Text class="text-xs tabular-nums text-helper">{t()}</Text>}</If>
              <DisclosureArrow open={open()} size={12} />
            </View>
          </If>
        </View>
      }>
        <View testID={`thought:${props.item().id}`} class="min-h-6 flex-row items-center gap-1.5 self-start">
          <If when={streaming()}><ThinkingDot /></If>
          <Text class={props.phone ? "text-[15px] text-subtitle" : "text-sm tabular-nums text-description"}>{title()}</Text>
          <If when={streaming() && elapsed()}>{(t) => <Text class="text-xs tabular-nums text-helper">{t()}</Text>}</If>
        </View>
      </If>
      <If when={props.item().terminalOutput && props.store.canOpenTerminal(props.item().id)}>
        <View class="self-start">
          <Button compact testID={`terminal-output:${props.item().id}`} label="查看终端输出"
            onPress={() => void props.store.openTimelineReference(props.item().id, "terminal")} />
        </View>
      </If>
      <If when={open() ? props.item().calls : undefined}>
        {(calls) => (
          <View class="border-l border-hairline pl-2" style={{ opacity: details.opacity }}>
            <ToolCalls item={() => ({ kind: "tools", id: props.item().id, calls: calls() })} store={props.store} auto={run.byItself} onClose={run.close} />
          </View>
        )}
      </If>
      <If when={open() && !fixed() ? thoughtText() : undefined}>
        {(text) => (
          <View testID={`reasoning:${props.item().id}`} selectable class="border-l border-hairline pl-3" style={{ opacity: details.opacity }}>
            <Text class="text-[13px] leading-5 text-description">{text()}</Text>
          </View>
        )}
      </If>
      <If when={open() && props.item().steps.length > 0}>
        <View class="gap-1 border-l border-hairline pl-3" style={{ opacity: details.opacity }}>
          <Each of={props.item().steps} key={(s) => s.id}>
            {(step) => {
              const arrival = arrivalFor(step().id);
              return <View style={arrival} class="flex-row gap-2">
                <Text class="text-[13px] text-body">{step().title}</Text>
                <If when={step().detail}>{(d) => <Text class="font-mono text-xs text-description">{d()}</Text>}</If>
              </View>;
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** Two or more calls and thoughts are a run with its sentence; one call is the row itself. The phone keeps Mobile-Thread's 工作记录 row. */
function WorkRow(props: { item: () => WorkLogItem; store: Store; phone?: boolean }) {
  return (
    <If when={props.item().call?.generatedImage ? props.item().call : undefined} else={<PlainWorkRow item={props.item} store={props.store} phone={props.phone} />}>
      {(call) => <GeneratedImage id={props.item().id} call={call} store={props.store} />}
    </If>
  );
}

function PlainWorkRow(props: { item: () => WorkLogItem; store: Store; phone?: boolean }) {
  return (
    <If when={props.phone ? undefined : props.item().calls} else={<WorkLogRow item={props.item} store={props.store} phone={props.phone} />}>
      {(calls) => (
        <If when={calls().length > 1} else={<ToolCalls item={() => ({ kind: "tools", id: props.item().id, calls: calls() })} store={props.store} />}>
          <ToolRun item={props.item} store={props.store} />
        </If>
      )}
    </If>
  );
}

function BriefRow(props: { item: () => BriefItem; store: Store }) {
  // "任务说明 · 主线程的 Claude 派发 · 14:02" (Desktop-Split): the parent's title is in the breadcrumb above.
  // The runtime named is the one the main thread's run had when it sent this task (its subtask row), not the thread's current one.
  const dispatcher = () => {
    const runtime = props.item().runtime || props.store.threads().find(thread => thread.id === props.item().source)
      ?.subtasks.find(task => task.childThreadId === props.store.selectedId())?.dispatchedBy;
    return runtime ? `主线程的 ${withoutCodeSuffix(runtime)}` : "主线程";
  };
  return (
    <View testID="task-brief" class="gap-1.5 rounded-xl border border-hairline bg-fill-weak px-3 py-2.5">
      <Text class="text-xs text-description">{`任务说明 · ${dispatcher()} 派发${props.item().at ? ` · ${props.item().at}` : ""}`}</Text>
      <SafeMarkdown pullRequests={props.store} scope={props.item().id} markdown={props.item().md} selectable classes={cardMarkdown}
        renderCodeBlock={PlainCodeBlock} onLinkPress={({ url }) => openMessageLink(props.store, url)} />
      <If when={props.item().refs?.length ? props.item().refs : undefined}>
        {(refs) => <ReferenceChips refs={refs()} store={props.store} />}
      </If>
      <MessageAttachments item={props.item} store={props.store} />
    </View>
  );
}

/** Cards stand 8pt apart on the board; text rows keep 20pt around them. */
const cardKinds = new Set<TimelineItem["kind"]>(["subtask", "subagent", "subagent_group", "approval", "tools", "question", "plan_review", "plan", "secret", "pull-request", "artifact"]);

const isCard = (item: TimelineItem, phone?: boolean) => cardKinds.has(item.kind) || !!fileChanges(item) || (!phone && soleCall(item));

/** One row of the thread's List: the item's kind picks the content (cards live in ./cards). */
/**
 * The item a row's card reads: the last one it had. The list recycles rows, so a row that is handed another kind of item disposes
 * the card of the old one, and in that moment the card's accessor is empty; a card still reading it (an effect that runs before
 * it is disposed) must never see that ("cannot read property 'id' of null").
 */
const holders = new WeakMap<object, () => unknown>();
const keep = <T,>(item: () => T | null | undefined): (() => T) => {
  // One holder per accessor, whatever number of times the JSX asks for it.
  const known = holders.get(item);
  if (known) return known as () => T;
  let last: T | undefined;
  const hold = () => { const now = item(); if (now != null) last = now; return last as T; };
  holders.set(item, hold);
  return hold;
};

export function TimelineRow(props: {
  item: () => TimelineItem;
  store: Store;
  compact?: boolean;
  phone?: boolean;
  covered?: () => boolean;
  onMessageMenu?: (item: UserItem | AssistantItem) => void;
}) {
  // The list may hand a row it is taking away a missing item for a moment before it disposes it: the row (and every card in it) keeps reading the last one it had.
  let last: TimelineItem | undefined;
  const held = () => { const now = props.item(); if (now) last = now; return last as TimelineItem; };
  const s = props.store;
  // On the iPhone a kind with a phone card draws as it; the rest fall back to the desktop rows below, at the phone's width.
  const card = computed(() => props.phone ? mobileCard(s, held()) : undefined);
  const narrow = () => !!props.compact || !!props.phone;
  // Tests compare the rows' places: every row is registered under its item's id (the list recycles rows, so the name follows it).
  const place = measuredAs(() => `timeline-row:${held().id}`);
  const column = measured("timeline-column");
  const rowHover = signal<string | null>(null);
  const rowHovered = () => rowHover() === held().id;
  // The column is as wide as the composer's (808pt, 24pt gutters): rows, cards and the box line up.
  return (
    <View
      ref={(view) => { place(view); if (!narrow()) column(view); }}
      testID={`row:${held().id}`}
      onMouseEnter={!props.phone ? () => rowHover.set(held().id) : undefined}
      onMouseLeave={!props.phone ? () => { if (rowHover() === held().id) rowHover.set(null); } : undefined}
      class="w-full max-w-[808px] self-center rounded-2xl"
      classList={{
        "px-3": !!props.compact, "px-5": !!props.phone, "px-6": !props.compact && !props.phone,
        "py-1": isCard(held(), props.phone),
        "py-1.5": held().kind === "thread_event" || held().kind === "worklog" || held().kind === "working",
        "py-2.5": held().kind !== "thread_event" && held().kind !== "worklog" && held().kind !== "working" && !isCard(held(), props.phone),
        "bg-info-bg": matchesTimelineItem(held(), s.highlight() ?? undefined) || matchesTimelineItem(held(), s.match()?.itemId),
      }}
    >
      <If when={card()} else={<>
        <If when={as(held(), "brief")}>{(b) => <BriefRow item={keep(b)} store={s} />}</If>
        <If when={as(held(), "user")}>{(u) => <UserRow item={keep(u)} store={s} phone={props.phone} rowHovered={rowHovered} onMessageMenu={props.onMessageMenu} />}</If>
        <If when={as(held(), "task_result")}>{(r) => <TaskResultRow item={keep(r)} store={s} phone={props.phone} />}</If>
        <If when={as(held(), "assistant")}>{(a) => <AssistantRow item={keep(a)} store={s} phone={props.phone} rowHovered={rowHovered} onMessageMenu={props.onMessageMenu} />}</If>
        <If when={as(held(), "working")}><WorkingMark /></If>
        <If when={fileChanges(held())}>{(w) => <FileChanges item={keep(w)} store={s} secondary={narrow()} />}</If>
        <If when={fileChanges(held()) ? null : as(held(), "worklog")}>{(w) => <WorkRow item={keep(w)} store={s} phone={props.phone} />}</If>
        <If when={as(held(), "approval")}>{(a) => <ApprovalCard item={keep(a)} store={s} covered={props.covered} />}</If>
        <If when={as(held(), "pull-request")}>
          {(item) => (
            <If when={s.pullRequest(keep(item)().ref)}>{(pr) => <PullRequestCard pr={pr} store={s} location="timeline" />}</If>
          )}
        </If>
        <If when={as(held(), "subtask")}>
          {(st) => <><SubtaskCard item={keep(st)} store={s} covered={props.covered} /><LiveSubtaskDiffLinks item={keep(st)} store={s} /></>}
        </If>
        <If when={as(held(), "subagent")}>{(a) => <SubagentCard item={keep(a)} store={s} covered={props.covered} />}</If>
        <If when={as(held(), "subagent_group")}>{(g) => <SubagentGroup item={keep(g)} store={s} covered={props.covered} />}</If>
        <If when={as(held(), "question")}>{(q) => <QuestionCard item={keep(q)} store={s} />}</If>
        <If when={as(held(), "plan_review")}>{(p) => <PlanReviewCard item={keep(p)} store={s} />}</If>
        <If when={as(held(), "plan")}>{(p) => <PlanCard item={keep(p)} />}</If>
        <If when={as(held(), "tools")}>{(t) => <ToolCalls item={keep(t)} store={s} />}</If>
        <If when={as(held(), "thread_event")}>{(event) => <ThreadEventRow machine={s.machineLabel(s.summary()?.location.machineId ?? "")} item={keep(event)} />}</If>
        <If when={as(held(), "notice")}>{(n) => <Notice item={keep(n)} store={s} phone={props.phone} />}</If>
        <If when={as(held(), "warning_group")}>{(w) => <WarningGroup item={keep(w)} store={s} phone={props.phone} />}</If>
        <If when={as(held(), "secret")}>{(x) => <SecretCard item={keep(x)} store={s} />}</If>
        <If when={as(held(), "artifact")}>{(a) => <ArtifactCard item={keep(a)} store={s} />}</If>
        <LimitRow item={held} store={s} onShowDetails={narrow() ? undefined : s.detailsCard.show} />
      </>}>{(element) => element()}</If>
      <If when={s.readThroughItem() === held().id}>
        <Text testID="synced-read-position" class="pt-1 text-right text-xs text-description">已读至此</Text>
      </If>
    </View>
  );
}
