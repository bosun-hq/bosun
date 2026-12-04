// The main window shell (Desktop-Window-Chrome) on the fake source: no native modules, so it also
// runs headless. `empty=1` registers demo-project with no threads at all (a fresh account). `warnings=1` ends every thread with a run of
// a Codex writer's configuration warnings (testing/warnings.ts); pressing `probe-rects` writes where the timeline's warning rows are.
import { host, mount, signal, Text, View } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import type { Project, ProjectSource } from "../src/data/projects";
import type { ThreadIndexEntry } from "../src/data/types";
import { createStore } from "../src/store";
import { rectsOf } from "../src/ui/measure";
import { withWarnings } from "./warnings";

const demo: Project = { id: "prj_demo-project", machineId: "mac-mini", name: "demo-project", remote: null, branch: null, runtimes: ["Claude Code"], lastUsedAt: null };

class Source extends FakeDataSource {
  constructor() {
    super(host.params.warnings ? { timelineFixture: withWarnings } : {});
  }
  readonly projectSource: ProjectSource = { projects: async () => [demo] };
  async threads(): Promise<ThreadIndexEntry[]> {
    return host.params.empty ? [] : super.threads();
  }
}

/** Pressing `probe-rects` writes "rect:<name>=<x>,<y>,<w>,<h>" for the timeline's rows and each warning row. */
function RectProbe() {
  const report = signal<string[]>([]);
  const read = async () => {
    const out: string[] = [];
    for (const prefix of ["timeline-column", "warning-row:"]) {
      for (const [name, f] of Object.entries(await rectsOf(prefix))) out.push(`rect:${prefix}${name}=${[f.x, f.y, f.width, f.height].map((n) => Math.round(n)).join(",")}`);
    }
    report.set(out);
  };
  return (
    <View class="absolute top-0" style={{ width: 1, height: 1, left: 6 }}>
      <View testID="probe-rects" onPress={() => void read()} style={{ width: 1, height: 1 }} />
      <Each of={report()} key={(line) => line}>{(line) => <Text class="pointer-events-none absolute opacity-0">{line()}</Text>}</Each>
    </View>
  );
}

mount(() => {
  const store = createStore(new Source());
  void store.load();
  return <><AppShell store={store} projectSource={new FakeProjectSource()} /><RectProbe /></>;
});
