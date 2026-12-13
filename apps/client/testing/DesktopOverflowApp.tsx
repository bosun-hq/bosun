// For DesktopOverflow.test.tsx: mounts desktop surfaces with extreme long names, overage values, and narrow windows,
// plus a probe that reports `frames:{"desk:<id>":[x,y,w,h]}`. No native `bosun/*` module, so it runs headless.
import { host, keymap, mount, signal, Text, View, windowSize } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { fakeStatusAccounts, statusInventory } from "./fixtures/fakeStatus";
import { boardPr, codeScene, FakePreviews } from "./fixtures/prPanelPreviews";
import { defaultProjectId, FakeProjectSource } from "./fixtures/projects";
import { createFakePermissions } from "../src/data/fakePermissions";
import { SIGN_DIFF } from "../src/data/fixtures";
import type { Machine, SubtaskItem } from "../src/data/types";
import { createStore } from "../src/store";
import { createPicker } from "../src/projects/picker";
import { measured, rectsOf } from "../src/ui/measure";
import { DataTable } from "../src/ui/charts/ChartBlock";
import { BarChart } from "../src/ui/charts/fish/BarChart";
import { FishCard } from "../src/ui/charts/fish/Card";
import { Composer } from "../src/ui/Composer";
import { DetailsPanel } from "../src/ui/DetailsPanel";
import { DiffReview } from "../src/ui/DiffReview";
import { AgentImages, MessageImages } from "../src/ui/media/Images";
import { createNewThreadState, NewThreadView } from "../src/ui/NewThread";
import { PrPanel } from "../src/ui/pr-panel/PrPanel";
import { RemoveDialog as MachineRemoveDialog } from "../src/ui/settings/MachineIntake";
import { SettingsPage } from "../src/ui/settings/SettingsPage";
import { Sidebar } from "../src/ui/Sidebar";
import { StatusBar } from "../src/ui/StatusBar";
import { TerminalDock } from "../src/ui/TerminalPanel";
import { LiveQuotaTab } from "../src/ui/usage/LiveQuotaTab";

const param = (name: string, fallback: string) => typeof host.params[name] === "string" ? host.params[name] as string : fallback;

function Probe() {
  const out = signal("");
  const read = async () => {
    const frames: Record<string, number[]> = {};
    for (const [name, f] of Object.entries(await rectsOf("desk:"))) {
      frames["desk:" + name] = [f.x, f.y, f.width, f.height].map((n) => Math.round(n * 10) / 10);
    }
    out.set(`frames:${JSON.stringify(frames)}`);
  };
  keymap.bind("f9", () => void read(), { when: "always" });
  return (
    <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
      <View testID="probe-frames" onPress={() => void read()} style={{ width: 1, height: 1 }} />
      <Text testID="probe-out" class="absolute opacity-0" style={{ pointerEvents: "none" }}>{out()}</Text>
    </View>
  );
}

const LONG_MACHINE = "MacBook Pro (Staging QA) 超长机器名称_unbroken_01";
const LONG_PROJECT = "bosun-v11-folder-picker.b2ELil.extra-long-project-name";

class StressSource extends FakeDataSource {
  codexLogin: "logged_in" | "unknown" | "logged_out" = "logged_in";
  override async machines(): Promise<Machine[]> {
    if (param("quota", "") === "single") {
      const at = this.limits.now();
      const base = { version: null, accountCount: 1, login: "logged_in" as const, limits: [] };
      return [{ id: "mac-mini", online: true, name: "qa-staging-MacBook-Pro.local", lastSeen: "", runtimes: [
        { ...base, id: "codex", login: this.codexLogin, limits: [
          { window: "weekly", remaining: 0.86, limited: false, observedAt: at, resetAt: at + 86_400_000 },
        ] },
        { ...base, id: "agy", profiles: ["agy_native_default"], nativeUsage: [
          { label: "Gemini Models · weekly 剩余", value: 22, unit: "%", at, resetAt: at + 1230 * 60_000 },
          { label: "Gemini Models · weekly 剩余", value: 22, unit: "%", at, resetAt: at + 1230 * 60_000 },
          { label: "Other model group with a substantially longer name · five_hour 剩余", value: 55, unit: "%", at },
          { label: "Expired", value: 2, unit: "%", at, resetAt: at - 1 },
        ] },
        { ...base, id: "opencode", profiles: ["opencode_native_default"], nativeUsage: [
          { label: "今日输入", value: 105000, unit: "tokens", at }, { label: "今日输出", value: 9100, unit: "tokens", at },
          { label: "今日缓存读取", value: 88000, unit: "tokens", at }, { label: "今日缓存写入", value: 0, unit: "tokens", at },
        ] },
        { ...base, id: "grok", profiles: ["grok_native_default"],
          turnUsage: [{ day: "2026-11-25", thread: "", input: 1200000, output: 50000, cached: 0, at }] },
      ] }];
    }
    return (await super.machines()).map((m, i) => ({
      ...m,
      name: i === 0 ? "Mac mini (Production Staging Long Name)" : i === 1 ? "dev-vm-eu-central-1.staging-release.example.test" : LONG_MACHINE,
      online: i !== 2,
      runtimes: [
        ...statusInventory,
        { id: "agy", version: null, accountCount: 1, login: "logged_in", profiles: ["agy_native_default"], limits: [],
          nativeUsage: [{ label: "Gemini Models · weekly 剩余", value: 27, unit: "%", at: this.limits.now() }] },
        { id: "opencode", version: null, accountCount: 1, login: "logged_in", profiles: ["opencode_native_default"], limits: [],
          nativeUsage: [{ label: "今日输入", value: 72513, unit: "tokens", at: this.limits.now() }] },
        { id: "cursor", version: null, accountCount: 1, login: "unknown", profiles: ["cursor_native_default"], limits: [],
          nativeUsage: [{ label: "今日输入", value: 60000, unit: "tokens", at: this.limits.now() }] },
      ],
      lastSeenAt: i === 2 ? this.limits.now() - 2 * 3_600_000 : undefined,
    }));
  }
  override async threads() {
    return (await super.threads()).map((t, i) => i === 0 ? {
      ...t,
      title: "超长线程标题：验证极端长机器名和分支名下侧边栏与状态栏绝不溢出",
      location: { ...t.location, project: LONG_PROJECT, branch: "bosun/thr_3zbxuscemjlfxzbzta6kxp3lzz" },
    } : t);
  }
  override status() {
    const snap = super.status();
    const now = this.limits.now();
    const accounts = fakeStatusAccounts(now).map((a) => a.runtime === "Codex"
      ? { ...a, limited: null, windows: a.windows.map((w, idx) => idx === 0 ? { ...w, used: 1.4 } : w) }
      : a);
    const reset = param("wideReset", "");
    if (reset) {
      const resetAt = reset === "unknown" ? null : now + (6 * 24 + 19) * 3_600_000;
      for (const runtime of ["Antigravity", "Claude Code", "Codex"] as const) {
        accounts.unshift({
          runtime, account: `limited-${runtime}`, label: "账号 2", machines: ["mac-mini"],
          billing: "window", limited: { window: "weekly", resetAt },
          windows: [{ window: "weekly", lengthMin: 10080, used: 1, resetAt }],
          updatedAt: runtime === "Antigravity" ? now : now - 1,
        });
      }
    }
    return {
      ...snap,
      accounts,
      running: Array.from({ length: reset ? 10 : 1 }, (_, index) => ({
        threadId: index === 0 ? "t-pay" : `running-${index}`, title: "定位回调签名偶发失败并补全回归测试",
        runtime: "Codex" as const, machineId: "dev-vm", since: now - 300_000,
      })),
      waiting: [{ threadId: "t-pay", itemId: "a1", title: "批准在生产环境执行数据库迁移脚本", runtime: "Claude Code" as const, machineId: "mbp", waitingFor: "permission" as const, since: now - 120_000 }],
    };
  }
}

function StatusAndSidebar() {
  const now = Date.UTC(2026, 10, 25, 16, 25, 0);
  const source = new StressSource({ connectDelayMs: 60_000, limits: { start: now }, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  source.setConnection(param("conn", "reconnecting") as "connected" | "reconnecting");
  if (param("quota", "") === "single") Object.assign(source, {
    commandActions: { async refreshRuntimes(machine: string) {
      if (machine === "mac-mini") source.codexLogin = "logged_in";
    } },
  });
  const store = createStore(source);
  if (param("quota", "") === "single") {
    for (const [key, login] of [["f7", "unknown"], ["f8", "logged_out"]] as const) {
      keymap.bind(key, () => { source.codexLogin = login; void store.reloadMachines(); }, { when: "always" });
    }
  }
  void store.load();
  const mode = param("mode", "bar");
  return (
    <View class="flex-1 flex-row bg-background">
      <If when={mode === "sidebar"}>
        <Sidebar store={store} onSettings={() => {}} onNewProject={() => {}} />
      </If>
      <View class="min-w-0 flex-1 justify-end">
        <StatusBar store={store} width={mode === "sidebar" ? windowSize().width - 280 : windowSize().width}
          relayHost="relay-production-eu-central-1.staging-release.example.test" />
      </View>
    </View>
  );
}

function ComposerStress() {
  class ComposerSource extends StressSource {
    override async machines(): Promise<Machine[]> {
      return (await super.machines()).map((m) => ({
        ...m,
        online: true,
        runtimes: [
          {
            id: "claude", version: "2.1", login: "logged_in", accountCount: 1, healthy: true, limits: [],
            models: [{ id: "Opus", label: "Claude Opus 5.5 Extended Reasoning Ultra Long Preview Model", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "xhigh" }],
          },
          {
            id: "codex", version: "1.0", login: "logged_in", accountCount: 1, healthy: true, limits: [],
            models: [{ id: "GPT-5", label: "GPT-6.2 Sol Extended Reasoning Ultra Long Preview Model", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "xhigh" }],
          },
        ],
      }));
    }
  }
  const source = new ComposerSource({ connectDelayMs: 0, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  void store.select("t-pay");
  store.heldNotice.set("正在等待签名确认与机器同步，暂时无法立即发送");
  const compact = param("compact", "0") === "1";
  const paneW = compact ? 340 : 430;
  return (
    <View class="flex-1 items-center justify-end bg-background pb-4">
      <View ref={measured("desk:composer-pane")} style={{ width: paneW }}>
        <Composer store={store} compact={compact} />
      </View>
    </View>
  );
}

class StressProjects extends FakeProjectSource {
  override async projects() {
    const base = await super.projects();
    const extra = Array.from({ length: 10 }, (_, idx) => ({
      ...base[0]!,
      id: defaultProjectId(`extra-${idx}`),
      name: idx === 0
        ? "bosun-v11-folder-picker.b2ELil.extra-long-unbroken-project-name-0123456789"
        : `extra-project-${idx}-${LONG_PROJECT.slice(0, 28)}`,
      path: `/Users/tester/workspace/production/extra-${idx}/apps/client`,
    }));
    return [...extra, ...base];
  }
}

function NewThreadStress() {
  const source = new StressSource({ connectDelayMs: 0, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  const picker = createPicker(new StressProjects(), store.machines);
  void picker.load();
  const state = createNewThreadState();
  return (
    <View class="flex-1 bg-background">
      <NewThreadView store={store} picker={picker} state={state} />
    </View>
  );
}

function PrPanelStress() {
  const now = Date.UTC(2026, 10, 25, 16, 25, 0);
  const base = codeScene("code", now);
  const prSummary = base.overview.kind === "pr" ? {
    ...base.overview.summary,
    headBranch: "bosun/thr_3zbxuscemjlfxzbzta6kxp3lzz",
  } : base.overview.summary;
  const fixture = {
    ...base,
    overview: {
      ...base.overview,
      repo: "bosun-hq/extra-long-production-monorepo-gateway",
      summary: prSummary,
    },
  };
  const previews = new FakePreviews({
    now: () => now,
    fixture: () => fixture as ReturnType<typeof boardPr>,
  });
  const source = new StressSource({ connectDelayMs: 0, githubPreviews: previews, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  void store.select("t-pay");
  const paneW = Number(param("pane", "340"));
  return (
    <View class="flex-1 flex-row justify-end bg-background">
      <View ref={measured("desk:pr-pane")} class="min-h-0 border-l border-hairline" style={{ width: paneW }}>
        <PrPanel store={store} target={() => ({ kind: "pr", repo: "bosun-hq/extra-long-production-monorepo-gateway", number: 650 })} />
      </View>
    </View>
  );
}

function TerminalStress() {
  const source = new StressSource({ connectDelayMs: 0, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  void store.select("t-pay");
  const paneW = Number(param("pane", "420"));
  const openTabs = () => {
    store.openTerminal("bottom");
    const tabs = store.terminal();
    if (tabs) {
      for (let i = 1; i <= 5; i++) {
        const res = tabs.add();
        if (res.ok) tabs.setTitle(res.id, `production-deploy-worker-shell-session-0${i}`, "terminal");
      }
    }
  };
  setTimeout(openTabs, 50);
  return (
    <View class="flex-1 items-center bg-background">
      <View ref={measured("desk:term-pane")} class="min-h-0 flex-1" style={{ width: paneW }}>
        <View class="h-[38px] shrink-0 border-b border-hairline" />
        <View class="min-h-0 flex-1" />
        <TerminalDock store={store} />
        <View class="h-[30px] shrink-0 border-t border-hairline" />
      </View>
    </View>
  );
}

function DetailsAndDiffStress() {
  class DetailsSource extends StressSource {
    override async thread(id: string) {
      const snap = await super.thread(id);
      if (snap.details) {
        snap.details = {
          ...snap.details,
          scripts: [
            { name: "deploy-production-staging-canary-long-script-name", command: "bun run deploy --env staging --verify-signatures --strict", shortcut: "⌘1" },
            ...snap.details.scripts,
          ],
        };
      }
      return snap;
    }
  }
  const dependencyItems: SubtaskItem[] = [
    { kind: "subtask", id: "card-build", task: "native-task-build-840", title: "编译并验证", state: "done", machineId: "dev-vm", target: "dev-vm · Codex", body: "" },
    { kind: "subtask", id: "card-untitled", task: "native-task-untitled-847", title: "", state: "queued", machineId: "dev-vm", target: "dev-vm · Codex", body: "" },
    {
      kind: "subtask", id: "card-review", task: "native-task-review-851", title: "检查变更", state: "queued", machineId: "dev-vm", target: "dev-vm · Codex", body: "",
      dependsOn: ["native-task-build-840", "native-task-untitled-847", "native-task-missing-806"],
    },
  ];
  const source = new DetailsSource({
    connectDelayMs: 0,
    permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]),
    ...(host.params.dependencies === "1" && {
      timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...dependencyItems] : items,
    }),
  });
  const store = createStore(source);
  void store.load();
  void store.select("t-pay");
  const review = {
    id: "stress-diff",
    diff: { ...SIGN_DIFF, file: "apps/client/src/ui/pr-panel/views/extra-long-filename-verification-panel.tsx" },
    target: null,
  };
  return (
    <View class="flex-1 flex-row bg-background">
      <View ref={measured("desk:details-pane")} class="min-h-0 border-r border-hairline" style={{ width: 300 }}>
        <DetailsPanel store={store} />
      </View>
      <View ref={measured("desk:diff-pane")} class="min-h-0 border-l border-hairline" style={{ width: 340 }}>
        <DiffReview store={store} review={review} fill />
      </View>
    </View>
  );
}

function MediaStress() {
  const source = new StressSource({ connectDelayMs: 0, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  const makeImg = (id: string, extra?: Partial<import("../src/data/types").ImageRef>): import("../src/data/types").ImageRef => ({
    id, name: `${id}.png`, bytes: 120_000, width: 1200, height: 800, tint: "#eef3f9", accent: "#2a78d6", ...extra,
  });
  const pair = [makeImg("p1"), makeImg("p2")];
  const grid = Array.from({ length: 7 }, (_, i) => makeImg(`g${i}`));
  const agent = [
    makeImg("a1", { state: "loaded", machine: "Mac mini (Production Staging Long Name)" }),
    makeImg("a2", { state: "loading", machine: "Mac mini (Production Staging Long Name)" }),
  ];
  return (
    <View class="flex-1 flex-row justify-center bg-background py-4">
      <View ref={measured("desk:media-pane")} class="gap-3 border border-hairline px-3 py-3" style={{ width: 340 }}>
        <MessageImages itemId={() => "pair"} images={() => pair} store={store} />
        <MessageImages itemId={() => "grid"} images={() => grid} store={store} />
        <AgentImages itemId={() => "agent"} images={() => agent} store={store} />
      </View>
    </View>
  );
}

function UsageAndChartsStress() {
  const now = Date.UTC(2026, 10, 25, 16, 25, 0);
  class QuotaStressSource extends StressSource {
    override async machines(): Promise<Machine[]> {
      const list = await super.machines();
      return list.map((m, i) => i === 0 ? {
        ...m,
        online: true,
        runtimes: [{
          id: "claude", version: "2.1", login: "logged_in", accountCount: 1, healthy: true,
          limits: [{ window: "five_hour", remaining: 1.35, resetAt: now + 300 * 60_000, limited: false, observedAt: now }],
        }],
      } : m);
    }
  }
  const source = new QuotaStressSource({ connectDelayMs: 0, limits: { start: now }, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  const barRows = Array.from({ length: 30 }, (_, i) => ({
    key: `2026-11-${String(i + 1).padStart(2, "0")}`,
    label: `11/${i + 1}`,
    title: `11 月 ${i + 1} 日`,
    values: [10 + (i % 7) * 5],
  }));
  const barSeries = [{ key: "Claude", label: "Claude", token: "fish-1" as const }];
  const tableData: import("../src/ui/charts/spec").TableData = {
    head: ["服务与超长文件路径标识", "请求数", "P99", "错误率"],
    rows: [["apps/client/src/ui/charts/extra-long-unbroken-service-identifier-0123456789", "12,340", "142ms", "0.02%"]],
    align: ["left", "right", "right", "right"],
    numeric: [false, true, true, true],
    signed: [false, false, false, false],
  };
  return (
    <View class="flex-1 flex-row gap-4 bg-background p-4">
      <View class="min-w-0 flex-1 gap-4">
        <LiveQuotaTab store={store} account={() => null} />
      </View>
      <View class="gap-4" style={{ width: 420 }}>
        <FishCard title="30 天费用">
          <BarChart testID="stress-bars" rows={() => barRows} series={() => barSeries} tickLabel={(v) => String(v)}
            valueText={(v) => `$${v}`} summary={() => "30 天"} height={140} />
        </FishCard>
        <DataTable testID="stress-table" table={() => tableData} stateKey={() => "stress-table"} store={store} />
      </View>
    </View>
  );
}

function SettingsStress() {
  const now = Date.now();
  class SettingsSource extends StressSource {
    override async machines(): Promise<Machine[]> {
      const list = await super.machines();
      return list.map((m, i) => i === 0 ? {
        ...m,
        online: true,
        runtimes: [
          {
            id: "claude", version: "2.1.0-beta.20261130+extra.long.version", login: "logged_in", accountCount: 1, healthy: true,
            limits: [{ window: "five_hour", remaining: 1.35, resetAt: now + 3 * 3_600_000, limited: false, observedAt: now }],
          },
          { id: "dsh", version: "0.9.1", login: "logged_in", accountCount: 1, healthy: true, limits: [] },
          { id: "codex", version: "1.2.0", login: "logged_out", accountCount: 0, healthy: true, limits: [] },
        ],
      } : m);
    }
  }
  const source = new SettingsSource({ connectDelayMs: 0, limits: { start: now }, permissions: createFakePermissions(["mac-mini", "dev-vm", "mbp"]) });
  const store = createStore(source);
  void store.load();
  const mode = param("mode", "machine");
  if (mode === "remove") {
    return (
      <View class="flex-1 bg-background">
        <MachineRemoveDialog
          target={{ id: "mbp", name: LONG_MACHINE }}
          last
          enabled={() => true}
          remove={async () => ({ kind: "pending" })}
          close={() => {}}
        />
      </View>
    );
  }
  return <SettingsPage store={store} close={() => {}} initialPage="machines" initialMachine="mac-mini" />;
}

mount(() => {
  const scene = param("scene", "status");
  if (scene === "composer") return <><ComposerStress /><Probe /></>;
  if (scene === "newthread") return <><NewThreadStress /><Probe /></>;
  if (scene === "prpanel") return <><PrPanelStress /><Probe /></>;
  if (scene === "terminal") return <><TerminalStress /><Probe /></>;
  if (scene === "details") return <><DetailsAndDiffStress /><Probe /></>;
  if (scene === "media") return <><MediaStress /><Probe /></>;
  if (scene === "usage") return <><UsageAndChartsStress /><Probe /></>;
  if (scene === "settings") return <><SettingsStress /><Probe /></>;
  return <><StatusAndSidebar /><Probe /></>;
});
