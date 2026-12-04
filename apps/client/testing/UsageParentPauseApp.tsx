import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import type { SubtaskItem } from "../src/data/types";
import { createStore } from "../src/store";
import { parentPausedCompletion, ParentPausedSubtaskCard } from "../src/ui/limits/ParentPausedCard";

mount(() => {
  const store = createStore(new FakeDataSource());
  const item: SubtaskItem = { kind: "subtask", id: "completed-child", target: "MacBook Pro · Codex", machineId: "mbp", title: "完成边界用例", body: "测试 12 passed。", state: "done", elapsed: "4:03" };
  void store.load().then(async () => {
    await store.select("t-lim-sign");
    await store.limits.resume("t-lim-sign", { run: "run-sign-3" }, true);
  });
  return <View class="flex-1 bg-background p-4">
    <If when={parentPausedCompletion(item, store)}><ParentPausedSubtaskCard item={() => item} store={store} /></If>
  </View>;
});
