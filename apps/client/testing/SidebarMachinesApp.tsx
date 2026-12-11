// For SidebarMachines.test.tsx and SidebarScreenshots.test.tsx: the production app shell over a fake source whose
// threads and machines are the sidebar case named by `host.params.scenario`. No native `bosun/*` module, so it runs
// headless. With `probe=1` a button prints where each project group's rows are (`probe-out`).
//   board     the demo's threads t-pay, t-sign, t-berth, t-sync and t-web: the content of Main.png's list
//   demo      the demo inventory: Mac mini and dev-vm online, MacBook Pro offline (the board's machines)
//   staging   the reported case: two projects on one offline machine with a long name, "MacBook Pro (Staging QA)"
//   twins     one project on two online machines: one group per machine
//   long      project names as long as the sidebar allows, on online, offline and long-named machines
//   unknown   a machine whose presence is unknown and a group whose machine is not in the inventory
//   v8        the reported case: one registered project, no thread yet, on the online machine "Mac mini (Staging v8)"
//   empties   registered projects without a thread beside a project with threads, one on an offline machine
//   (anything else) the demo threads, collapsed sidebar with `collapsed=1`
// Key alt+o flips the presence of the machine named by `flip` (online <-> offline) through a refreshed inventory event.
import { host, keymap, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import type { DataEvent, Machine, ThreadIndexEntry } from "../src/data/types";
import type { Project, ProjectSource } from "../src/data/projects";
import { createStore } from "../src/store";
import { buildSidebarGroups } from "../src/data/sidebar-tasks";
import { topLevelThreads } from "../src/data/thread-tree";
import { frameOf } from "../src/ui/measure";
import { FakeDataSource } from "./fixtures/fake";

type Row = { id: string; title: string; project: string; machineId: string; branch?: string; model?: string };

const machine = (id: string, name: string, online: boolean, extra: Partial<Machine> = {}): Machine => ({ id, name, online, lastSeen: online ? "刚刚" : "2 小时前", os: "macOS", ...extra });

const project = (id: string, name: string, machineId: string, extra: Partial<Project> = {}): Project =>
  ({ id, machineId, name, remote: null, branch: null, runtimes: ["Claude Code"], lastUsedAt: null, ...extra });

const SCENARIOS: Record<string, { machines: Machine[]; rows: Row[]; projects?: Project[] } | undefined> = {
  v8: {
    machines: [machine("v8", "Mac mini (Staging v8)", true)],
    rows: [],
    projects: [project("prj_finder", "bosun-v8-finder-acceptance", "v8")],
  },
  empties: {
    machines: [machine("mac-mini", "Mac mini", true), machine("mbp", "MacBook Pro", false)],
    rows: [{ id: "t-pay", title: "支付回调偶发 500", project: "pay-gateway", machineId: "mac-mini" }],
    projects: [project("prj_new", "new-service", "mac-mini"), project("prj_web", "platform-web", "mbp")],
  },
  staging: {
    machines: [machine("qa", "MacBook Pro (Staging QA)", false)],
    rows: [
      { id: "t-pay", title: "Bosun QA: use the read_project_text tool", project: "todo-agent-demo", machineId: "qa" },
      { id: "t-sign", title: "Bosun staging QA Markdown check", project: "todo-agent-demo", machineId: "qa" },
      { id: "t-sync", title: "Bosun staging PR panel smoke. Report the result", project: "qa-pr-panel", machineId: "qa" },
    ],
  },
  twins: {
    machines: [machine("mac-mini", "Mac mini", true), machine("dev-vm", "dev-vm", true, { os: "Linux" })],
    rows: [
      { id: "t-pay", title: "支付回调偶发 500", project: "pay-gateway", machineId: "mac-mini" },
      { id: "t-sign", title: "签名测试补全", project: "pay-gateway", machineId: "mac-mini" },
      { id: "t-sync", title: "同步代码并查看工单", project: "pay-gateway", machineId: "dev-vm" },
      { id: "t-berth", title: "重构 berth worker 运行时", project: "berth", machineId: "mac-mini" },
    ],
  },
  long: {
    machines: [machine("mac-mini", "Mac mini", true), machine("qa", "MacBook Pro (Staging QA)", false), machine("lab", "Build lab workstation in the second floor server room", true)],
    rows: [
      { id: "t-pay", title: "支付回调偶发 500", project: "payments-gateway-callback-signature-verification-service", machineId: "mac-mini" },
      { id: "t-sign", title: "签名测试补全", project: "payments-gateway-callback-signature-verification-service", machineId: "qa" },
      { id: "t-sync", title: "同步代码并查看工单", project: "platform-web", machineId: "lab" },
    ],
  },
  hoverOverflow: {
    machines: [machine("lab", "Build lab workstation in the second floor server room (Staging QA)", true)],
    rows: [
      {
        id: "t-pay",
        title: "超长线程标题排查支付网关回调验签异常与重试队列堆积问题",
        project: "payments-gateway-callback-signature-verification-service-monorepo",
        machineId: "lab",
        branch: "bosun/thr_3zbxuscemjlfxzbzta6kxp3lzz",
        model: "claude-opus-4-6-20260601-extended-thinking-preview",
      },
      {
        id: "t-sign",
        title: "分支名超长回归验证",
        project: "pay",
        machineId: "lab",
        branch: "bosun/thr_3zbxuscemjlfxzbzta6kxp3lzz_unbroken_branch_segment",
        model: "opus",
      },
    ],
  },
  unknown: {
    machines: [machine("mac-mini", "Mac mini", true), machine("peer", "Peer Mac", false, { presenceUnknown: true })],
    rows: [
      { id: "t-pay", title: "支付回调偶发 500", project: "pay-gateway", machineId: "mac-mini" },
      { id: "t-sign", title: "签名测试补全", project: "relay-bench", machineId: "peer" },
      { id: "t-sync", title: "同步代码并查看工单", project: "orphan-project", machineId: "gone-machine" },
    ],
  },
};

const BOARD_THREADS = ["t-pay", "t-sign", "t-berth", "t-sync", "t-web"];

class Source extends FakeDataSource {
  private readonly scenario = SCENARIOS[String(host.params.scenario ?? "")];
  private readonly flipped = new Set<string>();
  private observers = new Set<(event: DataEvent) => void>();
  override async machines(): Promise<Machine[]> {
    const machines = this.scenario ? this.scenario.machines : await super.machines();
    return machines.map(m => this.flipped.has(m.id) ? { ...m, online: !m.online, lastSeen: m.online ? "2 小时前" : "刚刚" } : { ...m });
  }
  override subscribe(listener: (event: DataEvent) => void) {
    this.observers.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.observers.delete(listener); stop(); };
  }
  async flip(id: string) {
    if (!this.flipped.delete(id)) this.flipped.add(id);
    const machines = await this.machines();
    for (const observer of this.observers) observer({ type: "machines", machines });
  }
  override async threads(): Promise<ThreadIndexEntry[]> {
    const all = await super.threads();
    // `board`: the demo's own threads, cut to the ones Main.png draws (no invented text).
    if (host.params.scenario === "board") return all.filter(thread => BOARD_THREADS.includes(thread.id));
    if (!this.scenario) return all;
    return this.scenario.rows.map((row, index) => {
      const base = all.find(thread => thread.id === row.id)!;
      return { ...base, id: row.id, title: row.title, badge: null, badgeText: undefined, waiting: [], subtasks: [], pinned: false,
        updatedAt: base.updatedAt - index, location: { ...base.location, machineId: row.machineId, project: row.project, ...(row.branch ? { branch: row.branch } : {}), ...(row.model ? { model: row.model } : {}) } };
    });
  }
}

mount(() => {
  const source = new Source();
  const store = createStore(source);
  keymap.bind({ "alt+o": () => { if (host.params.flip) void source.flip(String(host.params.flip)); } }, { when: "always" });
  void store.load();
  if (host.params.collapsed) store.sidebarOpen.set(false);
  const registered = SCENARIOS[String(host.params.scenario ?? "")]?.projects ?? [];
  const projectSource: ProjectSource = { projects: async () => registered };
  const out = signal("");
  const measure = async () => {
    const rows = (testID: string) => [`sidebar-row:${testID}`, `sidebar-row-tile:${testID}`];
    const groups = buildSidebarGroups({
      threads: topLevelThreads(store.threads().filter((t) => !t.archived && !t.relationshipHeader?.codexChild)),
      registered,
      machines: store.machines(),
      machineLabel: store.machineLabel,
      statusOf: store.taskStatusOf,
      filter: store.sidebarFilter(),
      expandedGroups: store.expandedGroups(),
    });
    const names = [
      ...groups.flatMap(g => [`sidebar-group:${g.key}`, `sidebar-group-chevron:${g.key}`, `sidebar-group-name:${g.key}`, `sidebar-group-machine:${g.key}`,
        ...g.visibleThreads.flatMap(t => [...rows(`thread:${t.id}`), ...t.subtasks.flatMap(st => rows(`subtask-row:${st.id}`))])]),
      ...store.waiting().flatMap(a => rows(`attention:${a.key}`)),
      "hover-card", "hover-card:title", "hover-card:project", "hover-card:machine", "hover-card:branch", "hover-card:model", "hover-card:counts",
    ];
    const frames = await Promise.all(names.map(async name => [name, await frameOf(name)] as const));
    out.set(frames.map(([name, f]) => f ? `${name}=${Math.round(f.x)},${Math.round(f.y)},${Math.round(f.width)},${Math.round(f.height)}` : `${name}=none`).join(" "));
  };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={projectSource} />
      <If when={host.params.probe}>
        <Text testID="probe-collapsed" class="absolute left-1 top-1 text-[10px]">{`collapsed=[${[...store.collapsed()].join("|")}]`}</Text>
        <View class="absolute bottom-1 right-1 flex-row gap-2">
          <View role="button" testID="probe-measure" onPress={() => void measure()} class="bg-surface px-1">
            <Text class="text-[10px]">measure</Text>
          </View>
          <Text testID="probe-out" class="text-[10px]">{out()}</Text>
        </View>
      </If>
    </View>
  );
});
