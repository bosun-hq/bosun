// Test app for TaskCards.test.tsx: one subtask card per state of Desktop-Subtask-States on the fake
// source (plus the fake thread's own waiting-for-approval card), drawn by the thread's own row.
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { subtaskBoardStates, taskRecord } from "./task-card-fixtures";

const cards = subtaskBoardStates.map(({ id, wire }) => timelineItem({
  ...taskRecord(wire, {
    task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title: `Card ${id}`,
    ...(id === "done" && {
      childThread: "pay-st1",
      summary: "Worktree: `/private/tmp/bosun-staging-acceptance/isolated/worktrees/thr_completed_worktree`",
    }),
  }),
  item: `s_${id}`,
})!);
const shown = new Set(["pay-st1", ...cards.map(card => card.id)]);
const source = Object.assign(new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...cards] : items,
}), {
  async subtaskContext(parent: string, item: string) {
    if (parent === "t-pay" && item === "s_done") return { text: "Read the dedicated worktree", attachments: [], refs: [] };
  },
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 p-4">
      <Each of={store.displayItems().filter(row => shown.has(row.id))} key={row => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
