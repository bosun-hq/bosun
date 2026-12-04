// The whole window on the fake source, sidebar open: the new-thread icon, the project palette and
// the model picker without any native module (headless: `nsh test NewThreadPalette.test.tsx`).
import { cleanup, host, mount } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { ProjectModelSource } from "./fixtures/projectModels";
import { createStore } from "../src/store";

mount(() => {
  const store = createStore(new ProjectModelSource({}, host.params.catalog !== "none"));
  cleanup(() => store.dispose());
  void store.load();
  return <AppShell store={store} projectSource={new FakeProjectSource()} />;
});
