// For MobileOverflow.test.tsx: the iPhone thread header and the settings rows with names of any length, plus a probe that prints where
// everything is. Params: `scene=header|rows|privacy|threads`; header: `title`, `machine`, `project`, `buttons` (0-3); rows: `label`, `value`;
// privacy: `relay`, `machine` (a machine with a DSH report, named so). The probe's `probe-frames` press writes one JSON text,
// `frames:{"touch:<id>": [x, y, w, h], "header:...", "row:..."}`. No native `bosun/*` module, so it runs headless.
import { host, mount, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createFakePermissions } from "../src/data/fakePermissions";
import { createStore } from "../src/store";
import type { Machine } from "../src/data/types";
import { measured, rectsOf } from "../src/ui/measure";
import { Block, PickerRow, ValueRow } from "../src/ui/mobile/settings/parts";
import { PrivacyPage } from "../src/ui/mobile/settings/PrivacyPage";
import { AccountPage } from "../src/ui/mobile/settings/AccountPage";
import { LoginMethodsScreen } from "../src/ui/mobile/settings/LoginMethodsScreen";
import { MachineScreen } from "../src/ui/mobile/MachineScreen";
import { GitHubScreen } from "../src/ui/mobile/GitHubScreen";
import { UsageScreen } from "../src/ui/mobile/UsageScreen";
import { ThreadScreen } from "../src/ui/mobile/ThreadScreen";
import { createMobileNav } from "../src/ui/mobile/nav";
import { FakeGitHubPreviews } from "./fixtures/githubPreviews";
import { usageBoardMachines } from "./fixtures/usageBoardFixtures";
import { fakeLoginMethods } from "../src/data/fakeLoginMethods";
import type { SettingsAccount } from "../src/ui/settings/AccountPage";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeProjectSource } from "./fixtures/projects";
import { HeaderButton } from "../src/ui/mobile/kit";
import { ThreadHeader } from "../src/ui/mobile/ThreadHeader";
import { presence } from "../src/ui/mobile/threadHeaderModel";

const param = (name: string, fallback: string) => typeof host.params[name] === "string" ? host.params[name] as string : fallback;

function Probe() {
  const out = signal("");
  const read = async () => {
    const frames: Record<string, number[]> = {};
    for (const prefix of ["touch:", "header:", "row:"]) {
      for (const [name, f] of Object.entries(await rectsOf(prefix))) frames[prefix + name] = [f.x, f.y, f.width, f.height].map((n) => Math.round(n * 10) / 10);
    }
    out.set(`frames:${JSON.stringify(frames)}`);
  };
  return (
    <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
      <View testID="probe-frames" onPress={() => void read()} style={{ width: 1, height: 1 }} />
      <Text testID="probe-out" class="absolute opacity-0">{out()}</Text>
    </View>
  );
}

function Header() {
  const buttons = Number(param("buttons", "2"));
  const ids = [
    ["branch", "子任务", "thread-subtasks"], ["pullRequest", "PR", "thread-prs"], ["folder", "文件", "thread-files"],
  ] as const;
  // 1 button is 文件, 2 are 子任务 and 文件, 3 add PR: the page's own order.
  const shown = buttons === 1 ? [ids[2]] : buttons === 2 ? [ids[0], ids[2]] : buttons === 3 ? [...ids] : [];
  return (<>
    {/* The machine's name at its natural width, out of the layout: what the presence text must show whole before the project is cut. */}
    <Text ref={measured("header:machine-natural")} class="absolute left-0 top-0 text-xs leading-4 opacity-0">{param("machine", "Mac mini")}</Text>
    <ThreadHeader title={param("title", "支付回调偶发 500")} presence={presence({ name: param("machine", "Mac mini"), online: true }, "m", param("project", "pay-gateway"))}
      scrollOffset={0} onBack={() => {}} onTitle={() => {}}
      trailing={<>{shown.map(([icon, label, id]) => <HeaderButton icon={icon} label={label} testID={id} onPress={() => {}} />)}</>} />
  </>);
}

function Rows() {
  const open = signal(false);
  const choice = param("value", "");
  return (
    <Block label="行">
      <ValueRow label={param("label", "中继")} value={choice} testID="value-row" />
      <PickerRow label={param("label", "中继")} testID="picker-row" choices={[{ id: "a", label: choice }]} value="a" onChange={() => {}} open={open()} setOpen={(next) => open.set(next)} />
    </Block>
  );
}

function Privacy() {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  source.setConnection("connected");
  const store = createStore(source);
  const machines: Machine[] = [{
    id: "m1", name: param("machine", "Mac mini"), os: "macOS", online: true, lastSeen: "刚刚",
    runtimes: [{ id: "dsh", version: null, login: "logged_in", accountCount: 1, privacy: { sessionLogUpload: false, telemetry: false }, limits: [] }],
  }];
  store.machines.set(machines);
  return <PrivacyPage store={store} relay={param("relay", "relay.example.test")} onBack={() => {}} />;
}

/** The thread list on machines named at length. */
class LongNames extends FakeDataSource {
  override async machines(): Promise<Machine[]> {
    return (await super.machines()).map((machine) => ({ ...machine, name: `${machine.name} (Staging QA) 的一台很长很长的机器名称` }));
  }
  override async threads() {
    return (await super.threads()).map((thread, index) => index === 0 ? {
      ...thread,
      location: { ...thread.location, project: "bosun-v11-folder-picker.b2ELil.extra-long-project-name" },
    } : thread);
  }
}

/** Projects with long names, paths and branches so NewThreadScreen and ProjectSheet overflow tests exercise real bounds. */
class LongProjects extends FakeProjectSource {
  override async projects() {
    return (await super.projects()).map((project, index) => index === 0 ? {
      ...project,
      name: "bosun-v11-folder-picker.b2ELil.extra-long-project-name",
      path: "/Users/tester/workspace/production/bosun-v11-folder-picker/apps/client",
      branch: "bosun/thr_3zbxuscemjlfxzbzta6kxp3lzz",
    } : project);
  }
}

function Threads() {
  const store = createStore(new LongNames({ connectDelayMs: 0, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) }));
  void store.load();
  return <MobileShell store={store} projectSource={new LongProjects()} />;
}

function Account() {
  const account: SettingsAccount = {
    name: "Example Engineering Account",
    email: "very.long.corporate.account.email@staging-release.example.test",
    relay: "relay-production-eu-central-1.staging-release.example.test",
    connection: "connected",
    recoverySaved: "11 月 25 日",
    devices: [
      { id: "phone", name: "iPhone 16 Pro Max (超长本机设备名称)", kind: "client", current: true, platform: "iOS 20.1", online: true, added: "10 月 20 日" },
      { id: "mini", name: "MacBook Pro (Staging QA) 超长机器名称_unbroken_01", kind: "client", machine: true, platform: "macOS 16.1", online: true, added: "9 月 3 日" },
      { id: "demo-linux", name: "staging-release.example.test-prod-eu-central-1", kind: "machine", platform: "Linux x86_64", online: false, lastSeen: "2 小时前", added: "11 月 8 日", writtenThreads: 6 },
    ],
    rename: async () => {},
    securityCode: () => ["1A2B", "3C4D", "5E6F", "7A8B", "9C0D", "1E2F", "3A4B", "5C6D"],
    signOut: async () => {},
    removeDevice: async () => ({ kind: "done", rotation: "complete" }),
  };
  return <AccountPage account={account} onBack={() => {}} />;
}

function LoginMethods() {
  const port = fakeLoginMethods({
    canAddPasskey: false,
    support: "supported",
    methods: [
      { id: "email", kind: "email", address: "very.long.corporate.account.email@staging-release.example.test", addedAt: Date.now() - 86_400_000 * 30 },
      { id: "p1", kind: "passkey", name: "MacBook Pro Touch ID (超长通行密钥名称测试)", lastUsedAt: Date.now() - 86_400_000 * 10 },
      { id: "g1", kind: "github", login: "very-long-github-enterprise-username-bot", linkedAt: Date.now() - 86_400_000 * 5 },
    ],
  });
  return <LoginMethodsScreen port={port} onBack={() => {}} />;
}

function MachineDetail() {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  source.setConnection("connected");
  const store = createStore(source);
  store.machines.set([{
    id: "m1", name: "MacBook Pro (Staging QA) 超长机器名称_unbroken_01", os: "macOS", online: true, lastSeen: "刚刚",
    runtimes: [{
      id: "claude", version: "2.1.323-canary.20261130.abcdef", login: "logged_in", accountCount: 2, limits: [],
    }],
  }]);
  const env = { store, nav: createMobileNav(), bottomInset: () => 0, now: () => Date.now() };
  return <MachineScreen env={env} id="m1" />;
}

function GitHubView() {
  const mode = param("ghMode", "ready");
  const previews = new FakeGitHubPreviews({ checks: "failing", mode: mode === "error" ? "error" : "ready", code: mode === "error" ? "gh_not_logged_in" : undefined });
  class GhSource extends LongNames {
    override readonly githubPreviews = previews;
  }
  const store = createStore(new GhSource({ connectDelayMs: 0 }));
  void store.load();
  const env = { store, nav: createMobileNav(), bottomInset: () => 0, now: () => Date.UTC(2026, 10, 27, 12, 0, 0) };
  return <GitHubScreen env={env} thread="t-pay" target={{ kind: "pr", repo: "example/pay-gateway", number: 88 }} />;
}

function UsageView() {
  const mode = param("usageMode", "limits");
  const now = Date.UTC(2026, 10, 27, 12, 0, 0);
  class UsageSource extends FakeDataSource {
    override async machines(): Promise<Machine[]> {
      const base = (await super.machines()).map((m, i) => ({
        ...m,
        online: i !== 2,
        name: i === 2 ? "MacBook Pro (Staging QA) 超长机器名称_unbroken_01" : m.name,
      }));
      const seeded = usageBoardMachines(base, now);
      return seeded.map((m, i) => {
        if (i === 0) {
          // Put five_hour resetAt at full 300m so pace === 1.0, and scale daily costs to stress Y-axis tick width.
          const bumpLimits = <T extends NonNullable<Machine["runtimes"]>[number]["limits"][number]>(wins: T[]): T[] =>
            wins.map((w) => w.window === "five_hour" ? { ...w, resetAt: now + 300 * 60_000, remaining: 1 } : w);
          return {
            ...m,
            runtimes: m.runtimes?.map((rt) => ({ ...rt, limits: bumpLimits(rt.limits) })) ?? null,
            usage: m.usage ? {
              ...m.usage,
              accounts: m.usage.accounts.map((a) => ({ ...a, windows: bumpLimits(a.windows) })),
              history: m.usage.history ? { ...m.usage.history, days: m.usage.history.days.map((d) => ({ ...d, costUsd: d.costUsd * 250 })) } : undefined,
              extended: m.usage.extended ? { ...m.usage.extended, days: m.usage.extended.days.map((d) => ({ ...d, costUsd: d.costUsd * 250 })) } : undefined,
            } : undefined,
          };
        }
        return i === 2 ? { ...m, online: false, runtimes: null } : m;
      });
    }
  }
  const source = new UsageSource({ connectDelayMs: 0, limits: { start: now } });
  source.setConnection("connected");
  const store = createStore(source);
  void store.load();
  if (mode === "cost") {
    store.limits.usageRange.set("7d");
  }
  const env = { store, nav: createMobileNav(), bottomInset: () => 0, now: () => now };
  return <UsageScreen env={env} />;
}

function ComposerView() {
  class ComposerSource extends FakeDataSource {
    override async machines(): Promise<Machine[]> {
      return (await super.machines()).map((m) => ({
        ...m,
        online: true,
        runtimes: [
          {
            id: "claude", version: "2.1", login: "logged_in", accountCount: 1, healthy: true, limits: [],
            models: [{ id: "Opus", label: "Claude Opus 5.5 Extended Thinking Ultra Long Preview Model Name", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "xhigh" }],
          },
          {
            id: "codex", version: "1.0", login: "logged_in", accountCount: 1, healthy: true, limits: [],
            models: [{ id: "GPT-5", label: "GPT-6.2 Sol Extended Reasoning Ultra Long Preview Model Name", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "xhigh" }],
          },
        ],
      }));
    }
    override async thread(id: string) {
      const snap = await super.thread(id);
      return { ...snap, queued: [{ id: "q1", text: "super_long_unbroken_queued_instruction_without_spaces_to_test_overflow_in_mobile_composer_row_0123456789" }] };
    }
  }
  const source = new ComposerSource({ connectDelayMs: 0, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  const env = { store, nav: createMobileNav(), bottomInset: () => 0, now: () => Date.now() };
  return <ThreadScreen env={env} id="t-sync" />;
}

mount(() => {
  const scene = param("scene", "header");
  if (scene === "threads") return <><Threads /><Probe /></>;
  if (scene === "account") return <View class="flex-1"><Account /><Probe /></View>;
  if (scene === "login") return <View class="flex-1"><LoginMethods /><Probe /></View>;
  if (scene === "machine") return <View class="flex-1"><MachineDetail /><Probe /></View>;
  if (scene === "github") return <View class="flex-1"><GitHubView /><Probe /></View>;
  if (scene === "usage") return <View class="flex-1"><UsageView /><Probe /></View>;
  if (scene === "composer") return <View class="flex-1"><ComposerView /><Probe /></View>;
  return (
    <View class="flex-1 pt-12">
      {scene === "header" ? <Header /> : scene === "rows" ? <View class="px-5"><Rows /></View> : <View class="min-h-0 flex-1"><Privacy /></View>}
      <Probe />
    </View>
  );
});
