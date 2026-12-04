import type { RuntimeSummary } from "@bosun/identity";
import { cleanup, host, mount, signal, Text, View } from "nsh";
import { memoryChatSettings } from "../src/data/chatSettings";
import { FakeDataSource } from "./fixtures/fake";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { ManagedPermissionRule, PermissionRule, RulePattern, RuleTarget } from "../src/data/permissions";
import { createNotifier } from "../src/notify/notifier";
import { createStore } from "../src/store";
import { createWindowTitlePreference } from "../src/windowTitle";
import { SettingsPage, type SettingsSection } from "../src/ui/settings/SettingsPage";
import type { SettingsAccount } from "../src/ui/settings/AccountPage";
import { RelayChangeFailure } from "../src/enrollment/relay-choice";
import { lostText, refusalText, type RemovalOutcome } from "../src/enrollment/removal-outcome";
import { fakeLoginMethods, sampleMethods } from "../src/data/fakeLoginMethods";
import type { LoginMethodsPort } from "../src/enrollment/login-methods";

// Synthetic board metadata. Never supplied to a live account or written to a relay.
const account: SettingsAccount = {
  name: "demo", email: "us***@example.test", loginMethods: "邮箱、GitHub、通行密钥",
  relay: "relay.example.test", connection: "connected", recoverySaved: "11 月 25 日",
  devices: [
    { id: "mini", name: "Mac mini", kind: "client", machine: true, current: true, platform: "macOS 16.1", online: true, added: "9 月 3 日" },
    { id: "mbp", name: "MacBook Pro", kind: "client", machine: true, platform: "macOS 16.1", online: false, lastSeen: "2 小时前", added: "10 月 12 日" },
    { id: "phone", name: "iPhone 16", kind: "client", platform: "iOS 20.1", online: true, added: "10 月 20 日" },
    { id: "demo-linux", name: "demo-linux", kind: "machine", platform: "Linux x86_64", online: true, added: "11 月 8 日", writtenThreads: 6 },
    { id: "air", name: "MacBook Air", kind: "client", platform: "macOS 15.6", removed: "11 月 2 日" },
  ],
};

// `unnamed=1`: two machines of the account have no name in their inventories (the directory calls them 另一台机器 and 另一台机器 2); the account
// calls them by the labels it always had. `placeholder=1`: demo-linux is called by the stand-in word, which a rename field must not start with.
const unnamedDevices = host.params.unnamed === "1" ? [
  { id: "m1", name: "机器 ab12", kind: "machine" as const, platform: "Linux x86_64", online: true, added: "11 月 9 日" },
  { id: "m2", name: "机器 cd34", kind: "machine" as const, platform: "Linux x86_64", online: true, added: "11 月 9 日" },
] : [];
const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).getTime();
const rule = (id: string, machine: string, effect: PermissionRule["effect"], tool: string, pattern: RulePattern, target: RuleTarget, device: string, when: number): PermissionRule =>
  ({ id, revision: 1, machine, effect, tool, pattern, ...target, source: { device, at: when } });
const argv = (...words: string[]): RulePattern => ({ kind: "argv_prefix", argv: words });
// Synthetic rules; the sources are roster ids of the account above, never real device ids.
const seed: ManagedPermissionRule[] = [
  rule("r1", "mac-mini", "allow", "Bash", argv("bun", "test"), { scope: "project", project: "prj_bosun" }, "mini", at(25, 14, 32)),
  rule("r2", "mac-mini", "allow", "Edit", { kind: "path_glob", glob: "src/**" }, { scope: "project", project: "prj_bosun" }, "demo-linux", at(24, 9, 5)),
  rule("r3", "mac-mini", "deny", "Bash", argv("rm", "-rf"), { scope: "machine" }, "mbp", at(20, 18, 40)),
  rule("r4", "mac-mini", "ask", "Bash", argv("git", "push"), { scope: "machine" }, "mini", at(21, 10, 0)),
  rule("r5", "mac-mini", "allow", "Bash", argv("bun", "run", "typecheck"), { scope: "session", thread: "t1" }, "mini", at(26, 8, 15)),
  { kind: "exact", id: "r7", revision: 1, machine: "mac-mini", scope: "project", project: "prj_bosun", source: { device: "demo-linux", at: at(23, 16, 20) } },
  { kind: "server_readonly", id: "r8", revision: 2, machine: "mac-mini", scope: "machine", server: "github", effect: "allow", source: { device: "mini", at: at(19, 11, 0) } },
  rule("r6", "dev-vm", "allow", "Read", { kind: "path_glob", glob: "**" }, { scope: "machine" }, "phone", at(22, 7, 45)),
];
const codex: RuntimeSummary = { id: "codex", version: "0.9.0", login: "logged_in", accountCount: 1, limits: [] };

mount(() => {
  const source = new FakeDataSource(host.params.reconnect === "1" ? { connectDelayMs: 1_000 } : {});
  if (host.params.reconnect === "1") source.setConnection("reconnecting");
  // `permissions=1`: every machine advertises the full set; `capped`: every runtime's cap is 需审批 and dev-vm advertises no rules; absent: nothing advertised.
  // `permissions=host`: the host supplies the 权限 body itself (a stub), with no source.
  if (host.params.permissions && host.params.permissions !== "host") {
    const permissions = createFakePermissions(["mac-mini", "dev-vm", "macbook"], seed);
    permissions.setCaps("macbook", null);
    if (host.params.permissions === "norules") for (const id of ["mac-mini", "dev-vm"]) permissions.setCaps(id, { modes: ["read_only", "approval_required"], scopes: ["once"], rules: false, cap: "approval_required" });
    if (host.params.permissions === "capped") {
      permissions.setCaps("mac-mini", { modes: ["read_only", "approval_required", "auto_edit"], scopes: ["once", "session", "machine"], rules: true, cap: "approval_required" });
      permissions.setCaps("dev-vm", { modes: ["read_only", "approval_required", "auto_edit"], scopes: ["once"], rules: false, cap: "approval_required" });
    }
    Object.assign(source, {
      permissions,
      projectSource: { projects: async () => [{ id: "prj_bosun", machineId: "mac-mini", name: "bosun", remote: null, branch: null, runtimes: [], lastUsedAt: null }] },
    });
  }
  const store = createStore(source, undefined, undefined, memoryChatSettings());
  // `board=1`: the chat board's state (draft sync on).
  void store.preferences.actions?.loaded.then(() => store.preferences.actions?.setAccount({ showSkills: false, ...(host.params.board && { syncDrafts: true }) }));
  const notifier = createNotifier(store);
  cleanup(() => notifier.dispose());
  const closed = signal(false);
  const added = signal(false);
  const signedOut = signal(false);
  const removed = signal("");
  // `removal=1`: the removal succeeds at once and the roster lists the device removed; `fork`: refused (forked list, no retry); `busy`:
  // refused (another removal in flight, retry); `lost`: no reply; `pending`: waits for `removal-release`, then succeeds; `roster-remove`
  // lists demo-linux removed without any call, as another device's removal would. The device list below follows `gone`, as a host that rebuilds its account would.
  const gone = signal<ReadonlySet<string>>(new Set());
  let releaseRemoval = () => {};
  const relayChanged = signal("");
  const names = signal<Record<string, string>>({});
  // `login=1`: all four methods; `nopasskey`: this client cannot add a passkey; `last`: one passkey only (the last removable method);
  // `githubonly`: GitHub is the only removable method; `slow`: the list, add and regenerate wait for `login-release`; `lostremove`: a
  // removal applies and its reply is lost; `faillist`: the first read fails; `nolist`: no passkeys, nothing to add.
  const mode = host.params.login as string | undefined;
  const tick = signal(0);
  const fake = mode ? fakeLoginMethods({
    canAddPasskey: mode !== "nopasskey" && mode !== "nolist",
    ...(mode === "last" && { methods: sampleMethods().filter(method => method.id !== "pk-1password" && method.kind !== "github") }),
    ...(mode === "githubonly" && { methods: sampleMethods().filter(method => method.kind !== "passkey") }),
    ...(mode === "nolist" && { methods: sampleMethods().filter(method => method.kind === "email") }),
    ...(mode === "holdadd" && { hold: { add: true } }),
    // `unsupported`: the server has no endpoints; `reauth`: the list needs a one-time code to the known address first (`reauthtype`: the
    // address is typed; `reauthpasskey`: a passkey can verify too); `stepup`: the recovery code needs the current code, a one-time code
    // and the new code typed again; `supported`: a probe that finds the endpoints.
    ...(mode === "unsupported" && { support: "unsupported" as const }),
    ...(mode === "supported" && { support: "supported" as const }),
    ...((mode === "reauth" || mode === "reauthtype" || mode === "reauthpasskey") && {
      support: "supported" as const,
      reauth: { ...(mode !== "reauthtype" && { email: "user@example.test" }), ...(mode === "reauthpasskey" && { passkey: true }) },
    }),
    ...(mode === "stepup" && { support: "supported" as const, stepUp: { email: "user@example.test" } }),
    ...(mode === "stepuptype" && { stepUp: {} }),
    ...(mode === "forbidden" && { support: "forbidden" as const }),
    // `staged*`: a journalled rotation found on opening: pending (the old code works), active (the new one works), ended (cleared).
    ...(mode === "stagedpending" && { support: "supported" as const, stepUp: { email: "user@example.test" }, staged: "pending" as const }),
    ...(mode === "stagedactive" && { support: "supported" as const, staged: "active" as const }),
    ...(mode === "stagedunknown" && { support: "supported" as const, staged: "pending" as const, stagedReadFailsOnce: true, stepUp: { email: "user@example.test" } }),
    ...(mode === "stagedlands" && { support: "supported" as const, staged: "pending" as const, landsAfterAbandon: true, stepUp: { email: "user@example.test" } }),
    ...(mode === "stagedended" && { support: "supported" as const, staged: "ended" as const }),
    ...(mode === "reauthstale" && { reauth: { email: "user@example.test" }, failNext: { remove: "reauth_required" as const } }),
    ...(mode === "slow" && { hold: { list: true, add: true, regenerate: true } }),
    ...(mode === "goneremove" && { applyThenFail: { remove: "gone" as const } }),
    ...(mode === "fastresend" && { resendAfterMs: 1_000 }),
    ...(mode === "failunlink" && { failNext: { unlink: "offline" as const } }),
    ...(mode === "stale" && { failListAfter: 1 }),
    ...(mode === "failsave" && { failNext: { save: "offline" as const } }),
    ...(mode === "lostconfirm" && { applyThenFail: { confirm: "unknown" as const } }),
    ...(mode === "offlineconfirm" && { failNext: { confirm: "offline" as const } }),
    ...(mode === "lostremove" && { applyThenFail: { remove: "unknown" as const } }),
    ...(mode === "faillist" && { failNext: { list: "offline" as const } }),
  }) : undefined;
  const bump = <T,>(work: Promise<T>) => work.finally(() => tick.update(value => value + 1));
  const loginPort: LoginMethodsPort | undefined = fake && {
    ...fake,
    listMethods: s => bump(fake.listMethods(s)),
    addPasskey: s => bump(fake.addPasskey(s)),
    removePasskey: (id, s) => bump(fake.removePasskey(id, s)),
    unlinkGitHub: (id, s) => bump(fake.unlinkGitHub(id, s)),
    startChangeEmail: (a, s) => bump(Promise.resolve(fake.startChangeEmail(a, s))),
    confirmChangeEmail: (a, c, s) => bump(fake.confirmChangeEmail(a, c, s)),
    regenerateRecoveryCode: async (credentials, s) => {
      const issued = await bump(fake.regenerateRecoveryCode(credentials, s));
      return { ...issued, confirmSaved: (reentered) => bump(issued.confirmSaved(reentered)) };
    },
  };
  // The state line also follows what the page does without a service call (the dialog wiping its groups when it closes).
  const poll = fake ? setInterval(() => tick.update(value => value + 1), 100) : undefined;
  cleanup(() => clearInterval(poll));
  const view = (): SettingsAccount => ({
    ...(host.params.bare ? { devices: account.devices } : account),
    devices: [...(account.devices ?? []), ...unnamedDevices].map(device => ({ ...device, ...(host.params.placeholder === "1" && device.id === "demo-linux" && { name: "另一台机器" }), ...(names()[device.id] && { name: names()[device.id]! }), ...(gone().has(device.id) && { removed: "今天" }) })),
    ...(!host.params.bare && {
      testRecovery: async (code: string) => code === "GOOD-CODE",
      rename: async (id: string, name: string) => { names.set({ ...names(), [id]: name }); },
      securityCode: (id: string) => id === "air" ? undefined : ["1A2B", "3C4D", "5E6F", "7A8B", "9C0D", "1E2F", "3A4B", "5C6D"],
      signOut: async () => { signedOut.set(true); },
    }),
    ...(host.params.removal && { removeDevice: async (device: { id: string }): Promise<RemovalOutcome> => {
      if (host.params.removal === "fork") return { kind: "refused", reason: "fork", text: refusalText.fork, retry: false };
      if (host.params.removal === "busy") return { kind: "refused", reason: "removal_pending", text: refusalText.removal_pending, retry: true };
      if (host.params.removal === "lost") return { kind: "uncertain", text: lostText };
      if (host.params.removal === "pending") await new Promise<void>(resolve => { releaseRemoval = resolve; });
      removed.set(device.id);
      gone.update(all => new Set([...all, device.id]));
      return { kind: "done", rotation: "complete" };
    } }),
    // `login=...`: the account service's login methods (see `loginPort`); absent: no port, so no 管理登录方式 button.
    ...(loginPort && { loginMethodsPort: loginPort }),
    // `ops=1`: 更改 is supplied.
    ...(host.params.ops && {
      changeRelay: async (address: string) => {
        if (address === "bad") throw new RelayChangeFailure("invalid");
        if (address === "boom") throw new Error("secret-token-123");
        relayChanged.set(address);
      },
    }),
  });
  const windowTitle = createWindowTitlePreference({ async getSetting() { return {}; }, async setSetting() {} });
  void store.load().then(() => store.machines.set([
    { id: "mac-mini", name: "Mac mini", os: "macOS", online: true, lastSeen: "刚刚", runtimes: [
      { id: "claude", version: "2.1.323", login: "logged_in", accountCount: 1, limits: [{ window: "five_hour", remaining: .96, limited: false, resetAt: Date.now() + 232 * 60000 }] },
      { id: "dsh", version: null, login: "logged_in", accountCount: 1, privacy: { sessionLogUpload: false, telemetry: false }, limits: [] },
    ] },
    { id: "dev-vm", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚", runtimes: [codex] },
    { id: "macbook", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前", runtimes: [codex] },
    ...(host.params.unnamed === "1" ? [
      { id: "m1", name: "另一台机器", unnamed: true as const, os: "Linux" as const, online: true, lastSeen: "刚刚" },
      { id: "m2", name: "另一台机器 2", unnamed: true as const, os: "Linux" as const, online: true, lastSeen: "刚刚" },
    ] : []),
  ]));
  cleanup(() => store.dispose());
  return <View class="flex-1 bg-background">
    <If when={!closed()} else={<Text testID="settings-closed">已关闭设置</Text>}>
      <SettingsPage store={store} close={() => closed.set(true)} initialPage={(host.params.page as SettingsSection) ?? "chat"}
        notifier={notifier} windowTitle={windowTitle} account={host.params.unavailable ? undefined : view()} addDevice={host.params.bare ? undefined : () => added.set(true)}
        pages={host.params.permissions === "host" ? { permissions: () => <Text testID="settings-permissions-page">权限页面</Text> } : undefined} />
    </If>
    <If when={signedOut()}><Text testID="settings-signed-out">已退出登录</Text></If>
    <If when={fake}>{service => <>
      <Text testID="login-fake-state">{(tick(), `${service().calls.map(call => call.op + (call.detail ? `:${call.detail}` : "")).join(" ")} | groups:${service().lastGroups().length === 0 ? "none" : service().lastGroups().every(group => group === "") ? "wiped" : "live"} | saved:${service().saved()} | recovery:${service().recovery()} | methods:${service().methods().length}`)}</Text>
      <View testID="login-release" role="button" accessibilityLabel="release" onPress={() => service().release()}><Text>release</Text></View>
    </>}</If>
    <If when={relayChanged()}><Text testID="settings-relay-changed">{`服务器已更改为 ${relayChanged()}`}</Text></If>
    <If when={host.params.removal}><>
      <View testID="roster-remove" role="button" accessibilityLabel="roster remove" onPress={() => gone.update(all => new Set([...all, "demo-linux"]))}><Text>roster remove</Text></View>
      <View testID="removal-release" role="button" accessibilityLabel="release removal" onPress={() => releaseRemoval()}><Text>release removal</Text></View>
    </></If>
    <If when={removed()}><Text testID="settings-removed">{`已移除 ${removed()}`}</Text></If>
    <If when={added()}><Text testID="settings-add-requested">已请求添加设备</Text></If>
  </View>;
});
