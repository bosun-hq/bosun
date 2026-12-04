// Isolated production paused card/picker at phone width, without shared desktop chrome.
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { PausedSubtaskCard } from "../src/ui/limits/PausedCard";

mount(() => {
  const store = createStore(new FakeDataSource());
  void store.load().then(() => store.select("t-lim-sign"));
  const item = () => store.limits.subtaskItem("lim-st1");
  return <View class="flex-1 bg-background p-3">
    <If when={item()}>{task => <PausedSubtaskCard item={task} store={store} />}</If>
  </View>;
});
