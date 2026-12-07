// Desktop-Usage-Limit C4: the child finished on its own account while its parent is paused.
import { Text, View } from "nsh";
import { resetText } from "../../data/limits";
import type { SubtaskItem } from "../../data/types";
import type { Store } from "../../store";
import { Badge, Button, seriesColor, TaskCard } from "../kit";
import { targetWho } from "../../data/subtask-target";

export function parentPausedCompletion(item: SubtaskItem, store: Store): boolean {
  const thread = store.selectedId();
  return item.state === "done" && !store.readOnly() && !!thread && !!store.limits.threadLimit(thread) && store.limits.gated();
}

export function ParentPausedSubtaskCard(props: { item: () => SubtaskItem; store: Store }) {
  const thread = () => props.store.selectedId() ?? "";
  const limit = () => props.store.limits.threadLimit(thread());
  const open = () => { if (thread()) void props.store.openSubtaskTab(thread(), props.item().id); };
  const target = () => targetWho(props.item(), props.store.machineLabel).line;
  const next = () => {
    const at = limit()?.resetAt;
    const item = props.item();
    const delivery = thread() && props.store.loadedId() === thread()
      ? props.store.summary()?.subtasks.find(task => task.id === item.id && task.attempt === item.attempt)?.resultDelivery
      : undefined;
    const paused = `主线程暂停中${at == null ? "" : `，${resetText(at, props.store.limits.now())} 继续`}`;
    if (delivery === "delivered") return `结果已送达，${paused}。`;
    if (delivery === "queued") return `结果已排队，${paused}，继续时会先读到它。`;
    return `结果已返回，尚未确认 agent 已收到。${paused}。`;
  };
  return <TaskCard testID={`subtask:${props.item().id}`} label={`子任务：${props.item().title} · 完成`} ring="neutral" series={seriesColor(props.item().target)}
    header={<Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{`子任务 · ${target()}`}</Text>}
    badge={<Badge text="完成" tone="success" />}
    foot={{ label: "打开子会话", meta: props.item().elapsed, onPress: open, testID: `open:${props.item().id}` }}>
    <Text class="text-sm leading-5 text-body">{[props.item().body, next()].filter(Boolean).join("")}</Text>
    <View class="self-start"><Button testID={`result:${props.item().id}`} label="查看结果" variant="tertiary" onPress={open} /></View>
  </TaskCard>;
}
