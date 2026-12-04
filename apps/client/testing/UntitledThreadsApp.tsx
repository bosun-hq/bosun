// A live-style source whose threads arrive without a usable title, as the daemon's delegated and imported threads do:
// the thread's own id as its title, an empty title, and whitespace. Headless (no native modules).
//   t-dsh is titled by an id, t-sync by "", t-pay by whitespace, the 5,000-message t-long by ""; the rest keep their titles
import { mount } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import type { ThreadIndexEntry } from "../src/data/types";
import { createStore } from "../src/store";

const ID_TITLE = "thr_f5vgbl4bqryfkkx53vu3vmj343";
const untitled: Record<string, string> = { "t-dsh": ID_TITLE, "t-sync": "", "t-pay": "  ", "t-long": "" };

class Source extends FakeDataSource {
  async threads(): Promise<ThreadIndexEntry[]> {
    return (await super.threads()).map(thread => thread.id in untitled ? { ...thread, title: untitled[thread.id]! } : thread);
  }
}

mount(() => {
  const store = createStore(new Source());
  void store.load();
  return <AppShell store={store} projectSource={new FakeProjectSource()} />;
});
