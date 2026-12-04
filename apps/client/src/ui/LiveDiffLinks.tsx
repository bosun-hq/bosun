import { batch, effect, signal, Text, View } from "nsh";
import { sameDiffAttempt, type DiffAttempt, type LiveDiffSource, type ReviewableChange } from "../data/live-diff-notes";
import { diffRowFilePath } from "../data/diff-row-target";
import type { FileChangeRow, SubtaskItem } from "../data/types";
import type { Store } from "../store";
import { Button } from "./kit";
import { targetWho } from "../data/subtask-target";

type Change = ReviewableChange & { item: string };

function openDiff(store: Store, context: string, change: Change, child?: { item: SubtaskItem; attempt: DiffAttempt }) {
  const { diff, index, hash, timestamp, run, item } = change;
  const thread = child?.attempt.thread ?? context;
  const live: LiveDiffSource = { thread, item, index, hash, timestamp, run,
    ...(child && { parent: { thread: context, attempt: child.attempt } }) };
  const id = JSON.stringify([context, thread, item, index, hash, timestamp, run, child?.attempt.attempt]);
  if (store.diffReview()?.id === id) return;
  const target = child ? {
    subtaskId: child.item.id,
    label: `回复子任务 · ${targetWho(child.item, store.machineLabel).line}`,
    runtime: targetWho(child.item, store.machineLabel).runtime,
  } : null;
  batch(() => {
    store.diffReview.set({ id, diff, target, live });
  });
}

/** Opens a file-change row where its diff reads best: the diff view at that file, or, when the record has
 * no diff to show, the right panel's files tab at the file. */
export function openFileChange(store: Store, row: FileChangeRow) {
  const thread = store.loadedId();
  if (!thread || thread !== store.selectedId() || store.readOnly()) return;
  const { diff } = row;
  if (diff) {
    if (store.source.commandActions?.sendDiffNotes) {
      openDiff(store, thread, { ...diff, item: row.item });
      return;
    }
    const id = JSON.stringify([thread, row.item, diff.index, diff.hash, diff.timestamp, diff.run]);
    if (store.diffReview()?.id === id) return;
    store.diffReview.set({ id, diff: diff.diff, target: null });
    return;
  }
  const summary = store.summary();
  const root = summary?.id === thread ? summary.location.path : "";
  const path = row.previewPath ? diffRowFilePath(row.previewPath, root) : undefined;
  batch(() => {
    store.diffReview.set(null);
    store.openFiles(path);
  });
}

/** The parent card points to an attempt, while its authenticated file changes live in the child. */
export function LiveSubtaskDiffLinks(props: { item: () => SubtaskItem; store: Store }) {
  const store = props.store;
  const actions = store.source.commandActions;
  const loading = signal(false);
  const message = signal("");
  const loaded = signal<{ thread: string; cursor: number; attempt: DiffAttempt; changes: Change[] } | null>(null);
  let mounted = true;
  effect(() => () => { mounted = false; });
  const current = (thread: string, cursor: number, attempt: DiffAttempt) => mounted && store.view() === "thread" &&
    store.selectedId() === thread && store.loadedId() === thread && store.timelineKey() === cursor && store.settled() &&
    !store.readOnly() && sameDiffAttempt(attempt, props.item().diffAttempt);
  const fetch = async () => {
    const thread = store.loadedId();
    const cursor = store.timelineKey();
    const attempt = props.item().diffAttempt;
    if (!actions?.subtaskDiffs || !thread || !attempt || loading() || !current(thread, cursor, attempt)) return;
    loaded.set(null);
    message.set("");
    loading.set(true);
    try {
      const changes = await actions.subtaskDiffs(thread, attempt);
      if (!current(thread, cursor, attempt)) return;
      if (changes.length > 0) loaded.set({ thread, cursor, attempt, changes });
      else message.set("最近的子会话记录中没有可批注的差异。");
    } catch {
      if (current(thread, cursor, attempt)) message.set("无法读取此子任务的差异，请重试。");
    } finally {
      if (mounted) loading.set(false);
    }
  };
  const displayed = () => {
    const list = loaded();
    return list && current(list.thread, list.cursor, list.attempt) ? list : null;
  };
  return (
    <If when={actions?.subtaskDiffs && !store.readOnly() && props.item().diffAttempt}>
      <View class="mt-1 items-start gap-1">
        <Button testID={`review-subtask-diffs:${props.item().id}`} label="查看子任务差异" compact disabled={loading()} onPress={() => void fetch()} />
        <If when={message()}>{(text) => <Text class="text-xs text-description">{text()}</Text>}</If>
        <If when={displayed()}>
          {(list) => (
            <Each of={list().changes} key={(change) => `${change.item}:${change.index}`}>
              {(change) => <Button testID={`review-child-file:${change().item}:${change().index}`} label={change().diff.file} compact onPress={() => {
                const active = displayed();
                if (active) openDiff(store, active.thread, change(), { item: props.item(), attempt: active.attempt });
              }} />}
            </Each>
          )}
        </If>
      </View>
    </If>
  );
}
