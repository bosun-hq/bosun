// A finished subtask's outcome handed to this thread's agent. It is the subtask speaking, not the user: a quiet, left-aligned row
// named after the subtask (its card's title, machine and runtime) instead of a right-aligned bubble, with the result as Markdown
// (folded when long) and a copy button. Pressing the name scrolls to the subtask's card. In the queue it is one dashed line that
// says what will happen to it and what it waits for: the writer accepts no edit, cancel or promote for it.
import { Clipboard, signal, Text, View } from "nsh";
import type { QueuedMessage, SubtaskSummary, TaskResultItem, ThreadId } from "../data/types";
import { queuedResultText as waitText } from "../data/queue-copy";
import type { Store } from "../store";
import { Glyph } from "./glyphs";
import { Icon, ink } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import { cardMarkdown } from "./markdown";
import { PlainCodeBlock } from "./Code";
import { openMessageLink } from "./links";
import { SafeMarkdown } from "./SafeMarkdown";

/** A result longer than this starts folded. */
export const TASK_RESULT_FOLD_LINES = 10;
const FOLD_CHARS = 800;
const FOLD_HEIGHT = TASK_RESULT_FOLD_LINES * 22;

function subtaskOf(store: Store, task?: string, child?: ThreadId): SubtaskSummary | undefined {
  const tasks = store.summary()?.subtasks ?? [];
  return (task ? tasks.find(row => row.task === task) : undefined) ?? (child ? tasks.find(row => row.childThreadId === child) : undefined);
}

const folds = (md: string) => md.split("\n").length > TASK_RESULT_FOLD_LINES || md.length > FOLD_CHARS;

export function TaskResultRow(props: { item: () => TaskResultItem; store: Store; phone?: boolean; openThread?: (id: ThreadId) => void }) {
  const s = props.store;
  const open = signal(false);
  const copied = signal<"copied" | "failed" | null>(null);
  const subtask = () => subtaskOf(s, props.item().task, props.item().childThreadId);
  const title = () => subtask()?.title;
  const place = () => [subtask()?.machine, subtask()?.runtime].filter(Boolean).join(" · ");
  const folded = () => folds(props.item().md) && !open();
  const copy = () => {
    void Clipboard.writeText(props.item().md).then(() => copied.set("copied"), () => copied.set("failed"));
    setTimeout(() => copied.set(null), 1500);
  };
  return (
    <View testID={`task-result:${props.item().id}`} class="gap-1.5 rounded-xl border border-hairline px-3 py-2.5">
      <View
        testID={`task-result-source:${props.item().id}`}
        accessible
        role={subtask() ? "button" : undefined}
        accessibilityLabel={title() ? `子任务结果：${title()}，查看子任务` : "子任务结果"}
        onPress={subtask() ? () => s.reveal(subtask()!.id) : undefined}
        class="min-w-0 flex-row items-center gap-1.5 self-start rounded-md"
        classList={{ "hover:bg-fill-weak active:bg-fill": !!subtask() }}
      >
        <If when={subtask()?.runtime}>{(runtime) => <RuntimeLogo runtime={runtime()} size={14} />}</If>
        <Text class="shrink-0 text-xs text-description">子任务结果</Text>
        <If when={title()}>
          {(t) => <Text testID={`task-result-title:${props.item().id}`} class="min-w-0 shrink truncate text-xs font-medium text-subtitle">{t()}</Text>}
        </If>
        <If when={place()}>
          {(p) => <Text class="min-w-0 shrink truncate text-xs text-description">{p()}</Text>}
        </If>
        <If when={props.item().steer}>
          <Text class="shrink-0 text-xs text-description">· 并入本轮</Text>
        </If>
      </View>
      <View testID={`task-result-body:${props.item().id}`} class="overflow-hidden" style={folded() ? { maxHeight: FOLD_HEIGHT } : undefined}>
        <SafeMarkdown pullRequests={s} scope={props.item().id} markdown={props.item().md || "（没有返回内容）"} selectable classes={cardMarkdown}
          renderCodeBlock={PlainCodeBlock} onLinkPress={({ url }) => {
            if (props.openThread && url.startsWith("bosun://")) void s.openSubtaskLink(url, props.openThread);
            else openMessageLink(s, url);
          }} />
      </View>
      <View class="h-6 flex-row items-center gap-1">
        <If when={folds(props.item().md)}>
          <View testID={`task-result-more:${props.item().id}`} role="button" accessibilityLabel={open() ? "收起" : "展开"}
            onPress={() => open.set(!open())} class="h-6 justify-center rounded-md px-1 hover:bg-fill-weak active:bg-fill">
            <Text class="text-xs text-description">{open() ? "收起" : "展开"}</Text>
          </View>
        </If>
        <View testID={`task-result-copy:${props.item().id}`} role="button"
          accessibilityLabel={copied() === "copied" ? "已复制" : copied() === "failed" ? "无法复制" : "复制"}
          tooltip={copied() === "copied" ? "已复制" : copied() === "failed" ? "无法复制" : "复制"}
          onPress={copy} class="h-6 w-6 items-center justify-center rounded-md hover:bg-fill-weak active:bg-fill">
          <If when={copied()} else={<Glyph name="copy" size={13} color={ink.description} />}>
            <Icon name={copied() === "failed" ? "alert" : "check"} size={13} color={copied() === "failed" ? ink.danger : ink.successFg} />
          </If>
        </View>
      </View>
    </View>
  );
}

/** What happens to a result that waits in the queue, and what it waits for when the thread shows why. */
export function queuedResultText(store: Store, q: QueuedMessage): string {
  const result = q.taskResult!;
  const title = subtaskOf(store, result.task, result.childThreadId)?.title;
  const machineId = store.summary()?.location.machineId;
  const queue = store.queued();
  const waiting = store.summary()?.waiting[0];
  return waitText({
    ...(title && { title }), ...(result.unknown && { unknown: true }),
    machine: machineId ? store.machine(machineId) : null,
    limited: store.limits.gated(),
    behindRefused: queue.slice(0, Math.max(0, queue.findIndex(row => row.id === q.id))).some(row => row.refused),
    working: store.working(),
    ...(waiting && { waiting }),
  });
}

export function QueuedTaskResult(props: { item: () => QueuedMessage; index: () => number; store: Store }) {
  const s = props.store;
  const subtask = () => subtaskOf(s, props.item().taskResult?.task, props.item().taskResult?.childThreadId);
  return (
    <View testID={`queued-result:${props.index()}`} class="w-full items-end py-2.5">
      <View accessible role={subtask() ? "button" : undefined} accessibilityLabel={queuedResultText(s, props.item())}
        onPress={subtask() ? () => s.reveal(subtask()!.id) : undefined}
        class="max-w-[80%] min-w-0 flex-row items-center gap-1.5 rounded-xl border border-dashed border-hairline px-3 py-2"
        classList={{ "hover:bg-fill-weak active:bg-fill": !!subtask() }}>
        <If when={subtask()?.runtime}>{(runtime) => <RuntimeLogo runtime={runtime()} size={14} />}</If>
        <Text testID={`queued-result-text:${props.index()}`} class="min-w-0 shrink text-xs text-description">{queuedResultText(s, props.item())}</Text>
      </View>
    </View>
  );
}
