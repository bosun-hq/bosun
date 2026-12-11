// Test app for PausedCancel.test.tsx: the production shell over the fake source with the signed card commands, so 取消 on a
// paused card and 停止全部 on a limit group go through the card's own gate and port. Synthetic fixtures only.
//   cancel     what the cancel port answers for every card: applied (default) | stale | closed | busy | unknown | offline ...
//   refuse     card ids whose cancel the writer refuses with `closed`, comma separated
//   bare       card ids written without a task and attempt (no exact current attempt, so nothing can be sent for them)
//   cap=none   the parent's writer does not advertise `taskOrchestrationV1`
// Every port call is printed in `fixture-calls`; `go-offline` drops the connection.
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import type { ProjectSource } from "../src/data/projects";
import type { TaskCommandOutcome } from "../src/data/subtask-actions";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";

const params = host.params as Record<string, string | undefined>;
const bare = new Set((params.bare ?? "").split(",").filter(Boolean));
const refuse = new Set((params.refuse ?? "").split(",").filter(Boolean));

class Source extends FakeDataSource {
  override async machines() {
    return (await super.machines()).map(machine => params.cap === "none" ? machine : { ...machine, taskOrchestrationV1: true as const });
  }
}

mount(() => {
  const calls = signal<string[]>([]);
  const fake = new Source({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread !== "t-lim-multi" ? items : items.map(item =>
      item.kind === "subtask" && !bare.has(item.id) ? { ...item, task: `tsk_${item.id}`, attempt: `tsk_${item.id}.a1` } : item),
  });
  const source = Object.assign(fake, {
    subtaskCommands: {
      async cancel(parent: string, binding: { item: string; task: string; attempt: string }): Promise<TaskCommandOutcome> {
        calls.set([...calls(), `cancel ${parent} ${binding.task} ${binding.attempt}`]);
        return { kind: refuse.has(binding.item) ? "closed" : params.cancel ?? "applied" } as TaskCommandOutcome;
      },
      async reopen(): Promise<TaskCommandOutcome> { return { kind: "stale" }; },
    },
  });
  const store = createStore(source);
  void store.load();
  const projectSource: ProjectSource = { projects: async () => [] };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={projectSource} />
      <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
      <View role="button" testID="go-offline" onPress={() => fake.setConnection("offline")} class="absolute bottom-0 right-0 bg-surface px-1">
        <Text class="text-[10px]">offline</Text>
      </View>
    </View>
  );
});
