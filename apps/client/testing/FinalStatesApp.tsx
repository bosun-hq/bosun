// Test app for FinalStatesShots.test.tsx (#578): one reply on the thread's real row with the states of the final Markdown item
// that the real fixtures do not contain: a task list, an image, a 45-line code block, a 20-row table. Fixtures only.
import { host, mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

const code = Array.from({ length: 45 }, (_, i) => `const step${i + 1} = run(${i + 1}); // ${i + 1} of 45`).join("\n");
const table = [
  "| 名称 | 次数 |",
  "| --- | ---: |",
  ...Array.from({ length: 20 }, (_, i) => `| \`item_${i + 1}\` | ${(i + 1) * 3} |`),
].join("\n");
// Host param `part`: "a" the task list, the image and the long block; "b" the long table (the window cannot be taller than the display).
export const MD = (host.params.part === "b" ? ["统计：", table] : [
  "待办：",
  "- [x] 写迁移\n- [ ] 跑测试\n- [x] ~~已划掉~~ 与 `code`",
  "示意图：",
  "![架构图](https://img.example.com/arch.png)",
  "完整脚本：",
  `\`\`\`ts\n${code}\n\`\`\``,
]).join("\n\n");

const rows = [{ kind: "assistant" as const, id: "final-a1", md: MD, streaming: false }];
const source = new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 bg-background p-4">
      <Each of={store.displayItems().filter((row) => rows.some((r) => r.id === row.id))} key={(row) => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
