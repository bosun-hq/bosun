// Harness for DispatchMenu.test.tsx: the production Composer on the real store over a fake source whose machine directory
// carries what the 派给另一台机器 menu reads (taskOrchestrationV1, runtimes with their login, a published task policy), with the
// thread's subtask cards above it. It does not mount `Desktop`, so it needs none of the app's Rust modules. All names, ids and
// paths are synthetic. Parameters:
//   - `orch=0`: the thread's writer (mac-mini) does not advertise taskOrchestrationV1
//   - `scratch=1`: the opened thread `t-pay` is a scratch thread
//   - `readonly=1`: the source is read-only
//   - `offline=dev-vm`: dev-vm, where the thread's subtasks run, is offline
//   - `profiles=1|outdated`: DSH on dev-vm is logged in; both machines advertise profile subtasks and dev-vm's DSH row lists the
//     execution profile (`1`), or dev-vm is an earlier writer without them (`outdated`)
import type { ModelEffort, RuntimeModel, RuntimeSummary } from "@bosun/identity";
import type { MachineTaskPolicy } from "@bosun/protocol";
import { host, mount, Scroll, View } from "nsh";
import { createFakePermissions } from "../src/data/fakePermissions";
import { createStore } from "../src/store";
import { Composer } from "../src/ui/Composer";
import { TimelineRow } from "../src/ui/Timeline";
import type { Machine, ThreadSnapshot } from "../src/data/types";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const levels: ModelEffort[] = ["low", "medium", "high"];
const models = (ids: [string, string][]): RuntimeModel[] => ids.map(([id, label]) => ({ id, label, efforts: levels, defaultEffort: "medium" }));
const runtime = (id: RuntimeSummary["id"], login: RuntimeSummary["login"], list: [string, string][]): RuntimeSummary =>
  ({ id, version: "1.0.0", login, accountCount: 1, healthy: true, limits: [], models: models(list) });

const policy = (peers: MachineTaskPolicy["peers"], projects: MachineTaskPolicy["default"]["projects"] = "all"): MachineTaskPolicy => ({
  revision: 3, cap: null, localCap: null,
  default: { decision: "ask", maxMode: "approval_required", projects, runtimes: "all" }, peers,
});
const settings = (taskPolicy: MachineTaskPolicy) => ({ daemonVersion: "0.1.0", registeredProjects: 2, labelRevision: 0, taskPolicy });

class DispatchSource extends FakeDataSource {
  readonly readOnly = host.params.readonly === "1";

  override async machines(): Promise<Machine[]> {
    const list = await super.machines();
    const mapped = list.map((m): Machine => {
      if (m.id === "mac-mini") {
        return { ...m, runtimes: [runtime("claude", "logged_in", [["opus", "Opus"]])],
          ...(host.params.orch !== "0" && { taskOrchestrationV1: true as const }),
          ...(host.params.profiles && { taskProfileChildren: true as const }) };
      }
      if (m.id === "dev-vm") {
        // Asks before it runs a task from mac-mini, and accepts only one of its two projects by default.
        return { ...m, taskOrchestrationV1: true,
          ...(host.params.offline === "dev-vm" && { online: false, lastSeen: "8 分钟前" }), runtimes: [
          runtime("claude", "logged_out", [["opus", "Opus"]]),
          runtime("codex", "logged_in", [["gpt", "GPT"]]),
          host.params.profiles ? { ...runtime("dsh", "logged_in", []), ...(host.params.profiles === "1" && { profiles: ["dsh_native_default" as const] }) }
            : runtime("dsh", "unknown", []),
        ], machineSettings: settings(policy([], ["prj_pay-core"])),
        ...(host.params.profiles === "1" && { taskProfileChildren: true as const, taskProfilePolicy: { revision: 3, default: [], peers: [] } }) };
      }
      return m;
    });
    // A fourth machine whose published policy rejects mac-mini.
    mapped.push({ id: "build-box", name: "build-box", os: "Linux", online: true, lastSeen: "刚刚", taskOrchestrationV1: true,
      runtimes: [runtime("codex", "logged_in", [["gpt", "GPT"]])],
      machineSettings: settings(policy([{ source: "mac-mini", decision: "reject" }])) });
    return mapped;
  }

  override async threads() {
    const list = await super.threads();
    return list.map((entry) => entry.id === "t-pay" && host.params.scratch === "1"
      ? { ...entry, location: { ...entry.location, scratch: true as const, path: "" } } : entry);
  }

  override async thread(id: string): Promise<ThreadSnapshot> {
    const snap = await super.thread(id);
    if (id !== "t-pay" || host.params.scratch !== "1") return snap;
    return { ...snap, summary: { ...snap.summary, location: { ...snap.summary.location, scratch: true as const, path: "" } } };
  }
}

mount(() => {
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const source = new DispatchSource({ connectDelayMs: 0, tokensPerSecond: 6, permissions });
  const store = createStore(source);
  void store.load();
  // The window feeds the registered project inventory (AppShell does this from the picker).
  void new FakeProjectSource().projects().then((list) => {
    store.registeredProjects.set(list);
    store.registeredProjectsLoaded.set(true);
  });
  return (
    <View class="flex-1 bg-background pb-6 pt-4">
      <Scroll class="flex-1" contentClass="mx-auto w-full max-w-[808px] gap-3 px-6 pb-4">
        <Each of={store.displayItems().filter((row) => row.kind === "subtask")} key={(row) => row.id}>
          {(item) => <TimelineRow item={item} store={store} />}
        </Each>
      </Scroll>
      <Composer store={store} />
    </View>
  );
});
