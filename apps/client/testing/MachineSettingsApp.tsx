import { cleanup, host, keymap, mount, signal, Text, View } from "nsh";
import type { MachineTaskPolicy, MachineTaskPolicyPatch, TerminalPolicyMode } from "@bosun/protocol";
import type { CommandActions } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import { UNNAMED_MACHINE } from "../src/data/machine-name";
import type { Project, ProjectSource } from "../src/data/projects";
import type { Machine } from "../src/data/types";
import type { MachineRemovalResult } from "../src/enrollment/device-removal";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { SettingsPage } from "../src/ui/settings/SettingsPage";

// Settings → 机器 on scripted machine inventories (#554, protocol §5.13). Every edit is logged exactly as the signed source receives
// it (`call …`); the machine "publishes" its next inventory only when the fixture says so, because a value shown before that would
// be an optimistic one. Params:
//   machine   the page to open (default mac-mini; `legacy` has no machineSettings, `macbook` is offline)
//   unnamed=1 mac-mini has no name in its inventory: the directory calls it 另一台机器 and marks it `unnamed`
//   ops=none  this client cannot sign any machine command
//   conn      connection state of the account (default connected; behind = reconnecting, frozen = needs_recovery)
//   reply     how every edit ends: applied (default) | stale | not_client | fork | missing_checkpoint | wrong_account | expired | invalid |
//             unavailable | busy | unsupported | internal | list_behind | notsent | disconnected | unknown (no signed answer)
//   publish=never   the machine accepts an edit but never publishes its next inventory
//   bump=1    with reply=stale: another client changed the policy (decision accept, revision 5) before the refusal; bump=both also
//             renamed the machine (label revision 3)
//   delay     milliseconds an edit or removal stays in flight
//   remove    how a removal ends: revoked (default) | revoked_pending | pending | fork | list_behind | cutoff | not_client | unknown
//   only=1    mac-mini is the account's only machine
//   alt+d     drops the account connection (reconnecting) while the page is open
//   alt+m     mac-mini disappears from the directory (another client removed it) while a dialog is open
//   alt+p     another client changes the policy (decision accept, revision 5) while a menu is open
//   localcap  the machine's local ceiling (a mode)
//   override  the machine-local terminal override (account | disabled)
//   profiles  mac-mini advertises DSH subtasks under their execution profile: `1` with an empty profile policy, `peer` with the
//             profile already accepted from dev-vm, `stale` with a profile policy one revision behind the settings
const unavailable = async () => { throw new Error("Unavailable in the machine settings fixture"); };
const calls = signal<string[]>([]);
const note = (entry: string) => calls.update(list => [...list, `call ${entry}`]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const policy = (): MachineTaskPolicy => ({
  revision: 4, cap: "approval_required", localCap: (host.params.localcap as MachineTaskPolicy["localCap"]) ?? null,
  default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" },
  peers: [{ source: "dev-vm", decision: "accept" }],
});
const advertised = (labelRevision = 2, taskPolicy: MachineTaskPolicy | undefined = policy()): Machine["machineSettings"] =>
  ({ daemonVersion: "0.1.0", registeredProjects: 3, labelRevision, ...(taskPolicy && { taskPolicy }) });
const machines = (): Machine[] => [
  { id: "mac-mini", name: host.params.unnamed === "1" ? UNNAMED_MACHINE : "Mac mini", ...(host.params.unnamed === "1" && { unnamed: true as const }), os: "macOS", online: true, lastSeen: "刚刚", machineSettings: advertised(),
    ...(host.params.runtimes && {
      machineSettings: { ...advertised()!, runtimePreferences: { revision: 4, disabled: ["claude"] } },
      runtimes: [{ id: "codex" as const, login: "logged_in" as const, version: "1.2.0", limits: [], accountCount: 1 }],
      installedRuntimes: [
        { id: "claude" as const, login: "logged_in" as const, version: "2.3.0", limits: [], accountCount: 1 },
        { id: "codex" as const, login: "logged_in" as const, version: "1.2.0", limits: [], accountCount: 1 },
      ],
    }),
    ...(host.params.profiles && { taskProfileChildren: true as const, taskProfilePolicy: {
      revision: host.params.profiles === "stale" ? 3 : 4, default: [],
      peers: host.params.profiles === "peer" ? [{ source: "dev-vm", profiles: ["dsh_native_default" as const] }] : [],
    } }),
    terminalPolicy: { mode: "account", revision: 7, localOverride: (host.params.override as TerminalPolicyMode | undefined) ?? null } },
  { id: "dev-vm", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚", machineSettings: advertised(0) },
  { id: "macbook", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前", machineSettings: advertised(1),
    terminalPolicy: { mode: "disabled", revision: 1, localOverride: null } },
  { id: "legacy", name: "Old Linux", os: "Linux", online: true, lastSeen: "刚刚" },
];
const projects: Project[] = [
  { id: "prj_pay", name: "pay-gateway", machineId: "mac-mini", remote: null, branch: null, lastUsedAt: null, runtimes: [] },
  { id: "prj_docs", name: "docs", machineId: "mac-mini", remote: null, branch: null, lastUsedAt: null, runtimes: [] },
  { id: "prj_infra", name: "infra", machineId: "mac-mini", remote: null, branch: null, lastUsedAt: null, runtimes: [] },
  { id: "prj_vm", name: "vm-only", machineId: "dev-vm", remote: null, branch: null, lastUsedAt: null, runtimes: [] },
];

/** The signed source throws a `CommandOutcomeError` for a refusal (a code and the signed result) or a bare `ProtocolError`. */
function failure(reply: string): unknown {
  const signed = (reason: string) => Object.assign(new Error(reason), { code: reason, result: { outcome: "rejected", reason } });
  switch (reply) {
    case "stale": return signed("stale_revision");
    case "unsupported": return signed("unsupported_op");
    case "internal": return signed("internal_error");
    case "list_behind": return Object.assign(new Error("list_behind"), { code: "list_behind" });
    case "notsent": return Object.assign(new Error("not_sent"), { code: "not_sent" });
    case "disconnected": return Object.assign(new Error("unavailable"), { code: "unavailable" });
    // The wait ran out with no signed answer: a bare `expired`, which is NOT a refusal.
    case "unknown": return Object.assign(new Error("expired"), { code: "expired" });
    default: return signed(reply);
  }
}

mount(() => {
  const source = new FakeDataSource();
  // The actions below reach the store only when a command runs, after it exists.
  let store!: ReturnType<typeof createStore>;
  const change = (id: string, next: (machine: Machine) => Machine) => store.machines.set(store.machines().map(machine => machine.id === id ? next(machine) : machine));
  const publishPolicy = (id: string, next: (policy: MachineTaskPolicy) => MachineTaskPolicy) => change(id, machine => {
    const current = machine.machineSettings!;
    const taskPolicy = next(current.taskPolicy!);
    const revision = current.taskPolicy!.revision + 1;
    return { ...machine, machineSettings: { ...current, taskPolicy: { ...taskPolicy, revision } },
      ...(machine.taskProfilePolicy && { taskProfilePolicy: { ...machine.taskProfilePolicy, revision } }) };
  });
  const apply = (rule: MachineTaskPolicy, patch: MachineTaskPolicyPatch): MachineTaskPolicy => {
    if ("profiles" in patch) return rule;
    if ("cap" in patch) return { ...rule, cap: patch.cap, default: { ...rule.default, maxMode: patch.cap } };
    if ("default" in patch) return { ...rule, default: { ...rule.default, ...patch.default } };
    const peers = [...rule.peers.filter(peer => peer.source !== patch.peer.source), patch.peer].sort((a, b) => a.source < b.source ? -1 : 1);
    return { ...rule, peers };
  };
  /** One edit: log what the signed source receives, then answer as the params say. The inventory follows only on `applied`. */
  const edit = async (entry: string, publish: () => void) => {
    note(entry);
    if (host.params.delay) await sleep(Number(host.params.delay));
    const reply = String(host.params.reply ?? "applied");
    if (reply !== "applied") {
      // Another client got there first: the machine's next inventory already holds its change.
      if (reply === "stale" && host.params.bump) setTimeout(() => {
        publishPolicy("mac-mini", rule => ({ ...rule, default: { ...rule.default, decision: "accept" } }));
        if (host.params.bump === "both") change("mac-mini", machine => ({ ...machine, name: "Mini (renamed elsewhere)", machineSettings: { ...machine.machineSettings!, labelRevision: 3 } }));
      }, 30);
      throw failure(reply);
    }
    if (host.params.publish !== "never") setTimeout(publish, 30);
  };
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
    provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    ...(host.params.ops === "none" ? {} : {
      async refreshRuntimes(id) { note(JSON.stringify({ op: "runtime_refresh", id })); },
      async setRuntimeEnabled(id, runtime, enabled, revision) {
        note(JSON.stringify({ id, runtime, enabled, revision }));
      },
      renameMachine: (id, name, ifRevision) => edit(JSON.stringify({ op: "machine_rename", machine: id, name, ifRevision }),
        () => change(id, machine => ({ ...machine, name, machineSettings: { ...machine.machineSettings!, labelRevision: ifRevision + 1 } }))),
      setMachineTaskPolicy: (id, patch, ifRevision) => edit(JSON.stringify({ op: "machine_task_policy_set", machine: id, patch, ifRevision }),
        () => {
          publishPolicy(id, rule => apply(rule, patch));
          // The profile policy is published beside the settings with the same revision.
          if ("profiles" in patch) change(id, machine => {
            const current = machine.taskProfilePolicy!;
            const { source, profiles } = patch.profiles;
            const peers = source === "default" ? current.peers
              : [...current.peers.filter(peer => peer.source !== source), ...(profiles.length ? [{ source, profiles }] : [])];
            return { ...machine, taskProfilePolicy: { revision: current.revision + 1, default: source === "default" ? profiles : current.default, peers } };
          });
          else change(id, machine => machine.taskProfilePolicy
            ? { ...machine, taskProfilePolicy: { ...machine.taskProfilePolicy, revision: machine.taskProfilePolicy.revision + 1 } } : machine);
        }),
      setTerminalPolicy: (id, mode, ifRevision) => edit(JSON.stringify({ op: "terminal_policy_set", machine: id, mode, ifRevision }),
        () => change(id, machine => ({ ...machine, terminalPolicy: { ...machine.terminalPolicy!, mode, revision: ifRevision + 1 } }))),
      async removeMachine(id): Promise<MachineRemovalResult> {
        note(JSON.stringify({ op: "machine_remove", machine: id }));
        if (host.params.delay) await sleep(Number(host.params.delay));
        const how = String(host.params.remove ?? "revoked");
        if (how === "revoked" || how === "revoked_pending") {
          store.machines.set(store.machines().filter(machine => machine.id !== id));
          return { kind: "revoked", revokedSeq: 9, rotation: how === "revoked" ? "complete" : "pending" };
        }
        if (how === "pending") return { kind: "pending" };
        if (how === "unknown") throw new Error("socket reset");
        throw Object.assign(new Error(how), { code: how === "cutoff" ? "cutoff_unrepresentable" : how });
      },
    }),
  };
  const listeners = new Set<() => void>();
  const projectSource: ProjectSource = {
    async projects() { return projects.map(project => ({ ...project })); },
    subscribeProjects(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  Object.assign(source, { commandActions, projectSource, ...(host.params.runtimes && {machines: async () => machines()}) });
  store = createStore(source, undefined, undefined, memoryChatSettings());
  void store.load().then(() => {
    store.machines.set(host.params.only ? machines().slice(0, 1) : machines());
    const conn = String(host.params.conn ?? "connected");
    source.setConnection(conn === "behind" ? "reconnecting" : conn === "frozen" ? "needs_recovery" : "connected");
  });
  keymap.bind({ "alt+d": () => source.setConnection("reconnecting"),
    "alt+p": () => publishPolicy("mac-mini", rule => ({ ...rule, default: { ...rule.default, decision: "accept" } })), "alt+m": () => store.machines.set(store.machines().filter(machine => machine.id !== "mac-mini")) }, { when: "always" });
  cleanup(() => store.dispose());
  return <View class="flex-1 bg-background">
    <SettingsPage store={store} close={() => {}} initialPage="machines"
      initialMachine={typeof host.params.machine === "string" ? host.params.machine : "mac-mini"} />
    <Each of={calls()}>{entry => <Text testID="call">{entry()}</Text>}</Each>
  </View>;
});
