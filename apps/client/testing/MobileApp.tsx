// The iPhone shell on the fake source: no native modules, so it runs headless at 390x844 (`platform: "ios"`).
// `empty=1` starts with no threads at all.
import { host, mount } from "nsh";
import type { ThreadIndexEntry } from "../src/data/types";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { TouchProbe } from "./touchProbe";

class Source extends FakeDataSource {
  async threads(): Promise<ThreadIndexEntry[]> {
    return host.params.empty ? [] : super.threads();
  }
}

mount(() => {
  const store = createStore(new Source());
  void store.load();
  return <><MobileShell store={store} projectSource={new FakeProjectSource()} /><TouchProbe /></>;
});
