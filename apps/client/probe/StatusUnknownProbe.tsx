import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "../testing/fixtures/fake";
import { createStore } from "../src/store";

/** The relay dropped: a live directory has no presence, so every machine reads `online: false, presenceUnknown: true`. */
class StatusUnknownSource extends FakeDataSource {
  async machines() {
    return (await super.machines()).map((machine) => ({ ...machine, online: false, presenceUnknown: true, lastSeenAt: this.limits.now() - 5 * 3_600_000 }));
  }
}

mount(() => {
  const source = new StatusUnknownSource({ connectDelayMs: 60_000 });
  source.setConnection("reconnecting");
  const store = createStore(source);
  void store.load();
  return <AppShell store={store} projectSource={new FakeProjectSource()} />;
});
