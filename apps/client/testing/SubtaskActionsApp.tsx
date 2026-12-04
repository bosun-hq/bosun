// Test app for SubtaskActions.test.tsx: the production app shell over a fake source whose subtask ports are scripted by `host.params`,
// with one parent-thread subtask card per state in t-pay (and its nested sidebar rows). Synthetic fixtures only.
//   port=0     the source has no stop / cancel / reopen port
//   cap        which machines advertise `taskOrchestrationV1: true`: `all` (default) or `none`
//   cancel     what the cancel port answers: applied (default) | stale | closed | busy | unknown | offline | refused | unsupported | not_sent ...
//   reopen     the same for the reopen port
//   delay=ms   the ports answer after this many milliseconds
//   readonly=1 the source is read-only
//   states     the card ids to show, comma separated (default: all)
// Every port call is printed in `fixture-calls`; `go-offline` drops the connection.
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import type { ProjectSource } from "../src/data/projects";
import { timelineItem } from "../src/data/record-view";
import type { TaskCommandOutcome } from "../src/data/subtask-actions";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;
const open = { chain: "chain_1", failedStarts: 3, state: "open" };

/** One card per state the controls care about, plus the ones that must have none. `attempt` is the current one. */
const CARDS: { id: string; state: string; extra?: Record<string, unknown> }[] = [
  { id: "running", state: "running" },
  { id: "stalled", state: "stalled" },
  { id: "queued", state: "queued", extra: { queue: { reason: "fan_out", position: 2, limit: 4 } } },
  { id: "not_delivered", state: "not_delivered" },
  { id: "blocked", state: "blocked", extra: { blockedBy: ["tsk_running"] } },
  { id: "tripped", state: "failed", extra: { reason: "start_breaker_open", breaker: open } },
  { id: "failed", state: "failed", extra: { reason: "usage_limit" } },
  { id: "cancelling", state: "cancelling" },
  { id: "done", state: "done" },
  { id: "waiting_input", state: "waiting_input" },
  { id: "untitled", state: "running", extra: { title: undefined, contextSent: { text: "\n  Find the root cause\nof the mismatch", refs: [], attachments: [], parentHistory: false } } },
  { id: "nameless", state: "queued", extra: { title: undefined } },
];
const shown = params.states ? new Set(params.states.split(",")) : undefined;
const cards = CARDS.filter(({ id }) => !shown || shown.has(id)).map(({ id, state, extra }) => timelineItem({
  ...taskRecord(state, { task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title: `Card ${id}`, ...extra }), item: `s_${id}`,
  // A queued task is written with the generic status `pending` and no child link (§8.8).
  ...(state === "queued" && { status: "pending" as const }),
})!);

class Source extends FakeDataSource {
  override async machines() {
    return (await super.machines()).map(machine => params.cap === "none" ? machine : { ...machine, taskOrchestrationV1: true as const });
  }
}

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  const fake = new Source({ connectDelayMs: 0, timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...cards] : items });
  const answer = async (name: string): Promise<TaskCommandOutcome> => {
    if (params.delay) await new Promise(resolve => setTimeout(resolve, Number(params.delay)));
    return { kind: name } as TaskCommandOutcome;
  };
  const source = Object.assign(fake, {
    ...(params.readonly ? { readOnly: true } : {}),
    ...(params.port === "0" ? {} : {
      subtaskCommands: {
        async cancel(parent: string, binding: { item: string; task: string; attempt: string }) {
          record(`cancel ${parent} ${binding.task} ${binding.attempt}`);
          return answer(params.cancel ?? "applied");
        },
        async reopen(parent: string, binding: { item: string; task: string; attempt: string; chain: string }) {
          record(`reopen ${parent} ${binding.task} ${binding.attempt} ${binding.chain}`);
          return answer(params.reopen ?? "applied");
        },
      },
    }),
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
