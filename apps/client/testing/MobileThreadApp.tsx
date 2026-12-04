// The iPhone shell for the thread page's tests: the fake source with machines that advertise permission modes, a slow enough fake agent
// to watch a reply arrive, and a probe for the 44pt check. `cap=<mode>` lowers the machines' cap, `tokens=<n>` sets the stream speed,
// `reasoning=<text>` streams a thought first, `offline=1` takes the Mac mini offline, `warnings=1` ends every thread with a run of
// a Codex writer's configuration warnings (testing/warnings.ts); pressing `probe-rects` writes where the timeline and the warning rows are.
import { host, mount, signal, Text, View } from "nsh";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { PermissionMode } from "../src/data/permissions";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { rectsOf } from "../src/ui/measure";
import { withWarnings } from "./warnings";
import { TouchProbe } from "./touchProbe";

/** Pressing `probe-rects` writes "rect:<name>=<x>,<y>,<w>,<h>" for the timeline and each warning row (the phone's touch targets). */
function RectProbe() {
  const report = signal<string[]>([]);
  const read = async () => {
    const out: string[] = [];
    for (const [prefix, as] of [["thread:", "thread:"], ["touch:warnings:", "warning:"]] as const) {
      for (const [name, f] of Object.entries(await rectsOf(prefix))) out.push(`rect:${as}${name}=${[f.x, f.y, f.width, f.height].map((n) => Math.round(n)).join(",")}`);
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
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const cap = host.params.cap as PermissionMode | undefined;
  if (cap) for (const machine of ["mac-mini", "dev-vm", "mbp"]) {
    const caps = permissions.caps(machine, "claude")!;
    permissions.setCaps(machine, { ...caps, cap });
  }
  const tokens = Number(host.params.tokens ?? 40);
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: tokens, permissions, ...(host.params.warnings ? { timelineFixture: withWarnings } : {}), ...(typeof host.params.reasoning === "string" ? { reasoning: host.params.reasoning } : {}) });
  const store = createStore(source);
  void store.load();
  // `queue=1`: a message sent during a run waits in the queue (the account's 默认行为), instead of steering the run.
  if (host.params.queue) void store.preferences.actions?.setAccount({ duringRun: "queue" });
  return <><MobileShell store={store} projectSource={new FakeProjectSource()} /><TouchProbe /><RectProbe /></>;
});
