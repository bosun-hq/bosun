// Test app for LongTable.test.tsx: one reply with a table of 20 rows and one of 12, on the thread's real row. Fixtures only.
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

const table = (rows: number) => [
  "| 名称 | 次数 |",
  "| --- | ---: |",
  ...Array.from({ length: rows }, (_, i) => `| item_${i + 1} | ${i + 1} |`),
].join("\n");

export const LONG_TABLE = table(20);
export const SHORT_TABLE = table(12);

const rows = [{ kind: "assistant" as const, id: "ltbl-a1", md: `长表：\n\n${LONG_TABLE}\n\n短表：\n\n${SHORT_TABLE}\n\n完。`, streaming: false }];
const source = new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 p-4">
      <Each of={store.displayItems().filter((row) => rows.some((r) => r.id === row.id))} key={(row) => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
