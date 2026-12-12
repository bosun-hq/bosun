// The production usage view over test-only machine summaries for board captures.
import { host, mount, View } from "nsh";
import { memoryChatSettings } from "../src/data/chatSettings";
import { usageChartStyles } from "../src/data/usageChartStyle";
import { Seg } from "../src/ui/usage/UsageBar";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import { usageBoardMachines } from "./fixtures/usageBoardFixtures";
import { createStore } from "../src/store";

class BoardSource extends FakeDataSource {
  override async machines() {
    return usageBoardMachines(await super.machines(), this.limits.now());
  }
}

mount(() => {
  const source = new BoardSource();
  source.setConnection("connected");
  const store = createStore(source, undefined, undefined, memoryChatSettings());
  store.view.set("usage");
  store.sidebarOpen.set(false);
  void store.load();
  const projectSource = new FakeProjectSource();
  if (!host.params.styles) return <AppShell store={store} projectSource={projectSource} />;
  return (
    <View class="flex-1">
      <View class="flex-row">
        <Each of={usageChartStyles}>{style =>
          <Seg testID={`fixture-style:${style().id}`} label={style().label}
            on={store.preferences.state().value.device.usageChartStyle === style().id}
            onPress={() => void store.preferences.actions?.setDevice({ usageChartStyle: style().id })} />
        }</Each>
      </View>
      <AppShell store={store} projectSource={projectSource} />
    </View>
  );
});
