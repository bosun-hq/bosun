// The production usage view over test-only machine summaries for board captures.
import { mount } from "nsh";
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
  const store = createStore(source);
  store.view.set("usage");
  store.sidebarOpen.set(false);
  void store.load();
  return <AppShell store={store} projectSource={new FakeProjectSource()} />;
});
