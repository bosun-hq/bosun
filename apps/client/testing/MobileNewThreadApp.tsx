// The iPhone new-thread page on the fake source: a start action that records the input it was given (shown in `created-input`),
// the fake machines' modes and project inventory. `caps=none|read_only`, `projects=none`, `bare=1` (no project inventory at all),
// `workspace=1` (the Mac mini advertises worktrees and scratch threads, for the 工作区 sheet's three rows).
// `firstThread=unpaired|ready|offline|pending` opens the empty thread list before the first task.
import { host, mount, signal, Text, View } from "nsh";
import { NavPage, NavStack } from "nsh/base";
import type { CommandActions } from "../src/commands/types";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { ProjectSource } from "../src/data/projects";
import type { DataSource } from "../src/data/source";
import { createStore } from "../src/store";
import type { MobileEnv } from "../src/ui/mobile/env";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { createMobileNav } from "../src/ui/mobile/nav";
import { NewThreadScreen } from "../src/ui/mobile/NewThreadScreen";
import { ProjectModelSource } from "./fixtures/projectModels";
import { withFolders } from "./fixtures/project-folders";
import { FakeProjectSource } from "./fixtures/projects";
import { TouchProbe } from "./touchProbe";

mount(() => {
  const created = signal("");
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  if (host.params.caps === "none") for (const id of ["mac-mini", "dev-vm", "mbp"]) permissions.setCaps(id, null);
  if (host.params.caps === "read_only") {
    for (const id of ["mac-mini", "dev-vm", "mbp"]) permissions.setCaps(id, { modes: ["read_only"], scopes: ["once"], rules: false, cap: "read_only" });
  }
  async function unavailable(): Promise<never> { throw new Error("unused fixture action"); }
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable,
    answer: unavailable, provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async startProjectThread(input, text, onQueued, onPrepared) {
      created.set(JSON.stringify({ ...input, text }));
      onPrepared?.({ thread: "fixture-thread" });
      onQueued?.();
      return { thread: "fixture-thread", message: "unconfirmed" };
    },
  };
  const first = host.params.firstThread;
  const models = new ProjectModelSource({ permissions, connectDelayMs: 0, empty: !!first });
  if (host.params.probe) {
    const machines = models.machines.bind(models);
    let failed = true;
    models.machines = async () => {
      const rows = await machines();
      const codex = rows.find(m => m.id === "dev-vm")!.runtimes![0]!;
      return rows.map(m => m.id !== "dev-vm" ? m : { ...m, runtimes: [
        failed ? { ...codex, login: "unknown" as const, loginProbeFailed: true as const, accountCount: null } : codex,
        ...(host.params.probe === "mixed" ? rows.find(m => m.id === "mac-mini")!.runtimes!.slice(0, 1) : []),
      ] });
    };
    commandActions.refreshRuntimes = async id => { if (id === "dev-vm") failed = false; };
  }
  if (first === "unpaired" || first === "pending") models.machines = async () => [];
  if (first === "offline") {
    const machines = models.machines.bind(models);
    models.machines = async () => (await machines()).map(m => ({ ...m, online: false }));
  }
  if (host.params.folders) {
    const machines = models.machines.bind(models);
    models.machines = async () => (await machines()).map(m => ({ ...m, projectFolders: true as const }));
  }
  if (host.params.workspace) {
    const machines = models.machines.bind(models);
    models.machines = async () => (await machines()).map(m => m.id === "mac-mini" ? { ...m, worktreeWorkspace: true as const, scratchThreads: true as const } : m);
  }
  const source: DataSource = Object.assign(models, { commandActions });
  if (first === "pending") Object.assign(source, { projectSource: { projects: async () => [], discoveryPending: () => true } });
  const store = createStore(source);
  if (host.params.probe) store.modelChoices.rememberMachine("dev-vm", { runtime: "Codex", model: "gpt-6-luna" });
  void store.load().then(() => {
    if (host.params.noRuntime) store.machines.update(machines => machines.map(m => ({
      ...m, runtimes: m.runtimes?.map(rt => ({ ...rt, login: "logged_out" as const })) ?? null,
    })));
  });
  const projects: ProjectSource | undefined = host.params.bare ? undefined
    : host.params.projects === "none" ? { async projects() { return []; } } : new FakeProjectSource();
  if (host.params.probe === "mixed" && projects) {
    const list = projects.projects.bind(projects);
    projects.projects = async () => (await list()).map(p => p.id === "prj_pay-core" ? { ...p, runtimes: ["Codex", "Claude Code"] } : p);
  }
  if (projects && host.params.folders) withFolders(projects);
  const record = <Text testID="created-input" class="absolute opacity-0">{created()}</Text>;
  if (host.params.bare) {
    // No project inventory: the page alone, as a window without a project source shows it.
    const nav = createMobileNav();
    const env: MobileEnv = { store, nav, now: Date.now, bottomInset: () => 0 };
    return (
      <View class="flex-1 bg-background pt-12">
        <NavStack state={nav.stack} class="min-h-0 flex-1">{() => <NavPage headerVisible={false} class="min-h-0 flex-1"><NewThreadScreen env={env} /></NavPage>}</NavStack>
        {record}<TouchProbe />
      </View>
    );
  }
  return <><MobileShell store={store} projectSource={projects}
    settingsAccount={first ? { name: "demo", email: "us***@example.test" } : undefined} /><TouchProbe />{record}</>;
});
