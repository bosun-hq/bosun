// The "…" menu of one thread, in a sidebar row and in the thread's top bar. 归档 / 取消归档 is a reversible signed
// edit and runs at once; 删除线程 is permanent, so it opens a confirmation that says so. Each entry exists only when
// the source can perform it (no command, no menu item), and a thread with no entry has no "…" at all. A failed edit
// stays visible in the menu, in words (`threadActionFailure`), never an id or a path. A queued edit shows as
// pending (正在归档…) until the relay returns it, and cannot be queued twice.
//
// The delete confirmation is NOT a child of the menu: a sidebar row hides its "…" when the pointer or focus leaves it,
// and a dialog that belonged to it would vanish with it. `ThreadDeleteDialog` is mounted once by the app shell and
// opened through `store.requestThreadDelete`.
import { type Signal, signal, Text, View } from "nsh";
import { Popover } from "nsh/base";
import {
  archivedTarget, canRetryDelete, threadDeleteLines, threadDeleteMessages, threadMenuEntries, threadMenuProgress, type ThreadDeleteOutcome,
  type ThreadMenuEntry,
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

/** `variant`: "row" is the 24pt control of a sidebar row, "bar" the 28pt toggle of the top bar. `open` lets the host
 * keep the control shown while the menu is open, `onFocusChange` while the control itself has keyboard focus. */
export function ThreadMenu(props: {
  store: Store; id: string; archived: boolean; name: string; variant: "row" | "bar"; idPrefix: string; open?: Signal<boolean>;
  onFocusChange?: (focused: boolean) => void;
}) {
  const s = props.store;
  const menu = props.open ?? signal(false);
  const entries = () => threadMenuEntries({
    archived: props.archived, canArchive: s.canArchive(), canDelete: s.canDelete(props.id), connected: s.connection() === "connected",
  });
  const waiting = () => s.archiveWaitingFor(props.id) !== undefined;
  const busy = () => s.threadBusy().has(props.id);
  const failure = () => s.threadFailure().get(props.id);
  const run = async (entry: ThreadMenuEntry) => {
    if (entry.id === "delete") { menu.set(false); s.requestThreadDelete(props.id); return; }
    // The edit is signed and queued; the row says 正在归档… until the relay returns it. A refusal stays in the menu.
    if (await s.setArchived(props.id, archivedTarget(entry.id))) menu.set(false);
  };
  const label = (entry: ThreadMenuEntry) => {
    if (entry.danger) return entry.label;
    const target = s.archiveWaitingFor(props.id);
    return busy() || target !== undefined ? threadMenuProgress(target === false ? "unarchive" : entry.id) : entry.label;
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
