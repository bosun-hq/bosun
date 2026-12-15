// Test app for LongTable.test.tsx: one reply with a table of 20 rows and one of 12, on the thread's real row. Fixtures only.
import { host, mount, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { rectsOf } from "../src/ui/measure";

const table = (rows: number) => [
  "| 名称 | 次数 |",
  "| --- | ---: |",
  ...Array.from({ length: rows }, (_, i) => `| item_${i + 1} | ${i + 1} |`),
].join("\n");

export const LONG_TABLE = table(20);
export const SHORT_TABLE = table(12);
export const LINKED_TABLE = [
  "| Ticket | 说明 | 状态 |",
  "| --- | --- | --- |",
  "| [TK-101](https://example.com/tk/101) | 表格说明文本 | 正常 |",
].join("\n");

const defaultRows = [{ kind: "assistant" as const, id: "ltbl-a1", md: `长表：\n\n${LONG_TABLE}\n\n短表：\n\n${SHORT_TABLE}\n\n完。`, streaming: false }];
const streamRows = [
  { kind: "assistant" as const, id: "ltbl-ckpt", md: LINKED_TABLE, streaming: true },
  { kind: "assistant" as const, id: "ltbl-settled", md: LINKED_TABLE, streaming: false },
];

mount(() => {
  const rows = host.params.mode === "stream" ? streamRows : defaultRows;
  const source = new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...rows] : items,
  });
  const store = createStore(source);
  const measuredKeys = signal("");
  void store.load();
  const snap = async () => {
    const rects = await rectsOf("desk:table-scroll:");
    measuredKeys.set("keys:" + Object.keys(rects).sort().join(","));
  };
  return (
    <View class="flex-1 p-4">
      <If when={host.params.mode === "stream"}>
        <View class="flex-row gap-2 pb-2">
          <View testID="snap-scroll-keys" role="button" onPress={() => void snap()}><Text>SNAP</Text></View>
          <Text testID="scroll-keys-out">{measuredKeys()}</Text>
        </View>
      </If>
      <Each of={store.displayItems().filter((row) => rows.some((r) => r.id === row.id))} key={(row) => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
