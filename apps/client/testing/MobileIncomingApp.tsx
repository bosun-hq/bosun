// Headless iPhone fixture for MobileIncomingTasks.test.tsx (Issue #967).
// Drives MobileShell over FakeDataSource with verified incoming task-admission offers, parent pending_policy subtasks,
// offline/target-offline/expired/resolved-other-device/stale/not_sent/unknown/remember_skipped scenarios, and touch/frame probes.
import { host, mount, signal, Text, View } from "nsh";
import { currentIncomingTask, type IncomingTaskEntry, type IncomingTaskSubmission, type TaskDecisionResult } from "../src/data/incoming-tasks";
import { timelineItem } from "../src/data/record-view";
import type { ConnectionState, Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { rectsOf } from "../src/ui/measure";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import type { SettingsAccount } from "../src/ui/settings/AccountPage";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { incoming, taskRecord } from "./task-card-fixtures";
import { TouchProbe } from "./touchProbe";

const param = (name: string) => (typeof host.params[name] === "string" ? host.params[name] as string : "");

function FrameProbe() {
  const out = signal("");
  return (
    <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
      <View testID="probe-frames" style={{ width: 1, height: 1 }} onPress={() => void rectsOf("touch:").then((rects) => {
        const frames: Record<string, number[]> = {};
        for (const [k, r] of Object.entries(rects)) frames[k] = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
        out.set(`frames:${JSON.stringify(frames)}`);
      })} />
      <If when={out()}><Text class="absolute opacity-0">{out()}</Text></If>
    </View>
  );
}

mount(() => {
  const mode = param("mode") || "default";
  const longNames = param("long") === "1";
  const now0 = Date.now();
  const decisions = signal<string[]>([]);
  let conn: ConnectionState = mode === "offline" ? "offline" : "connected";
  let parentPending = true;
  let notifyIncoming: (() => void) | undefined;

  const initialOffers = (): IncomingTaskEntry[] => {
    if (mode === "empty") return [];
    if (mode === "states") {
      return [
        incoming({
          target: "dev-vm", source: "mac-mini", task: "tsk_wait", attempt: "tsk_wait.a1",
          request: "req_wait", spawnDigest: "A".repeat(43), mode: "auto",
          expiresAt: now0 + 2 * 3_600_000, textPreview: "Check callback tests under auto cap",
        }),
        {
          ...incoming({
            target: "mbp", source: "mac-mini", task: "tsk_off", attempt: "tsk_off.a1",
            request: "req_off", spawnDigest: "B".repeat(43), expiresAt: now0 + 3_600_000,
            textPreview: "Sync build cache on offline laptop",
          }),
          availability: "offline",
        },
        {
          ...incoming({
            target: "dev-vm", source: "mac-mini", task: "tsk_exp", attempt: "tsk_exp.a1",
            request: "req_exp", spawnDigest: "C".repeat(43), expiresAt: now0 - 60_000,
            textPreview: "Expired verification job",
          }),
          state: "expired", availability: "forbidden", canRemember: false,
        },
        {
          ...incoming({
            target: "dev-vm", source: "mac-mini", task: "tsk_other", attempt: "tsk_other.a1",
            request: "req_other", spawnDigest: "D".repeat(43), expiresAt: now0 + 3_600_000,
            textPreview: "Already approved on desktop",
          }),
          state: "resolved", decision: "accept", decidedBy: "dev_mac", at: now0 - 120_000,
          availability: "forbidden", canRemember: false,
        },
      ];
    }
    return [
      incoming({
        target: "dev-vm", source: "mac-mini", task: "tsk_incoming", attempt: "tsk_incoming.a1",
        request: "req_1", spawnDigest: "A".repeat(43), mode: "auto",
        project: longNames ? "bosun-v11-folder-picker.extra-long-project-name" : "pay-core",
        expiresAt: now0 + (mode === "expire" ? 5_000 : 2 * 3_600_000),
        textPreview: "Check the callback test",
      }),
      incoming({
        target: "mbp", source: "mac-mini", task: "tsk_second", attempt: "tsk_second.a1",
        request: "req_2", spawnDigest: "B".repeat(43),
        project: "pay-core", runtime: "claude", mode: "approval_required",
        expiresAt: now0 + 45 * 60_000, textPreview: "Inspect staging logs",
      }),
    ];
  };

  let requests: readonly IncomingTaskEntry[] = initialOffers();
  let notSentOnce = mode === "not_sent";

  const source = new FakeDataSource({
    timelineFixture: (thread, items) => {
      const pending = timelineItem({
        ...taskRecord(parentPending ? "pending_policy" : "cancelled", { task: "tsk_incoming", attempt: "tsk_incoming.a1" }),
        item: "itm_pending",
      })!;
      if (thread === "t-pay" || thread === "t-imp-retry") return [...items, pending];
      return items;
    },
    incomingTasks: (changed) => {
      notifyIncoming = changed;
      return {
        snapshot: () => [...requests],
        focusReady: () => parentPending,
        async decide(input: IncomingTaskSubmission): Promise<TaskDecisionResult> {
          const current = currentIncomingTask(requests, input.request);
          if (!current || conn !== "connected" || (input.remember && !current.canRemember)) return "not_sent";
          if (input.stillViewing && !input.stillViewing()) return "not_sent";
          decisions.update((list) => [...list, `decided:${input.request.target}:${input.request.attempt}:${input.decision}:${input.remember}`]);
          if (mode === "stale") return "stale";
          if (mode === "unknown") return "unknown";
          if (notSentOnce) { notSentOnce = false; return "not_sent"; }
          const result: TaskDecisionResult = mode === "remember_skipped" && input.remember ? "remember_skipped" : "confirmed";
          requests = requests.map((entry) => entry !== current ? entry : {
            ...entry, state: "resolved", decision: input.decision, decidedBy: "dev_phone", at: Date.now(),
            availability: "forbidden", canRemember: false,
          });
          changed();
          return result;
        },
      };
    },
  });

  const baseMachines = source.machines.bind(source);
  const patched = Object.assign(source, {
    connection: () => conn,
    readOnly: mode === "readonly",
    async machines(): Promise<Machine[]> {
      return (await baseMachines()).map((m) => {
        if (m.id === "dev-vm") {
          return {
            ...m,
            name: longNames ? "Remote Dev VM (Staging QA) 超长目标机器名称测试" : "Remote Dev VM",
            machineSettings: {
              labelRevision: 1,
              daemonVersion: "0.14.0",
              registeredProjects: 1,
              taskPolicy: {
                revision: 2,
                default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" },
                cap: null,
                localCap: null,
                peers: [],
              },
            },
          };
        }
        if (m.id === "mac-mini" && longNames) return { ...m, name: "Mac mini (Studio Production) 超长来源机器名称" };
        if (m.id === "mbp" && mode !== "states") return { ...m, online: true };
        return m;
      });
    },
  });

  const store = createStore(patched);
  void store.load();
  if (mode === "offline") store.connection.set("offline");

  const settingsAccount: SettingsAccount = {
    name: "demo",
    devices: [
      { id: "dev_phone", name: "iPhone", kind: "client", platform: "iOS", current: true },
      { id: "dev_mac", name: "Mac mini", kind: "client", platform: "macOS" },
    ],
  };

  return (
    <>
      <MobileShell store={store} settingsAccount={settingsAccount} projectSource={new FakeProjectSource()} />
      <TouchProbe />
      <FrameProbe />
      <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
        <View testID="fixture-stale-focus" style={{ width: 1, height: 1 }} onPress={() => {
          parentPending = false;
          notifyIncoming?.();
        }} />
        <Each of={decisions()} key={(line) => line}>{(line) => <Text class="absolute opacity-0">{line()}</Text>}</Each>
      </View>
    </>
  );
});
