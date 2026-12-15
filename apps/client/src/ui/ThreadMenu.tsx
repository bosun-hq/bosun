// The "…" menu and top-bar title menu of one thread: in-thread find, pin, complete, task status,
// rename, fork, copy submenu (title / working dir / thread ID / full Markdown), project settings,
// archive and permanent delete. Each entry exists only when backed by a real capability (no dead
// controls), and a thread with no core edit entry has no menu at all. A failed edit stays visible
// in the menu, in words (`threadActionFailure`), never an id or a path. A queued edit shows as
// pending (正在归档…) until the relay returns it, and cannot be queued twice.
//
// The delete confirmation is NOT a child of the menu: a sidebar row hides its "…" when the pointer or focus leaves it,
// and a dialog that belonged to it would vanish with it. `ThreadDeleteDialog` is mounted once by the app shell and
// opened through `store.requestThreadDelete`.
import { Clipboard, computed, type Signal, signal, Text, token, View } from "nsh";
import { Input, Popover } from "nsh/base";
import { ticketEdit } from "../data/sidebar-tasks";
import { isImported } from "../data/t3";
import {
  archivedTarget, canRetryDelete, formatThreadMarkdown, pinnedTarget, threadDeleteLines, threadDeleteMessages,
  threadMenuEntries, threadMenuProgress, TITLE_TOO_LONG, titleCounter, titleEdit,
  type ThreadDeleteOutcome, type ThreadMenuEntry,
} from "../data/thread-actions";
import type { Store } from "../store";
import { Glyph as MediaGlyph } from "./glyphs";
import { Button, Icon, ink } from "./kit";
import { compositionTracker } from "./ime";
import { glidingHighlight } from "./glidingHighlight";
import { popupMotion } from "./motion";
import { Bullets, DangerButton, Glyph, Modal } from "./settings/AccountPage";
import { shortcutHint } from "./shortcuts";

export function Entry(props: {
  id: string;
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  submenu?: boolean;
  trash?: boolean;
  onPress: () => void;
  highlight?: ReturnType<typeof glidingHighlight>;
}) {
  const hover = props.highlight?.item(!!props.danger, () => !!props.disabled);
  return (
    <View
      {...hover}
      testID={props.id}
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={props.submenu ? { expanded: !!props.expanded } : undefined}
      disabled={props.disabled}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      class="h-8 flex-row items-center gap-2 rounded-lg px-2.5"
      classList={{
        "opacity-40": !!props.disabled,
        "hover:bg-fill-weak": !hover,
        "active:bg-fill-weak": !props.danger,
        "active:bg-danger-bg": !!props.danger,
      }}
    >
      <If when={props.trash}>
        <MediaGlyph name="trash" size={14} color={ink.danger} />
      </If>
      <Text class="min-w-0 flex-1 truncate text-sm" classList={{ "text-title": !props.danger, "text-danger": !!props.danger }}>
        {props.label}
      </Text>
      <If when={props.hint}>
        {(hint) => <Text class="shrink-0 text-xs text-helper">{hint()}</Text>}
      </If>
      <If when={props.submenu}>
        <Icon name={props.expanded ? "chevronDown" : "chevronRight"} size={14} color={ink.description} />
      </If>
    </View>
  );
}

/** The one delete confirmation of the window. */
export function ThreadDeleteDialog(props: { store: Store }) {
  const s = props.store;
  return <If when={s.threadDeleteRequest()}>{request => <DeleteDialog store={s} request={request()} />}</If>;
}

function DeleteDialog(props: { store: Store; request: { id: string; name: string; imported: boolean; scratch: boolean; scratchManaged: boolean } }) {
  const s = props.store;
  const outcome = signal<ThreadDeleteOutcome | null>(null);
  const busy = () => s.threadBusy().has(props.request.id);
  const close = () => { if (!busy()) s.threadDeleteRequest.set(null); };
  const failure = () => {
    const current = outcome();
    return current && current.kind !== "deleted" ? current : null;
  };
  const retry = () => { const current = failure(); return !!current && canRetryDelete(current.kind); };
  const confirm = async () => {
    if (busy()) return;
    outcome.set(null);
    const result = await s.deleteThread(props.request.id);
    if (result.kind === "deleted") s.threadDeleteRequest.set(null);
    else outcome.set(result);
  };
  return <Modal id="thread-delete-dialog" title={`永久删除“${props.request.name}”？`} close={close} height={420} dismissable={!busy()}>
    <Bullets lines={threadDeleteLines(props.request)} />
    <If when={failure()}>{current => <Text testID="thread-delete-error" class="text-sm text-danger">
      {threadDeleteMessages[current().kind as Exclude<ThreadDeleteOutcome["kind"], "deleted">]}</Text>}</If>
    <View class="mt-1.5 flex-row justify-end gap-2">
      <Button testID="thread-delete-cancel" label={failure() && !retry() ? "关闭" : "取消"} variant="tertiary" onPress={close} disabled={busy()} />
      <If when={!failure() || retry()}>
        <DangerButton id="thread-delete-confirm" label="删除线程" text={busy() ? "正在删除…" : retry() ? "重试删除" : "删除线程"} busy={busy()}
          onPress={() => void confirm()} />
      </If>
    </View>
  </Modal>;
}

/** The one rename dialog of the window. */
export function ThreadRenameDialog(props: { store: Store }) {
  const s = props.store;
  return <If when={s.threadRenameRequest()}>{request => <RenameDialog store={s} request={request()} />}</If>;
}

/** A single-line field over the title (plus optional ticket key when supported). Enter saves and Escape cancels, except
 * while an input method composes. The title is trimmed and at most 200 code points (§6); ticket at most 64 code points. */
function RenameDialog(props: { store: Store; request: { id: string; title: string; ticket: string } }) {
  const s = props.store;
  const text = signal(props.request.title);
  const ticket = signal(props.request.ticket);
  const error = signal<string | null>(null);
  const composing = signal(false);
  const saving = signal(false);
  const composition = compositionTracker();
  // The submit that ends a composition can arrive right after the composition reports it ended.
  let composedAt = 0;
  const busy = () => saving() || s.threadBusy().has(props.request.id);
  const canTicket = () => s.canTicket(props.request.id);
  const edit = () => titleEdit(text());
  const parsedTicket = () => canTicket() ? ticketEdit(ticket()) : { ok: true as const, ticket: null };
  const tooLong = () => { const current = edit(); return !current.ok && current.reason === "too_long"; };
  const ticketError = () => {
    const t = parsedTicket();
    return t.ok ? null : t.reason === "too_long" ? "Ticket 编号最多 64 个字" : "Ticket 编号不能包含控制字符";
  };
  const close = () => { if (!composing() && !busy()) s.threadRenameRequest.set(null); };
  const save = async () => {
    if (composing() || Date.now() - composedAt < 50 || busy() || !edit().ok || !parsedTicket().ok) return;
    error.set(null);
    saving.set(true);
    try {
      const failure = canTicket()
        ? await s.updateTaskMeta(props.request.id, { title: text(), ticket: ticket() })
        : await s.renameThread(props.request.id, text());
      if (failure) error.set(failure);
      else s.threadRenameRequest.set(null);
    } finally {
      saving.set(false);
    }
  };
  return <Modal id="thread-rename-dialog" title="重命名线程" close={close} height={canTicket() ? 290 : 220} dismissable={!busy()}>
    <If when={canTicket()}>
      <View style={{ gap: 6 }}>
        <Text class="text-xs font-medium leading-4 text-subtitle">Ticket 编号（可选）</Text>
        <Input testID="thread-ticket-input" accessibilityLabel="Ticket 编号" placeholder="例如 BOS-412，留空清除" autoCorrect={false}
          value={ticket()} onChange={({ value }) => { ticket.set(value); error.set(null); }}
          onCompositionChange={({ composing: active }) => { if (!active && composing()) composedAt = Date.now(); composing.set(active); composition(active); }}
          onBlur={() => { composing.set(false); composition(false); }}
          onSubmit={() => void save()}
          focusStyle={{ borderColor: token(ticketError() ? "danger" : "focus"), borderWidth: 2 }}
          class={`h-9 rounded-lg border bg-surface px-3 font-mono text-sm text-title ${ticketError() ? "border-danger-border" : "border-input"}`} />
      </View>
    </If>
    <View style={{ gap: 6 }}>
      <Text class="text-xs font-medium leading-4 text-subtitle">标题</Text>
      <Input testID="thread-rename-input" accessibilityLabel="标题" autoFocus autoCorrect={false}
        value={text()} onChange={({ value }) => { text.set(value); error.set(null); }}
        onCompositionChange={({ composing: active }) => { if (!active && composing()) composedAt = Date.now(); composing.set(active); composition(active); }}
        onBlur={() => { composing.set(false); composition(false); }}
        onSubmit={() => void save()}
        focusStyle={{ borderColor: token(tooLong() ? "danger" : "focus"), borderWidth: 2 }}
        class={`h-10 rounded-lg border bg-surface px-3 text-sm text-title ${tooLong() ? "border-danger-border" : "border-input"}`} />
    </View>
    <If when={error() ?? ticketError() ?? (tooLong() ? TITLE_TOO_LONG : titleCounter(text()))}>{message =>
      <Text testID="thread-rename-note" class="text-xs leading-4" classList={{ "text-danger": !!error() || !!ticketError() || tooLong(), "text-description": !error() && !ticketError() && !tooLong() }}>{message()}</Text>}</If>
    <View class="mt-1.5 flex-row justify-end gap-2">
      <Button testID="thread-rename-cancel" label="取消" variant="tertiary" onPress={() => s.threadRenameRequest.set(null)} disabled={busy()} />
      <Button testID="thread-rename-save" label={busy() ? "正在保存…" : "保存"} variant="primary" onPress={() => void save()}
        disabled={busy() || !edit().ok || !parsedTicket().ok} />
    </View>
  </Modal>;
}

/** Whether `ThreadMenu` has at least one backed core operation for `id`. */
export function hasThreadMenuActions(store: Store, id: string, archived: boolean): boolean {
  const thread = store.threads().find((t) => t.id === id);
  return threadMenuEntries({
    archived,
    canArchive: store.canArchive(),
    canDelete: store.canDelete(id),
    connected: store.connection() === "connected",
    pinned: !!thread?.pinned,
    canPin: store.canPin(id),
    canRename: store.canRename(id),
    canWorkStatus: store.canWorkStatus(id),
    workStatus: thread?.workStatus,
    taskStatus: thread ? store.taskStatusOf(thread) : undefined,
  }).length > 0;
}

/** `variant`:
 * - "row": the 24pt "…" control of a sidebar row
 * - "bar": the 28pt "…" toggle of the top bar
 * - "title": the clickable thread title + chevron dropdown in the top bar breadcrumb
 * `open` lets the host keep the control shown while the menu is open, `onFocusChange` while the control itself has keyboard focus. */
export function ThreadMenu(props: {
  store: Store; id: string; archived: boolean; name: string; variant: "row" | "bar" | "title"; idPrefix: string; open?: Signal<boolean>;
  onFocusChange?: (focused: boolean) => void;
}) {
  const s = props.store;
  const menu = props.open ?? signal(false);
  const copyOpen = signal(false);
  const thread = () => s.threads().find((t) => t.id === props.id);
  const pinned = () => !!thread()?.pinned;
  const connected = () => s.connection() === "connected";
  const entries = () => threadMenuEntries({
    archived: props.archived, canArchive: s.canArchive(), canDelete: s.canDelete(props.id), connected: connected(),
    pinned: pinned(), canPin: s.canPin(props.id), canRename: s.canRename(props.id),
    canWorkStatus: s.canWorkStatus(props.id),
    workStatus: thread()?.workStatus,
    taskStatus: thread() ? s.taskStatusOf(thread()!) : undefined,
  });
  const entryById = (id: ThreadMenuEntry["id"]) => entries().find((entry) => entry.id === id);
  const waiting = () => s.archiveWaitingFor(props.id) !== undefined;
  const busy = () => s.threadBusy().has(props.id);
  const failure = () => s.threadFailure().get(props.id);
  const pressed = signal<ThreadMenuEntry["id"] | "complete" | null>(null);
  const isActiveThread = () => s.screen() === "thread" && s.selectedId() === props.id;
  const canFind = () => isActiveThread();
  const canComplete = () => !props.archived && s.canArchive() && !isImported(thread());
  const forkTargetId = () => {
    if (!isActiveThread() || s.loadedId() !== props.id) return undefined;
    return s.items().findLast((item) => !("subagent" in item && item.subagent) && Boolean(s.forkKind(item.id)))?.id;
  };
  const copyPath = () => thread()?.location.path || "";
  const conversationMarkdown = () => {
    if (s.loadedId() !== props.id) return "";
    return formatThreadMarkdown(props.name, s.items());
  };
  const canProjectSettings = () => !s.readOnly() && Boolean(thread()?.location.projectId || thread()?.workspace || thread()?.location.path);

  const closeMenu = () => {
    copyOpen.set(false);
    menu.set(false);
  };

  const run = async (entry: ThreadMenuEntry) => {
    pressed.set(entry.id);
    if (entry.id === "delete") { closeMenu(); s.requestThreadDelete(props.id); return; }
    if (entry.id === "rename") { closeMenu(); s.requestThreadRename(props.id); return; }
    if (entry.id === "status_todo") { if (await s.setWorkStatus(props.id, "todo")) closeMenu(); return; }
    if (entry.id === "status_review") { if (await s.setWorkStatus(props.id, "review")) closeMenu(); return; }
    if (entry.id === "status_clear") { if (await s.setWorkStatus(props.id, null)) closeMenu(); return; }
    // A pin shows at once; a refusal puts it back and stays in the menu.
    if (entry.id === "pin" || entry.id === "unpin") { if (await s.setPinned(props.id, pinnedTarget(entry.id))) closeMenu(); return; }
    // The edit is signed and queued; the row says 正在归档… until the relay returns it. A refusal stays in the menu.
    if (await s.setArchived(props.id, archivedTarget(entry.id))) closeMenu();
  };

  const runComplete = async () => {
    pressed.set("complete");
    if (await s.completeThread(props.id)) closeMenu();
  };

  const runFind = () => {
    closeMenu();
    s.split.restoreMain();
    s.search.set("");
    s.searchOpen.set(false);
    s.findOpen.set(true);
  };

  const runFork = () => {
    const target = forkTargetId();
    if (!target) return;
    closeMenu();
    void s.openFork(target, false);
  };

  const runCopy = (text: string) => {
    if (!text) return;
    void Clipboard.writeText(text).catch(() => {});
    closeMenu();
  };

  const runProjectSettings = () => {
    closeMenu();
    s.openSettingsSection("projects");
  };

  const label = (entry: ThreadMenuEntry) => {
    if (entry.danger || entry.id === "rename") return entry.label;
    // A pin is drawn at once (the row moves), so its entry has no progress words; it is only held while the edit is signed.
    if (entry.id !== "archive" && entry.id !== "unarchive") return entry.label;
    const target = s.archiveWaitingFor(props.id);
    const archiving = busy() && (pressed() === "archive" || pressed() === "unarchive");
    return archiving || target !== undefined ? threadMenuProgress(target === false ? "unarchive" : entry.id) : entry.label;
  };

  const align = props.variant === "title" ? "start" : "end";
  const motion = computed(() => popupMotion("bottom", align));
  const pinEntry = () => entryById("pin") ?? entryById("unpin");
  const statusEntries = () => entries().filter((e) => e.id === "status_todo" || e.id === "status_review" || e.id === "status_clear");
  const renameEntry = () => entryById("rename");
  const archiveEntry = () => entryById("archive") ?? entryById("unarchive");
  const deleteEntry = () => entryById("delete");

  const hasGroup1 = () => canFind() || !!pinEntry() || canComplete() || statusEntries().length > 0;
  const hasGroup2 = () => !!renameEntry() || !!forkTargetId();
  const hasGroup3 = () => true; // Copy submenu is always available once menu exists
  const hasGroup4 = () => !!archiveEntry() || !!deleteEntry();

  const Divider = () => <View class="my-1 h-[1px] bg-hairline" />;

  const Rows = () => {
    const highlight = glidingHighlight();
    const editDisabled = (entry: ThreadMenuEntry) => !!entry.disabled || (!entry.danger && (busy() || waiting()));
    return (
      <View class="relative gap-0.5" onMouseLeave={highlight.hide}>
        <View testID="thread-menu-highlight" class={highlight.class()} style={highlight.style()} />

        {/* Group 1: Find, Pin, Complete, Workflow Status */}
        <If when={canFind()}>
          <Entry highlight={highlight} id={`${props.idPrefix}-find:${props.id}`} label="在会话中查找" hint={shortcutHint("find")} onPress={runFind} />
        </If>
        <If when={pinEntry()}>
          {(entry) => (
            <Entry highlight={highlight} id={`${props.idPrefix}-${entry().id}:${props.id}`}
              disabled={editDisabled(entry())} label={label(entry())} onPress={() => void run(entry())} />
          )}
        </If>
        <If when={canComplete()}>
          <Entry highlight={highlight} id={`${props.idPrefix}-complete:${props.id}`} label="搞定"
            disabled={!connected() || busy() || waiting()} onPress={() => void runComplete()} />
        </If>
        <Each of={statusEntries()} key={(entry) => entry.id}>
          {(entry) => (
            <Entry highlight={highlight} id={`${props.idPrefix}-${entry().id}:${props.id}`}
              disabled={editDisabled(entry())} label={label(entry())} onPress={() => void run(entry())} />
          )}
        </Each>

        {/* Group 2: Rename, Fork */}
        <If when={hasGroup1() && hasGroup2()}><Divider /></If>
        <If when={renameEntry()}>
          {(entry) => (
            <Entry highlight={highlight} id={`${props.idPrefix}-rename:${props.id}`}
              disabled={editDisabled(entry())} label={label(entry())} onPress={() => void run(entry())} />
          )}
        </If>
        <If when={forkTargetId()}>
          <Entry highlight={highlight} id={`${props.idPrefix}-fork:${props.id}`} label="从此会话分叉" onPress={runFork} />
        </If>

        {/* Group 3: Copy submenu & Project Settings */}
        <If when={(hasGroup1() || hasGroup2()) && hasGroup3()}><Divider /></If>
        <Entry
          highlight={highlight}
          id={`${props.idPrefix}-copy:${props.id}`}
          label="复制"
          submenu
          expanded={copyOpen()}
          onPress={() => copyOpen.update((open) => !open)}
        />
        <If when={copyOpen()}>
          <View class="ml-2 border-l border-hairline pl-1">
            <Entry highlight={highlight} id={`${props.idPrefix}-copy-title:${props.id}`} label="复制标题" onPress={() => runCopy(props.name)} />
            <If when={copyPath()}>
              {(path) => <Entry highlight={highlight} id={`${props.idPrefix}-copy-path:${props.id}`} label="复制工作目录" onPress={() => runCopy(path())} />}
            </If>
            <Entry highlight={highlight} id={`${props.idPrefix}-copy-id:${props.id}`} label="复制线程 ID" onPress={() => runCopy(props.id)} />
            <If when={conversationMarkdown()}>
              {(md) => <Entry highlight={highlight} id={`${props.idPrefix}-copy-md:${props.id}`} label="复制对话 Markdown" onPress={() => runCopy(md())} />}
            </If>
          </View>
        </If>
        <If when={canProjectSettings()}>
          <Entry highlight={highlight} id={`${props.idPrefix}-project-settings:${props.id}`} label="项目设置" onPress={runProjectSettings} />
        </If>

        {/* Group 4: Archive & Delete */}
        <If when={(hasGroup1() || hasGroup2() || hasGroup3()) && hasGroup4()}><Divider /></If>
        <If when={archiveEntry()}>
          {(entry) => (
            <Entry highlight={highlight} id={`${props.idPrefix}-${entry().id}:${props.id}`}
              disabled={editDisabled(entry())} label={label(entry())} onPress={() => void run(entry())} />
          )}
        </If>
        <If when={deleteEntry()}>
          {(entry) => (
            <Entry highlight={highlight} id={`${props.idPrefix}-delete:${props.id}`} danger trash
              disabled={editDisabled(entry())} label={label(entry())} onPress={() => void run(entry())} />
          )}
        </If>
      </View>
    );
  };

  const trigger = () => {
    if (props.variant === "title") {
      return (
        <View
          desktop={{ windowDrag: false }}
          testID={`${props.idPrefix}:${props.id}`}
          role="button"
          accessibilityLabel={`${props.name} 的更多操作`}
          focusable
          onFocus={() => props.onFocusChange?.(true)}
          onBlur={() => props.onFocusChange?.(false)}
          class="min-w-0 shrink flex-row items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-fill-weak active:bg-fill"
          classList={{ "bg-fill-weak": menu() }}
        >
          <Text testID="thread-title" class="min-w-0 shrink truncate text-sm font-semibold text-title">
            {props.name}
          </Text>
          <View class="shrink-0">
            <Icon name="chevronDown" size={14} color={ink.description} />
          </View>
        </View>
      );
    }
    return (
      <View
        testID={`${props.idPrefix}:${props.id}`}
        role="button"
        accessibilityLabel={`${props.name} 的更多操作`}
        focusable
        onFocus={() => props.onFocusChange?.(true)}
        onBlur={() => props.onFocusChange?.(false)}
        class={`shrink-0 items-center justify-center hover:bg-fill-weak active:bg-fill ${props.variant === "row" ? "h-6 w-6 rounded-md" : "h-7 w-7 rounded-lg"}`}
        classList={{ "bg-fill": menu() }}
      >
        <Glyph name="more" size={props.variant === "row" ? 16 : 18} tint="subtitle" />
      </View>
    );
  };

  return (
    <If when={entries().length > 0}>
      <Popover
        open={menu()}
        onOpenChange={({ open }) => {
          menu.set(open);
          if (!open) copyOpen.set(false);
        }}
        placement="bottom"
        align={align}
        popupStyle={motion().style}
        popupStartingStyle={motion().start}
        popupEndingStyle={motion().end}
        trigger={trigger()}
        popupClass="w-[236px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md"
      >
        <Rows />
        <If when={failure()}>
          {(message) => <Text testID={`${props.idPrefix}-error:${props.id}`} class="px-2.5 pb-1.5 pt-1 text-xs text-danger">{message()}</Text>}
        </If>
      </Popover>
    </If>
  );
}
