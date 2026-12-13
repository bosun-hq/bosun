// The 子任务 tab: the subtasks of every thread in flight or waiting, newest first, one row each in the thread list's
// row layout (Mobile-Home). A row opens the parent thread, where the subtask's card and its approval live.
import { computed, Scroll, Text, token, View } from "nsh";
import { LIVE_SUBTASK } from "../../store";
import { Icon } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { subtaskLook } from "../SubtaskCard";
import type { MobileEnv } from "./env";
import { ageLabel, machineIcon } from "./format";
import { IncomingEntryRow } from "./IncomingTasksScreen";
import { touch } from "./touch";
import { LargeHeader, ProjectMark, StatePill, TOUCH } from "./kit";

export function SubtaskList(props: { env: MobileEnv }) {
  const { env } = props;
  const { store, nav, now } = env;
  const rows = computed(() => store.threads()
    .filter((t) => !t.archived)
    .flatMap((t) => t.subtasks
      .filter((s) => LIVE_SUBTASK.has(s.state) || s.state === "failed" || s.state === "paused")
      .map((subtask) => ({ thread: t, subtask })))
    .sort((a, b) => (b.subtask.updatedAt ?? b.thread.updatedAt) - (a.subtask.updatedAt ?? a.thread.updatedAt)));
  return (
    <View testID="subtask-list" class="min-h-0 flex-1">
      <LargeHeader title="子任务" />
      <Scroll class="min-h-0 flex-1" contentClass="px-5 pb-6">
        <IncomingEntryRow env={env} testID="subtasks-incoming-entry" alwaysShow />
        <Each of={rows()} key={(row) => `${row.thread.id}/${row.subtask.id}`}>
          {(row) => {
            const { thread: t0, subtask: s0 } = row();
            const sid = s0.id, tid = t0.id;
            const look = () => subtaskLook[row().subtask.state];
            const machine = () => store.machines().find((m) => m.id === row().subtask.machine || m.name === row().subtask.machine);
            return (
              <View ref={touch(`subtask:${sid}`)} role="button" testID={`subtask:${sid}`} accessibilityLabel={row().subtask.title}
                onPress={() => { void store.select(tid); nav.push({ kind: "thread", id: tid }); }}
                class="flex-row gap-3 border-b border-hairline py-3 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
                <View class="shrink-0"><ProjectMark name={row().thread.location.project || "无项目"} /></View>
                <View class="min-w-0 flex-1 gap-1">
                  <View class="flex-row items-center gap-2">
                    <Text class="min-w-0 flex-1 truncate text-[17px] font-semibold leading-[22px] text-title">{row().subtask.title}</Text>
                    <View class="shrink-0"><StatePill text={look().label} tone={look().tone} /></View>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                      <View class="shrink-0"><Icon name={machineIcon(machine())} size={14} color={token("description")} /></View>
                      <Text class="min-w-0 shrink truncate text-[15px] leading-5 text-description">{store.machineLabel(row().subtask.machine)}</Text>
                      <Text class="shrink-0 text-[15px] text-helper">{ageLabel(row().subtask.updatedAt ?? row().thread.updatedAt, now())}</Text>
                    </View>
                    <View class="shrink-0"><RuntimeLogo runtime={row().subtask.runtime} size={16} label={row().subtask.runtime} /></View>
                  </View>
                </View>
              </View>
            );
          }}
        </Each>
        <If when={rows().length === 0}>
          <Text testID="subtask-list-empty" class="py-10 text-center text-[15px] text-description">没有进行中的子任务</Text>
        </If>
      </Scroll>
    </View>
  );
}
