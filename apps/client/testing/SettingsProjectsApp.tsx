import { cleanup, host, mount, signal, Text, View } from "nsh";
import type { CommandActions } from "../src/commands/types";
import { FakeDataSource } from "./fixtures/fake";
import type { Project, ProjectSource } from "../src/data/projects";
import type { DataSource } from "../src/data/source";
import { t3Report } from "../src/data/fixtures";
import type { Machine, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import { SettingsPage, type SettingsSection } from "../src/ui/settings/SettingsPage";

// Synthetic fixtures. `host.params`: `page`, `empty`, `noadd`, `noops` (no signed commands), `noreports`,
// `noimport` (a source that cannot read T3 reports). `attach` (with `workspaces`): Fixture Mini lists its worktrees (`workspaceAttach`).
const machines: Machine[] = [
  { id: "mini", name: "Fixture Mini", online: true, lastSeen: "", worktreeWorkspace: true, workspaceCleanup: { after: "2h", bytes: 5 * 1024 * 1024 } },
  { id: "book", name: "Fixture MacBook Pro", online: false, lastSeen: "" },
  { id: "dock", name: "Fixture Dock", online: true, lastSeen: "" },
];
// `cap` (with `remove`): which machines advertise `projectRemoval: true` in their signed inventory: `all` (default), `none`, or a
// machine id (`cap=dock`). A registration on a machine that does not advertise it has no menu entry.
const withCapability = (list: Machine[]): Machine[] => {
  const cap = String(host.params.cap ?? "all");
  return list.map(m => host.params.remove && (cap === "all" || cap === m.id) ? { ...m, projectRemoval: true as const } : m);
};
// `remove=<outcome>`: the source implements `removeProject` and answers with that outcome (`removed` also drops the id).
const gone = new Set<string>();
const projectSource: ProjectSource = {
  async projects() {
    if (host.params.empty) return [];
    const all: Project[] = [
      { id: "prj_mini", machineId: "mini", name: "Shared", remote: "git.example.test/fixture/shared", branch: null, runtimes: ["Claude Code"], lastUsedAt: 2 },
      { id: "prj_mini_alt", machineId: "mini", name: "Shared", remote: "git.example.test/fixture/shared", branch: null, runtimes: ["Claude Code"], lastUsedAt: 2 },
      { id: "prj_book", machineId: "book", name: "Shared", remote: "git.example.test/fixture/shared", branch: null, runtimes: ["Codex"], lastUsedAt: 1 },
      { id: "prj_dock", machineId: "dock", name: "Another project", remote: null, branch: null, runtimes: ["Codex"], lastUsedAt: null },
    ];
    return all.filter(project => !gone.has(project.id));
  },
};

mount(() => {
  gone.clear();
  let answeredBusy = false;
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  async function unavailable(): Promise<never> { throw new Error("unused fixture action"); }
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable,
    answer: unavailable, provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async workspaceCleanupSettings(machine, after) { record(`settings ${machine} ${after}`); },
    async projectWorkspaces(_machine, project) {
      const head = "a".repeat(40);
      const row = { branch: "refs/heads/bosun/t-pay", head, dirty: false, locked: false, threads: [], threadCount: 0, lastUsedAt: null };
      return {
        checkout: { branch: "refs/heads/main", head, dirty: false, threads: [], threadCount: 0 },
        worktrees: project !== "prj_mini" ? [] : [
          { ...row, worktree: "t-pay", source: "managed", owner: "t-pay", state: "kept", pinned: false, attachedCount: 2 },
          { ...row, worktree: `wtl_${"a".repeat(26)}`, source: "linked", branch: "refs/heads/by-hand", attachedCount: 0, blocked: "identity" },
        ],
        branches: [], commits: [],
        retained: project !== "prj_mini" ? [] : [{ worktree: "t-gone", owner: "t-gone", branch: "refs/heads/bosun/t-gone", attachedCount: 1 }],
        truncated: { worktrees: false, branches: false, commits: false, retained: false },
      };
    },
    async workspaceAction(machine, action) { record(`action ${machine} ${action.action}${"workspace" in action && action.workspace ? ` ${action.workspace}` : ""}`); },
  };
  const fake = new FakeDataSource();
  const shown = host.params.attach ? machines.map(m => m.id === "mini" ? { ...m, workspaceAttach: true as const } : m) : machines;
  // `workspaces=1`: three synced threads on Fixture Mini own worktrees (one cleaned, one archived) and one works in the checkout,
  // for the 工作区列表 under the cleanup row.
  if (host.params.workspaces) {
    const origThreads = fake.threads.bind(fake);
    const ws = (id: string, state: "active" | "kept" | "cleaned", extra: Record<string, unknown> = {}) => ({
      id, owner: "mini", branch: `bosun/${id}`, baseCommit: "a".repeat(40), pinned: false, state, cleanAt: null, ...extra,
    });
    const shaped: Record<string, (t: ThreadSummary) => ThreadSummary> = {
      "t-pay": t => ({ ...t, updatedAt: 3, workspace: ws("t-pay", "active", { bytes: 3 * 1024 * 1024 }) as ThreadSummary["workspace"] }),
      "t-berth": t => ({ ...t, updatedAt: 2, archived: true, workspace: ws("t-berth", "kept", { pinned: true }) as ThreadSummary["workspace"] }),
      "t-release": t => ({ ...t, updatedAt: 1, workspace: ws("t-release", "cleaned", { bytes: 0 }) as ThreadSummary["workspace"] }),
      "t-deploy": t => ({ ...t, location: { ...t.location, projectId: "prj_mini", path: "~/src/shared" } }),
    };
    fake.threads = async () => (await origThreads()).map(t => shaped[t.id]
      ? { ...t, ...shaped[t.id]!({ ...t, location: { ...t.location, machineId: "mini", projectId: "prj_mini", path: "" } }) } : t);
  }
  Object.defineProperty(fake, "t3Imports", {
    value: host.params.noimport ? undefined : async () => host.params.noreports ? [] : [{ machineId: "mini", report: t3Report(10) }],
  });
  // `consent=off|on`: this Mac's paired bosund answers with native history off or on; `gone`: no daemon answers; `flaky`: a change
  // fails after the daemon was asked; `stale`: it fails and the daemon then stops answering. No param: this client has no local control (nothing is drawn).
  const consentMode = host.params.consent ? String(host.params.consent) : undefined;
  let consentEnabled = consentMode === "on";
  let consentReads = 0;
  const nativeHistoryConsent = consentMode && {
    async read() {
      // `stale`: answers once, then goes silent (the read that follows a failed change fails too).
      if (consentMode === "gone" || (consentMode === "stale" && consentReads++ > 0)) throw new Error("native_history_unavailable");
      return { account: "acct", device: "mini", enabled: consentEnabled };
    },
    async set(device: string, enabled: boolean) {
      record(`consent ${device} ${enabled}`);
      if (consentMode === "flaky" || consentMode === "stale") throw new Error("native_history_busy");
      consentEnabled = enabled;
      return { account: "acct", device, enabled };
    },
  };
  const source: DataSource = Object.assign(fake, {
    ...(nativeHistoryConsent && { nativeHistoryConsent }),
    projectSource, machines: async () => withCapability(host.params.native ? shown.map(m => m.id === "mini"
      ? { ...m, nativeImport: { at: 1, groups: [{ project: null, sessions: 3 }, { project: "prj_mini", sessions: 12 }, { project: "prj_gone", sessions: 1 }], overflow: 0, candidateMatched: 2, skipped: 4, errors: 1 } }
      : m) : shown), connection: () => "connected" as const,
    ...(host.params.noops ? {} : { commandActions }),
  });
  if (host.params.remove) {
    projectSource.removeProject = async (machine, project) => {
      record(`remove ${machine} ${project}`);
      const outcome = String(host.params.remove);
      if (outcome === "busy-once" && !answeredBusy) { answeredBusy = true; return { kind: "busy" }; }
      if (outcome === "removed" || outcome === "busy-once") { gone.add(project); return { kind: "removed" }; }
      return { kind: outcome } as never;
    };
  }
  const store = createStore(source);
  void store.load();
  // AppShell feeds the registered projects from its picker; the settings page alone does not.
  void projectSource.projects().then(projects => { store.registeredProjects.set(projects); store.registeredProjectsLoaded.set(true); });
  cleanup(() => store.dispose());
  const added = signal(false);
  return <View class="flex-1 bg-background">
    <SettingsPage store={store} close={() => {}} initialPage={(host.params.page as SettingsSection) ?? "projects"}
      addProject={host.params.noadd ? undefined : () => added.set(true)} />
    <Text testID="fixture-calls">{calls().join("|")}</Text>
    <If when={added()}><Text testID="fixture-add-requested">added</Text></If>
  </View>;
});
