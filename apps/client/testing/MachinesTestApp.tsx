import { cleanup, host, mount, signal, Text, View } from "nsh";
import type { WorkspaceCleanupAfter } from "@bosun/protocol";
import type { CommandActions } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import { FakeDataSource } from "./fixtures/fake";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { SettingsPage, type SettingsSection } from "../src/ui/settings/SettingsPage";

// Synthetic machine inventories for the machine and runtime pages. Params: `page`, `machine`, `ops=none` (this client
// cannot sign the cleanup command), `fail=1` (the machine rejects it).
const unavailable = async () => { throw new Error("Unavailable in the machines fixture"); };
const calls = signal("");
const machines = (): Machine[] => [
  { id: "mac-mini", name: "Mac mini", os: "macOS", online: true, lastSeen: "刚刚", worktreeWorkspace: true, workspaceCleanup: { after: "1h", bytes: 0 }, runtimes: [
    { id: "claude", version: "2.1.323", login: "logged_in", accountCount: 1, limits: [{ window: "five_hour", remaining: .96, limited: false, resetAt: Date.now() + 232 * 60000 }] },
    { id: "dsh", version: null, login: "logged_in", accountCount: 1, privacy: { sessionLogUpload: false, telemetry: false }, limits: [] },
  ] },
  { id: "dev-vm", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚" },
  { id: "macbook", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前", worktreeWorkspace: true, workspaceCleanup: { after: "2h", bytes: 0 }, runtimes: [
    { id: "claude", version: "2.1.300", login: "logged_out", accountCount: 0, limits: [] },
    { id: "codex", version: "0.9.1", login: "logged_in", accountCount: 1, limits: [] },
  ] },
  { id: "relay-down", name: "demo-linux", online: false, presenceUnknown: true, lastSeen: "", runtimes: null },
];

mount(() => {
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
    provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async workspaceCleanupSettings(machineId: string, after: WorkspaceCleanupAfter) {
      calls.set(`${machineId}:${after}`);
      if (host.params.fail) throw new Error("rejected");
      store.machines.set(store.machines().map(machine => machine.id === machineId && machine.workspaceCleanup
        ? { ...machine, workspaceCleanup: { ...machine.workspaceCleanup, after } } : machine));
    },
  };
  const source = host.params.ops === "none" ? new FakeDataSource() : Object.assign(new FakeDataSource(), { commandActions });
  const store = createStore(source, undefined, undefined, memoryChatSettings());
  void store.load().then(() => store.machines.set(machines()));
  cleanup(() => store.dispose());
  return <View class="flex-1 bg-background">
    <SettingsPage store={store} close={() => {}} initialPage={(host.params.page as SettingsSection) ?? "machines"}
      initialMachine={typeof host.params.machine === "string" ? host.params.machine : "mac-mini"} />
    <Text testID="cleanup-call">{calls()}</Text>
  </View>;
});
