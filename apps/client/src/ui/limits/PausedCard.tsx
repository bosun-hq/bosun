// C1–C3: a subtask paused at a usage limit is "已暂停", amber, never a red failure. The child session
// stays on the machine that ran it and continues there; nothing is sent again.
//   C1 paused: 重置后继续 first. C2 scheduled: "18:00 继续", the machine continues it, no client
//   needed. C3 a reset more than 12 hours away: 改派到… first. After the reset: 继续.
import { Text, View } from "nsh";
import { type AttemptPause, resetText, runtimeShort, windowShort } from "../../data/limits";
import type { SubtaskItem } from "../../data/types";
import type { Store } from "../../store";
import { Badge, Button, seriesColor, TaskCard } from "../kit";
import { ReassignTrigger } from "./Picker";
import { targetWho } from "../../data/subtask-target";


export function PausedSubtaskCard(props: { item: () => SubtaskItem; store: Store }) {
  const l = props.store.limits;
  const id = () => props.item().id;
  const thread = () => props.store.selectedId() ?? "";
  const p = (): AttemptPause | null => l.attempt(id());
  const look = () => (p() ? l.attemptLook(p()!) : "long");
  const t = () => targetWho(props.item(), props.store.machineLabel);
  const rt = () => runtimeShort(t().runtime);
  const when = () => resetText(p()?.resetAt ?? null, l.now());
  const weekday = () => when().split(" ")[0] ?? "";
  const body = () => {
    switch (look()) {
      case "scheduled":
        return `到点由 ${t().machine} 接着原会话继续，你不用在线。`;
      case "long":
        return `${t().machine} 上的 ${rt()} 达到${p()?.window === "weekly" ? "每周上限" : `${windowShort(p()?.window ?? "unknown")}上限`}，${when()} 重置。${l.source.canReassign ? "等这么久不划算，建议改派。" : ""}`;
      case "ready":
        return `${rt()} 用量已重置，可以接着原会话继续。`;
      default:
        return `${rt()} 用量已达上限，${when()} 重置。子会话已保存，可以到点接着做。`;
    }
  };
  const badge = () =>
    look() === "scheduled"
      ? { text: `${resetText(p()?.resetAt ?? null, l.now())} 继续`, tone: "info" as const }
      : look() === "ready"
        ? { text: "可以继续", tone: "success" as const }
        : { text: "已暂停", tone: "warning" as const };
  const resume = (on: boolean) => void l.resume(thread(), { attempt: id() }, on);
  const reassign = (variant: "primary" | "tertiary", label: string) => (
    <ReassignTrigger store={props.store} thread={thread()} targets={[{ attempt: id() }]} anchor={`card:${id()}`} label={label} variant={variant} testID={`reassign:${id()}`} />
  );
  return (
    <TaskCard
      testID={`subtask:${id()}`}
      label={`子任务：${badge().text}`}
      ring={look() === "scheduled" || look() === "ready" ? "neutral" : "warning"}
      series={seriesColor(t().runtime)}
      header={<Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{`子任务 · ${t().machine} · ${rt()}`}</Text>}
      badge={<Badge testID={`subtask-state:${id()}`} text={badge().text} tone={badge().tone} />}
      foot={{ label: "打开子会话", meta: props.item().elapsed, testID: `open:${id()}` }}
    >
      <Text testID={`paused-body:${id()}`} class="text-sm leading-[22px] text-body">
        {body()}
      </Text>
      <If when={l.retryNote()?.key === l.targetKey(thread(), { attempt: id() })}>
        <Text class="text-xs text-warning-fg">{l.retryNote()?.text ?? ""}</Text>
      </If>
      <If when={l.failures()[id()]}>{(f) => <Text class="text-xs text-danger">{`没有发出：${f()}`}</Text>}</If>
      <View class="flex-row flex-wrap items-center gap-1.5">
        <If when={look() === "paused"}>
          <Button testID={`resume:${id()}`} label="重置后继续" variant="primary" onPress={() => resume(true)} />
          {reassign("tertiary", "改派")}
          <If when={l.source.canCancelAttempt}>
            <Button testID={`cancel:${id()}`} label="取消" variant="tertiary" onPress={() => void l.cancel(thread(), id())} />
          </If>
        </If>
        <If when={look() === "scheduled"}>
          <Button testID={`unschedule:${id()}`} label="取消自动继续" variant="secondary" onPress={() => resume(false)} />
          {reassign("tertiary", "改派")}
        </If>
        <If when={look() === "long"}>
          {reassign("primary", "改派到…")}
          <If when={p()?.resetAt != null}>
            <Button testID={`resume:${id()}`} label={`${weekday()}继续`} variant="tertiary" onPress={() => resume(true)} />
          </If>
          <If when={l.source.canCancelAttempt}>
            <Button testID={`cancel:${id()}`} label="取消" variant="tertiary" onPress={() => void l.cancel(thread(), id())} />
          </If>
        </If>
        <If when={look() === "ready"}>
          <Button testID={`continue:${id()}`} label="继续" variant="primary" onPress={() => void l.retryNow(thread(), { attempt: id() })} />
          {reassign("tertiary", "改派")}
          <If when={l.source.canCancelAttempt}>
            <Button testID={`cancel:${id()}`} label="取消" variant="tertiary" onPress={() => void l.cancel(thread(), id())} />
          </If>
        </If>
      </View>
    </TaskCard>
  );
}
