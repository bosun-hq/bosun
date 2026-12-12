// Settings → 机器 → 临时目录 (#586, protocol §5.2.2). One row per scratch directory the machine reports: the thread's
// own title, the size (a lower bound at the 1 GiB limit, a dash when the machine could verify neither) and, unless the
// directory is idle, its state. Removal is a permanent file deletion, so it sits in the row's menu and needs a
// confirmation that names it; the signed command is built when the person confirms, never earlier (src/data/scratch.ts).
import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Popover } from "nsh/base";
import {
  canRetryRemoval, countUnchanged, isLowerBound, mergeScratchRows, needsRefresh, refreshDelay, refreshesList, scratchAction, scratchRemoveMessages,
  scratchSizeText, scratchStateLabels, type ScratchDirectory, type ScratchRemoveOutcome, type ScratchSource,
} from "../../data/scratch";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { threadDisplayTitle } from "../../data/threadTitle";
import { Button } from "../kit";
import { Bullets, DangerButton, Glyph, Modal } from "./AccountPage";
import { Section } from "./parts";

function MenuEntry(props: { id: string; label: string; danger?: boolean; disabled?: boolean; onPress: () => void }) {
  return <View testID={props.id} role="button" accessibilityLabel={props.label} disabled={props.disabled}
    onPress={() => { if (!props.disabled) props.onPress(); }}
    class="h-8 justify-center rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill-weak" classList={{ "opacity-40": !!props.disabled }}>
    <Text class="text-sm" classList={{ "text-title": !props.danger, "text-danger": !!props.danger }}>{props.label}</Text>
  </View>;
}

function RemoveDialog(props: {
  name: string; machine: string; busy: () => boolean; online: () => boolean; outcome: () => ScratchRemoveOutcome | null; resume: boolean;
  confirm: () => void; close: () => void;
}) {
  const failure = () => {
    const outcome = props.outcome();
    return outcome && outcome.kind !== "removed" ? outcome : null;
  };
  const retry = () => { const outcome = failure(); return !!outcome && canRetryRemoval(outcome.kind); };
  const action = () => props.busy() ? "正在移除…" : !props.online() ? "机器离线" : retry() ? "重试移除" : "移除文件";
  return <Modal id="scratch-remove-dialog" title={`永久移除“${props.name}”的临时目录？`} close={props.close} height={330} dismissable={!props.busy()}
    footer={request => (
      <View class="mt-1.5 flex-row items-center justify-end gap-2">
        <View class="shrink-0"><Button testID="scratch-remove-cancel" label={failure() && !retry() ? "关闭" : "取消"} variant="tertiary" onPress={request} disabled={props.busy()} /></View>
        <If when={!failure() || retry()}>
          <DangerButton id="scratch-remove-confirm" label={props.resume ? "继续移除文件" : "移除文件"} text={action()} busy={props.busy() || !props.online()}
            onPress={() => { if (!props.busy() && props.online()) props.confirm(); }} />
        </If>
      </View>
    )}>
    <Bullets lines={[
      `这会永久删除 ${props.machine} 上该线程临时目录里的所有文件，无法恢复`,
      "线程和聊天记录会保留，但不能再向它派新任务",
    ]} />
    <If when={failure()}>{outcome => <Text testID="scratch-remove-error" class="text-sm text-danger">{scratchRemoveMessages[outcome().kind as Exclude<ScratchRemoveOutcome["kind"], "removed">]}</Text>}</If>
  </Modal>;
}

function Row(props: {
  row: ScratchDirectory; name: string; last: boolean; removing: boolean; remove: () => void;
}) {
  const menu = signal(false);
  const action = () => scratchAction(props.row.state, props.removing);
  const size = () => scratchSizeText(props.row.bytes);
  return <View testID={`scratch-row:${props.row.thread}`} class="min-h-[58px] flex-row items-center gap-4 px-1 py-2.5"
    classList={{ "border-b border-hairline": !props.last }}>
    <Text class="min-w-0 flex-1 truncate text-sm font-medium leading-[22px] text-title">{props.name}</Text>
    <Text accessibilityLabel={isLowerBound(props.row.bytes) ? `至少 ${size().slice(2)}` : size()}
      class="w-[72px] shrink-0 text-right text-sm tabular-nums text-description">{size()}</Text>
    {/* An idle directory says nothing: only a state that needs attention is named. */}
    <View class="w-[64px] shrink-0">
      <If when={props.row.state !== "idle"}><Text class="text-sm text-subtitle">{scratchStateLabels[props.row.state as "busy" | "removing"]}</Text></If>
    </View>
    <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
      trigger={<View testID={`scratch-menu:${props.row.thread}`} role="button" accessibilityLabel={`${props.name} 的更多操作`}
        class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
      popupClass="w-[220px] rounded-xl border border-hairline bg-popover p-1 shadow-md">
      <MenuEntry id={`scratch-remove:${props.row.thread}`} label={action().label} danger={action().kind !== "none"} disabled={action().kind === "none"}
        onPress={() => { menu.set(false); props.remove(); }} />
    </Popover>
  </View>;
}

export function ScratchSection(props: { machine: Machine; store: Store; source: ScratchSource }) {
  const rows = signal<readonly ScratchDirectory[] | null>(null);
  const failed = signal(false);
  const target = signal<ScratchDirectory | null>(null);
  const busy = signal(false);
  const outcome = signal<ScratchRemoveOutcome | null>(null);
  const removing = signal<ReadonlySet<string>>(new Set());
  /** The follow-up reads of a `removing` row have stopped (see `refreshDelay`); 刷新 starts them again. */
  const stalled = signal(false);
  /** Counts finished reads, so the follow-up read of a `removing` row is armed even when the answer did not change. */
  const reads = signal(0);
  let generation = 0;
  let unchanged = 0;
  /** Bumped whenever another machine is chosen: an answer that started under an earlier value is not for this page. */
  let epoch = 0;
  let loadedFor = "";
  // Memos: a refreshed machine list that says the same thing must not start another signed read.
  const machineId = computed(() => props.machine.id);
  const reachable = computed(() => props.machine.online && !props.machine.presenceUnknown);
  const name = (thread: string) => threadDisplayTitle({ title: props.store.threads().find(entry => entry.id === thread)?.title, id: thread });
  const load = async (manual = false) => {
    if (manual) { unchanged = 0; stalled.set(false); }
    const mine = ++generation;
    const machine = props.machine.id;
    try {
      const next = await props.source.list(machine);
      if (mine !== generation) return;
      failed.set(false);
      rows.update(prev => {
        const merged = mergeScratchRows(prev, next);
        unchanged = countUnchanged(unchanged, merged !== prev);
        return merged;
      });
    } catch {
      if (mine === generation) { failed.set(true); unchanged = countUnchanged(unchanged, false); }
    } finally {
      if (mine === generation) reads.update(count => count + 1);
    }
  };
  // Read when the page opens, each time the machine comes back, and when another machine is chosen: the page is not
  // remounted for that, so one machine's rows are cleared before the next machine is read.
  effect(() => {
    const id = machineId();
    const ok = reachable();
    untracked(() => {
      if (id !== loadedFor) {
        loadedFor = id;
        epoch++;
        rows.set(null);
        failed.set(false);
        target.set(null);
        outcome.set(null);
        busy.set(false);
        removing.set(new Set());
        stalled.set(false);
        unchanged = 0;
      }
      // Only the machine and its reachability start a read; whatever the source touches while sending does not.
      if (ok) void load();
    });
    return () => { generation++; };
  });
  // A machine that reports a removal in progress is asked again, less and less often, and then no more.
  effect(() => {
    reads();
    if (!reachable() || !needsRefresh(rows())) { stalled.set(false); return; }
    const delay = refreshDelay(unchanged);
    if (delay === null) { stalled.set(true); return; }
    const timer = setTimeout(() => void load(), delay);
    return () => clearTimeout(timer);
  });
  const open = (row: ScratchDirectory) => { outcome.set(null); target.set(row); };
  const close = () => { if (!busy()) target.set(null); };
  const confirm = async () => {
    const row = target();
    const machine = props.machine.id;
    const mine = epoch;
    if (!row || busy() || !reachable()) return;
    busy.set(true);
    outcome.set(null);
    removing.update(set => new Set(set).add(row.thread));
    let result: ScratchRemoveOutcome;
    try {
      // The signed command, with its own deadline, is built inside `remove` at this moment.
      result = await props.source.remove(machine, row.thread);
    } catch {
      // The command could not even be built (a malformed thread id): nothing was sent.
      result = { kind: "not_sent" };
    }
    // Another machine was chosen meanwhile (even if the first one was chosen again): this answer is not for this page.
    if (mine !== epoch) return;
    removing.update(set => { const next = new Set(set); next.delete(row.thread); return next; });
    busy.set(false);
    unchanged = 0;
    if (result.kind === "removed") {
      // The writer said it is gone; the read below confirms, and brings the row back if it was not.
      rows.update(prev => prev && prev.filter(entry => entry.thread !== row.thread));
      target.set(null);
    } else {
      outcome.set(result);
    }
    if (refreshesList(result.kind)) void load();
  };
  return <Section title="临时目录" action={<If when={stalled()}>
    <Button testID="scratch-refresh" label="刷新" variant="tertiary" compact onPress={() => void load(true)} />
  </If>}>
    <If when={reachable()} else={<Text testID="scratch-offline" class="px-1 text-sm text-description">机器离线，暂时无法读取。</Text>}>
      <If when={rows()} else={
        <If when={failed()} else={<Text testID="scratch-loading" class="px-1 text-sm text-description">正在读取…</Text>}>
          <View class="flex-row items-center gap-3 px-1">
            <Text testID="scratch-error" class="text-sm text-danger">无法读取临时目录。</Text>
            <Button testID="scratch-retry" label="重试" variant="tertiary" compact onPress={() => void load(true)} />
          </View>
        </If>}>{list => <>
        <If when={list().length > 0} else={<Text testID="scratch-empty" class="px-1 text-sm text-description">没有临时目录</Text>}>
          <Each of={list()}>{(row, index) => <Row row={row()} name={name(row().thread)} last={index() === list().length - 1}
            removing={removing().has(row().thread)} remove={() => open(row())} />}</Each>
        </If>
        <If when={failed()}>
          <View class="flex-row items-center gap-3 px-1 pt-2">
            <Text testID="scratch-error" class="text-sm text-danger">无法刷新临时目录。</Text>
            <Button testID="scratch-retry" label="重试" variant="tertiary" compact onPress={() => void load(true)} />
          </View>
        </If>
      </>}</If>
    </If>
    <If when={target()}>{row => <RemoveDialog name={name(row().thread)} machine={props.machine.name} resume={row().state === "removing"}
      busy={busy} online={reachable} outcome={outcome} confirm={() => void confirm()} close={close} />}</If>
  </Section>;
}
