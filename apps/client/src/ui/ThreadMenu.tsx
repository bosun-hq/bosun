// The "…" menu of one thread, in a sidebar row and in the thread's top bar. 重命名 opens a small dialog; 置顶 / 取消置顶
// and 归档 / 取消归档 are reversible signed edits and run at once (a pin shows at once and goes back if the edit fails);
// 删除线程 is permanent, so it opens a confirmation that says so. Each entry exists only when
// the source can perform it (no command, no menu item), and a thread with no entry has no "…" at all. A failed edit
// stays visible in the menu, in words (`threadActionFailure`), never an id or a path. A queued edit shows as
// pending (正在归档…) until the relay returns it, and cannot be queued twice.
//
// The delete confirmation is NOT a child of the menu: a sidebar row hides its "…" when the pointer or focus leaves it,
// and a dialog that belonged to it would vanish with it. `ThreadDeleteDialog` is mounted once by the app shell and
// opened through `store.requestThreadDelete`.
import { type Signal, signal, Text, token, View } from "nsh";
import { Input, Popover } from "nsh/base";
import {
  archivedTarget, canRetryDelete, pinnedTarget, threadDeleteLines, threadDeleteMessages, threadMenuEntries, threadMenuProgress, TITLE_TOO_LONG,
  titleCounter, titleEdit, type ThreadDeleteOutcome, type ThreadMenuEntry,
} from "../data/thread-actions";
import type { Store } from "../store";
import { Button } from "./kit";
import { Bullets, DangerButton, Glyph, Modal } from "./settings/AccountPage";

export function Entry(props: { id: string; label: string; danger?: boolean; disabled?: boolean; onPress: () => void }) {
  return <View testID={props.id} role="button" accessibilityLabel={props.label} disabled={props.disabled}
    onPress={() => { if (!props.disabled) props.onPress(); }}
    class="h-8 justify-center rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill-weak" classList={{ "opacity-40": !!props.disabled }}>
    <Text class="text-sm" classList={{ "text-title": !props.danger, "text-danger": !!props.danger }}>{props.label}</Text>
  </View>;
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

/** A single-line field over the title. Enter saves and Escape cancels, except while an input method composes: the Enter
 * that commits a composition (and the Escape that cancels one) belongs to the input method. The title is trimmed and at
 * most 200 code points (§6). */
function RenameDialog(props: { store: Store; request: { id: string; title: string } }) {
  const s = props.store;
  const text = signal(props.request.title);
  const error = signal<string | null>(null);
  const composing = signal(false);
  // The submit that ends a composition can arrive right after the composition reports it ended.
  let composedAt = 0;
  const busy = () => s.threadBusy().has(props.request.id);
  const edit = () => titleEdit(text());
  const tooLong = () => { const current = edit(); return !current.ok && current.reason === "too_long"; };
  const close = () => { if (!composing()) s.threadRenameRequest.set(null); };
  const save = async () => {
    if (composing() || Date.now() - composedAt < 50 || busy() || !edit().ok) return;
    error.set(null);
    const failure = await s.renameThread(props.request.id, text());
    if (failure) error.set(failure);
    else s.threadRenameRequest.set(null);
  };
  return <Modal id="thread-rename-dialog" title="重命名线程" close={close} height={220} dismissable={!busy()}>
    <View style={{ gap: 6 }}>
      <Text class="text-xs font-medium leading-4 text-subtitle">标题</Text>
      <Input testID="thread-rename-input" accessibilityLabel="标题" autoFocus autoCorrect={false}
        value={text()} onChange={({ value }) => { text.set(value); error.set(null); }}
        onCompositionChange={({ composing: active }) => { if (!active && composing()) composedAt = Date.now(); composing.set(active); }}
        onSubmit={() => void save()}
        focusStyle={{ borderColor: token(tooLong() ? "danger" : "focus"), borderWidth: 2 }}
        class={`h-10 rounded-lg border bg-surface px-3 text-sm text-title ${tooLong() ? "border-danger-border" : "border-input"}`} />
    </View>
    <If when={error() ?? (tooLong() ? TITLE_TOO_LONG : titleCounter(text()))}>{message =>
      <Text testID="thread-rename-note" class="text-xs leading-4" classList={{ "text-danger": !!error() || tooLong(), "text-description": !error() && !tooLong() }}>{message()}</Text>}</If>
    <View class="mt-1.5 flex-row justify-end gap-2">
      <Button testID="thread-rename-cancel" label="取消" variant="tertiary" onPress={() => s.threadRenameRequest.set(null)} disabled={busy()} />
      <Button testID="thread-rename-save" label={busy() ? "正在保存…" : "保存"} variant="primary" onPress={() => void save()}
        disabled={busy() || !edit().ok} />
    </View>
  </Modal>;
}

/** `variant`: "row" is the 24pt control of a sidebar row, "bar" the 28pt toggle of the top bar. `open` lets the host
 * keep the control shown while the menu is open, `onFocusChange` while the control itself has keyboard focus. */
export function ThreadMenu(props: {
  store: Store; id: string; archived: boolean; name: string; variant: "row" | "bar"; idPrefix: string; open?: Signal<boolean>;
  onFocusChange?: (focused: boolean) => void;
}) {
  const s = props.store;
  const menu = props.open ?? signal(false);
  const pinned = () => !!s.threads().find((t) => t.id === props.id)?.pinned;
  const entries = () => threadMenuEntries({
    archived: props.archived, canArchive: s.canArchive(), canDelete: s.canDelete(props.id), connected: s.connection() === "connected",
    pinned: pinned(), canPin: s.canPin(props.id), canRename: s.canRename(props.id),
  });
  const waiting = () => s.archiveWaitingFor(props.id) !== undefined;
  const busy = () => s.threadBusy().has(props.id);
  const failure = () => s.threadFailure().get(props.id);
  const pressed = signal<ThreadMenuEntry["id"] | null>(null);
  const run = async (entry: ThreadMenuEntry) => {
    pressed.set(entry.id);
    if (entry.id === "delete") { menu.set(false); s.requestThreadDelete(props.id); return; }
    if (entry.id === "rename") { menu.set(false); s.requestThreadRename(props.id); return; }
    // A pin shows at once; a refusal puts it back and stays in the menu.
    if (entry.id === "pin" || entry.id === "unpin") { if (await s.setPinned(props.id, pinnedTarget(entry.id))) menu.set(false); return; }
    // The edit is signed and queued; the row says 正在归档… until the relay returns it. A refusal stays in the menu.
    if (await s.setArchived(props.id, archivedTarget(entry.id))) menu.set(false);
  };
  const label = (entry: ThreadMenuEntry) => {
    if (entry.danger || entry.id === "rename") return entry.label;
    // A pin is drawn at once (the row moves), so its entry has no progress words; it is only held while the edit is signed.
    if (entry.id !== "archive" && entry.id !== "unarchive") return entry.label;
    const target = s.archiveWaitingFor(props.id);
    const archiving = busy() && (pressed() === "archive" || pressed() === "unarchive");
    return archiving || target !== undefined ? threadMenuProgress(target === false ? "unarchive" : entry.id) : entry.label;
  };
  return <If when={entries().length > 0}>
    <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
      trigger={<View testID={`${props.idPrefix}:${props.id}`} role="button" accessibilityLabel={`${props.name} 的更多操作`} focusable
        onFocus={() => props.onFocusChange?.(true)} onBlur={() => props.onFocusChange?.(false)}
        class={`shrink-0 items-center justify-center hover:bg-fill-weak active:bg-fill ${props.variant === "row" ? "h-6 w-6 rounded-md" : "h-7 w-7 rounded-lg"}`}
        classList={{ "bg-fill": menu() }}><Glyph name="more" size={props.variant === "row" ? 16 : 18} tint="subtitle" /></View>}
      popupClass="w-[220px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md">
      <Each of={entries()} key={(entry) => entry.id}>{(entry) =>
        <Entry id={`${props.idPrefix}-${entry().id}:${props.id}`} danger={!!entry().danger}
          disabled={!!entry().disabled || (!entry().danger && (busy() || waiting()))}
          label={label(entry())} onPress={() => void run(entry())} />}</Each>
      <If when={failure()}>{message => <Text testID={`${props.idPrefix}-error:${props.id}`} class="px-2.5 pb-1.5 pt-1 text-xs text-danger">{message()}</Text>}</If>
    </Popover>
  </If>;
}
