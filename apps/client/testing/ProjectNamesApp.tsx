// A live-style source: its thread summaries name the project by the daemon's id (`prj_demo-project`)
// and carry an absolute working directory, as bosund's live threads do. Headless (no native modules).
//   (no param)     the project is registered, so its name comes from the inventory
//   unregistered=1 nothing is registered: the name is the last segment of the working directory
//   bare=1         nothing is registered and the path is empty: the id without its `prj_` prefix
import { host, mount } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import type { Project, ProjectSource } from "../src/data/projects";
import type { ThreadIndexEntry } from "../src/data/types";
import { createStore } from "../src/store";

const demo: Project = { id: "prj_demo-project", machineId: "mac-mini", name: "demo-project", remote: null, branch: null, runtimes: ["Claude Code"], lastUsedAt: null };

class Source extends FakeDataSource {
  readonly projectSource: ProjectSource = { projects: async () => host.params.unregistered || host.params.bare ? [] : [demo] };
  async threads(): Promise<ThreadIndexEntry[]> {
    return (await super.threads()).map(thread => ({
      ...thread,
      location: { ...thread.location, machineId: "mac-mini", project: "prj_demo-project", path: host.params.bare ? "" : "/Users/x/demo-project", branch: "" },
    }));
  }
}

mount(() => {
  const store = createStore(new Source());
  void store.load();
  return <AppShell store={store} projectSource={new FakeProjectSource()} />;
});
