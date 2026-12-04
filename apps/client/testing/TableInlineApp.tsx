// Test app for TableInline.test.tsx: one reply whose Markdown table cells use inline Markdown (code with
// underscores, emphasis, strikethrough, an escaped pipe, a link), on the thread's real row. Fixtures only.
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

export const TABLE = [
  "| 做法 | 说明 | 次数 |",
  "| --- | --- | ---: |",
  "| 选第 k 小 | `xs.select_nth_unstable(mid)` 平均 **O(n)** | 3 |",
  "| 旧写法 | ~~排序后取~~ *先分区* 再取 | 12 |",
  "| 转义竖线 | a \\| b 与 `x\\|y` | 7 |",
  "| 链接和反引号 | [文档](https://example.com/docs) 与 ``a `b` c`` | 1 |",
  "| 词内下划线 | snake_case_name 与 2*3*4 | 2 |",
].join("\n");

const rows = [{ kind: "assistant" as const, id: "tbl-a1", md: `结果如下：\n\n${TABLE}\n\n以上。`, streaming: false }];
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
