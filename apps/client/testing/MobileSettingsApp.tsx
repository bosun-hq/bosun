// The iPhone settings tab and the pages it opens, on synthetic data. Every action the host supplies records itself in `calls`
// (one line each, `testID="calls"`). Params: `account=none` (no verified account), `removal=none` (no signed revocation),
// `enroll=none` (no add-machine flow), `import=none` (a source without T3 import), `ops=none` (this client cannot sign the
// workspace command), `fail=1` (the machine rejects it), `notifier=none`, `prefs=none` (no preferences repository),
// `machines=none` (an account with no machine yet), `permission=granted|default`, `login=1|unsupported|forbidden|reauth` (the account
// carries a scripted 管理登录方式 port: probe found / server without the endpoints / origin refused / verify first; absent: none).
import type { RuntimeSummary } from "@bosun/identity";
import type { WorkspaceCleanupAfter } from "@bosun/protocol";
import { cleanup, host, mount, signal, Text, View } from "nsh";
import type { CommandActions } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import type { Machine } from "../src/data/types";
import { lostText, refusalText, type RemovalOutcome } from "../src/enrollment/removal-outcome";
import { fakeLoginMethods } from "../src/data/fakeLoginMethods";
import { createNotifier } from "../src/notify/notifier";
import type { NotificationSink, Permission } from "../src/notify/sink";
import { createStore } from "../src/store";
import type { SettingsAccount, SettingsDevice } from "../src/ui/settings/AccountPage";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { framesOf } from "../src/ui/measure";

/** `TouchProbe` reads the sizes when its own 1pt view is pressed, but a page pushed over the tabs covers that view; this one reads
 * them on a timer and writes the same "touch:<id>=<w>x<h>" lines. */
function PollingTouchProbe() {
  const lines = signal<string[]>([]);
  const timer = setInterval(() => void framesOf("touch:").then((frames) =>
    lines.set(Object.entries(frames).map(([id, f]) => `touch:${id}=${Math.round(f.width)}x${Math.round(f.height)}`))), 150);
  cleanup(() => clearInterval(timer));
  return <Each of={lines()} key={(line) => line}>{(line) => <Text class="absolute opacity-0">{line()}</Text>}</Each>;
}

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const claude: RuntimeSummary = {
  id: "claude", version: "2.1.323", login: "logged_in", accountCount: 1,
  limits: [{ window: "five_hour", remaining: 0.96, limited: false, resetAt: NOW + 232 * 60_000 }],
};
const dsh: RuntimeSummary = { id: "dsh", profiles: ["dsh_native_default"], version: null, login: "logged_in", accountCount: 1, privacy: { sessionLogUpload: false, telemetry: false }, limits: [] };
const codex: RuntimeSummary = { id: "codex", version: "0.9.1", login: "logged_in", accountCount: 1, limits: [] };

const machines = (): Machine[] => host.params.machines === "none" ? [] : [
  { id: "mac-mini", name: "Mac mini", os: "macOS", online: true, lastSeen: "刚刚", worktreeWorkspace: true, workspaceCleanup: { after: "1h", bytes: 0 }, runtimes: [claude, dsh, { ...codex, login: "logged_out" }, { ...codex, id: "opencode" }],
    machineSettings: { daemonVersion: "test", registeredProjects: 0, labelRevision: 1, runtimePreferences: { revision: 1, disabled: ["opencode"] } } },
  { id: "dev-vm", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚", runtimes: [codex] },
  { id: "mbp", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前", runtimes: null },
];

class Source extends FakeDataSource {
  async machines(): Promise<Machine[]> { return machines(); }
}

const device = (id: string, name: string, extra: Partial<SettingsDevice>): SettingsDevice => ({ id, name, kind: "client", ...extra });

const sink = (permission: Permission): NotificationSink => {
  let current = permission;
  return {
    permission: async () => current,
    requestPermission: async () => { current = "granted"; return current; },
    show: async () => true, close: async () => {}, closeAll: async () => {}, setBadge: async () => {},
    onPress: () => () => {},
  };
};

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.update((lines) => [...lines, line]);
  const names = signal<Record<string, string>>({});
  const removed = signal<ReadonlySet<string>>(new Set());
  let releaseRemoval = () => {};
  const source = new Source();
  if (host.params.import === "none") (source as { t3Imports?: unknown }).t3Imports = undefined;
  if (host.params.ops !== "none") {
    const unavailable = async () => { throw new Error("Unavailable in the settings fixture"); };
    const commandActions: CommandActions = {
      createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
      provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
      async workspaceCleanupSettings(machineId: string, after: WorkspaceCleanupAfter) {
        record(`cleanup ${machineId} ${after}`);
        if (host.params.fail) throw new Error("rejected");
        store.machines.set(store.machines().map((machine) => machine.id === machineId && machine.workspaceCleanup
          ? { ...machine, workspaceCleanup: { ...machine.workspaceCleanup, after } } : machine));
      },
    };
    Object.assign(source, { commandActions });
  }
  const store = createStore(source, undefined, undefined, host.params.prefs === "none" ? undefined : memoryChatSettings());
  void store.load();
  const notifier = host.params.notifier === "none" ? undefined : createNotifier(store, {
    sink: sink((host.params.permission as Permission | undefined) ?? "granted"),
    os: "ios",
  });
  if (notifier) cleanup(() => notifier.dispose());
  cleanup(() => store.dispose());

  const roster: SettingsDevice[] = [
    device("phone", "iPhone", { current: true, platform: "iOS 20.1", online: true, added: "10 月 20 日" }),
    device("mini", "Mac mini", { machine: true, platform: "macOS 16.1", online: true, added: "9 月 3 日" }),
    device("mbp", "MacBook Pro", { machine: true, platform: "macOS 16.1", online: false, lastSeen: "2 小时前", added: "10 月 12 日" }),
    device("demo-linux", host.params.placeholder === "1" ? "另一台机器" : "demo-linux", { kind: "machine", platform: "Linux x86_64", online: true, added: "11 月 8 日", writtenThreads: 6 }),
    device("air", "MacBook Air", { platform: "macOS 15.6", removed: "11 月 2 日" }),
  ];
  // Getters, so a rename or a removal reaches the page the way a host that rebuilds its account would.
  const account: SettingsAccount = {
    name: "demo", email: "us***@example.test", relay: "relay.example.test", connection: "connected", recoverySaved: "11 月 25 日",
    get devices() {
      return roster.map((entry) => ({ ...entry, name: names()[entry.id] ?? entry.name, ...(removed().has(entry.id) && { removed: "今天" }) }));
    },
    rename: async (id, name) => { record(`rename ${id} ${name}`); names.set({ ...names(), [id]: name }); },
    securityCode: (id) => id === "air" ? undefined : ["1A2B", "3C4D", "5E6F", "7A8B", "9C0D", "1E2F", "3A4B", "5C6D"],
    signOut: async () => { record("signout"); },
    ...(typeof host.params.login === "string" && { loginMethodsPort: fakeLoginMethods({
      canAddPasskey: false,
      ...(host.params.login === "unsupported" && { support: "unsupported" as const }),
      ...(host.params.login === "forbidden" && { support: "forbidden" as const }),
      ...(host.params.login === "reauth" && { support: "supported" as const, reauth: { email: "user@example.test" } }),
      ...(host.params.login === "1" && { support: "supported" as const }),
    }) }),
    ...(host.params.removal !== "none" && {
      removeDevice: async (entry: SettingsDevice): Promise<RemovalOutcome> => {
        record(`remove ${entry.id}`);
        // `removal=fork`: refused; `lost`: no reply; `pending`: waits for `removal-release`.
        if (host.params.removal === "fork") return { kind: "refused", reason: "fork", text: refusalText.fork, retry: false };
        if (host.params.removal === "lost") return { kind: "uncertain", text: lostText };
        if (host.params.removal === "pending") await new Promise<void>((resolve) => { releaseRemoval = resolve; });
        removed.set(new Set([...removed(), entry.id]));
        return { kind: "done", rotation: "complete" };
      },
    }),
  };
  return (
    <>
      <MobileShell store={store} projectSource={new FakeProjectSource()} notifier={notifier} now={() => NOW}
        settingsAccount={host.params.account === "none" ? undefined : account}
        enrollment={host.params.enroll === "none" ? undefined : { openAccount: () => record("open-account"), addMachine: () => record("add-machine") }} />
      <PollingTouchProbe />
      <If when={host.params.removal === "pending"}>
        <View testID="roster-remove" role="button" accessibilityLabel="roster remove" onPress={() => removed.set(new Set([...removed(), "demo-linux"]))}><Text>roster remove</Text></View>
        <View testID="removal-release" role="button" accessibilityLabel="release removal" onPress={() => releaseRemoval()}><Text>release removal</Text></View>
      </If>
      <Each of={calls().map((line, n) => ({ line, n }))} key={(call) => call.n}>{(call) => <Text testID="calls" class="absolute opacity-0">{`call:${call().line}`}</Text>}</Each>
    </>
  );
});
