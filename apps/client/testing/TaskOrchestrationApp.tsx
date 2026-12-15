// Test app for TaskOrchestration.test.tsx: exercises TaskBoard, OrchestrationMap, TaskOrchestrator,
// MachinePage desktop incoming tasks inbox, and MachineIntake trusted same-account auto-accept toggle.
// Params:
//   view=tasks|settings  initial surface (default: tasks via AppShell)
//   map=1                start 任务 in 编排图
//   single=1             only 1 online machine with projects
//   empty_projects=1     no registered projects on any machine
//   readonly=1           read-only session
//   no_inbox=1           omit incoming task offers
//   machine=ID           initial machine in settings view (default: mac-mini)
import { cleanup, host, mount, signal, Text, View } from "nsh";
import type { MachineTaskPolicy, MachineTaskPolicyPatch, RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { CommandActions, NewThread } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import type { IncomingTaskEntry, IncomingTaskSource } from "../src/data/incoming-tasks";
import type { Project, ProjectSource } from "../src/data/projects";
import { summarize, timelineItem } from "../src/data/record-view";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { SettingsPage } from "../src/ui/settings/SettingsPage";
import { FakeDataSource } from "./fixtures/fake";
import { incoming, taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;
const unavailable = async () => { throw new Error("Unavailable in TaskOrchestrationApp"); };

const initialPolicy = (): MachineTaskPolicy => ({
  revision: 4,
  cap: "approval_required",
  localCap: null,
  default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" },
  peers: [],
});

const makeMachines = (): Machine[] => {
  const mini: Machine = {
    id: "mac-mini",
    name: "Mac mini",
    os: "macOS",
    online: true,
    lastSeen: "刚刚",
    taskOrchestrationV1: true,
    machineSettings: { daemonVersion: "0.2.0", registeredProjects: 2, labelRevision: 1, taskPolicy: initialPolicy() },
    runtimes: [
      { id: "claude", login: "logged_in", healthy: true, version: "2.1.330", accountCount: 1, limits: [],
        models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6", default: true }] },
      { id: "codex", login: "logged_in", healthy: true, version: "0.174.0", accountCount: 1, limits: [],
        models: [{ id: "gpt-5.4", label: "GPT-5.4", default: true }] },
    ],
  };
  const vm: Machine = {
    id: "dev-vm",
    name: "dev-vm",
    os: "Linux",
    online: true,
    lastSeen: "刚刚",
    taskOrchestrationV1: true,
    machineSettings: { daemonVersion: "0.2.0", registeredProjects: 1, labelRevision: 1, taskPolicy: initialPolicy() },
    runtimes: [
      { id: "codex", login: "logged_in", healthy: true, version: "0.174.0", accountCount: 1, limits: [],
        models: [{ id: "gpt-5.4", label: "GPT-5.4", default: true }] },
      { id: "claude", login: "logged_in", healthy: true, version: "2.1.330", accountCount: 1, limits: [],
        models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6", default: true }] },
    ],
  };
  const mbp: Machine = {
    id: "mbp",
    name: "MacBook Pro",
    os: "macOS",
    online: false,
    lastSeen: "2 小时前",
    machineSettings: { daemonVersion: "0.2.0", registeredProjects: 1, labelRevision: 1, taskPolicy: initialPolicy() },
    runtimes: [
      { id: "claude", login: "logged_in", healthy: true, version: "2.1.330", accountCount: 1, limits: [] },
    ],
  };
  return params.single === "1" ? [mini, mbp] : [mini, vm, mbp];
};

const makeProjects = (): Project[] => {
  if (params.empty_projects === "1") return [];
  const base: Project[] = [
    { id: "prj_web", name: "bosun-web", machineId: "mac-mini", path: "/work/bosun-web", remote: null, branch: "main", lastUsedAt: null, runtimes: ["Claude Code", "Codex"] },
    { id: "prj_docs", name: "bosun-docs", machineId: "mac-mini", path: "/work/bosun-docs", remote: null, branch: "main", lastUsedAt: null, runtimes: ["Claude Code"] },
  ];
  if (params.single === "1") return base;
  return [
    ...base,
    { id: "prj_api", name: "bosun-api", machineId: "dev-vm", path: "/srv/bosun-api", remote: null, branch: "main", lastUsedAt: null, runtimes: ["Codex", "Claude Code"] },
  ];
};

const sampleRecords = (): RecordBody[] => [
  {
    ...taskRecord("running", {
      task: "tsk_sync",
      attempt: "tsk_sync.a1",
      title: "Cross-machine schema audit",
      target: { machine: "dev-vm", project: "bosun-api", runtime: "codex" },
      summary: "Checking migration diff on dev-vm",
    }),
    item: "m_sync",
    ts: 2_000,
  },
  ...(params.dual_row === "1"
    ? [{
        ...taskRecord("pending_policy", {
          task: "tsk_far",
          attempt: "tsk_far.a1",
          title: "Remote verification job",
          target: { machine: "dev-vm", project: "prj_api", runtime: "codex" },
        }),
        item: "m_far",
        ts: 3_000,
      }]
    : []),
];

mount(() => {
  const logs = signal<string[]>([]);
  const log = (line: string) => logs.update((list) => [...list, line]);
  const lastStarted = signal<string>("");
  let store!: ReturnType<typeof createStore>;

  const inbox = (changed: () => void): IncomingTaskSource => {
    let entries: IncomingTaskEntry[] = params.no_inbox === "1"
      ? []
      : [
          incoming({
            target: params.view === "settings" ? "mac-mini" : "dev-vm",
            source: params.view === "settings" ? "dev-vm" : params.dual_row === "1" ? "mac-mini" : "mbp",
            task: "tsk_far",
            attempt: "tsk_far.a1",
            request: "req_far",
            project: params.view === "settings" ? "prj_web" : "prj_api",
            runtime: "codex",
            textPreview: "Remote verification job",
            expiresAt: Date.now() + 2 * 3_600_000,
          }),
        ];
    return {
      snapshot: () => entries,
      async decide({ request, decision, remember }) {
        log(`decide ${decision} ${request.request} ${remember}`);
        entries = entries.map((entry) => entry.request.request === request.request
          ? { request: entry.request, state: "resolved", decision, decidedBy: "this-device", at: Date.now(), availability: "ready", canRemember: false }
          : entry);
        changed();
        return "confirmed";
      },
    };
  };

  class Source extends FakeDataSource {
    override async machines() {
      return makeMachines();
    }
    override async threads() {
      return (await super.threads()).map((thread) => {
        if (thread.id !== "t-pay") return thread;
        const projected = summarize(thread.id, thread.location.machineId, sampleRecords()).subtasks;
        return { ...thread, subtasks: projected };
      });
    }
  }

  const fake = new Source({
    connectDelayMs: 0,
    incomingTasks: inbox,
    timelineFixture: (thread, items) => (
      thread === "t-pay" ? [...items.filter((item) => item.kind !== "subtask"), ...sampleRecords().map((body) => timelineItem(body)!)] : items
    ),
  });

  const applyPolicyPatch = (rule: MachineTaskPolicy, patch: MachineTaskPolicyPatch): MachineTaskPolicy => {
    if ("profiles" in patch) return rule;
    if ("cap" in patch) return { ...rule, cap: patch.cap, default: { ...rule.default, maxMode: patch.cap } };
    if ("default" in patch) return { ...rule, default: { ...rule.default, ...patch.default } };
    const peers = [...rule.peers.filter((peer) => peer.source !== patch.peer.source), patch.peer];
    return { ...rule, peers };
  };

  const commandActions: CommandActions = {
    createThread: unavailable,
    promoteQueued: unavailable,
    retryQueued: unavailable,
    answer: unavailable,
    provideSecret: unavailable,
    declineSecret: unavailable,
    deleteSecret: unavailable,
    async startProjectThread(input: NewThread, text: string, _onQueued, onPrepared) {
      const payload = JSON.stringify({ input, text });
      lastStarted.set(payload);
      log(`start ${input.machineId} ${input.runtime} ${input.projectId}`);
      onPrepared?.({ thread: "t-orch-1", item: "itm-orch-1" });
      return { thread: "t-orch-1", message: "accepted" as const };
    },
    async setMachineTaskPolicy(machineId, patch, ifRevision) {
      log(`policy ${JSON.stringify({ machine: machineId, patch, ifRevision })}`);
      store.machines.set(store.machines().map((machine) => {
        if (machine.id !== machineId || !machine.machineSettings?.taskPolicy) return machine;
        const nextPolicy = applyPolicyPatch(machine.machineSettings.taskPolicy, patch);
        return {
          ...machine,
          machineSettings: {
            ...machine.machineSettings,
            taskPolicy: { ...nextPolicy, revision: machine.machineSettings.taskPolicy.revision + 1 },
          },
        };
      }));
    },
  };

  const projectSource: ProjectSource = {
    async projects() { return makeProjects(); },
  };

  const source = Object.assign(fake, {
    commandActions,
    projectSource,
    ...(params.readonly === "1" ? { readOnly: true } : {}),
  });

  store = createStore(source, undefined, undefined, memoryChatSettings());
  void store.load();
  if (params.map === "1") store.taskView.set("map");
  cleanup(() => store.dispose());

  return (
    <View class="flex-1 bg-background">
      <If when={params.view === "settings"} else={<AppShell store={store} projectSource={projectSource} />}>
        <SettingsPage
          store={store}
          close={() => {}}
          initialPage="machines"
          initialMachine={typeof params.machine === "string" ? params.machine : "mac-mini"}
        />
      </If>
      <Text testID="orch-logs" class="absolute bottom-0 left-0 text-[10px]">{logs().join("\n")}</Text>
      <Text testID="orch-started" class="absolute bottom-0 left-32 text-[10px]">{lastStarted()}</Text>
      <Text testID="orch-view" class="absolute bottom-0 right-16 text-[10px]">{`${store.view()}:${store.selectedId() ?? ""}`}</Text>
      <View role="button" testID="go-offline" onPress={() => fake.setConnection("offline")} class="absolute bottom-0 right-0 bg-surface px-1">
        <Text class="text-[10px]">offline</Text>
      </View>
    </View>
  );
});
