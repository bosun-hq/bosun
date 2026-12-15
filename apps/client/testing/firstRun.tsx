// First run on a live-shaped source: machines report their runtimes and discovered directories, but
// nothing is registered yet (unless `projects` says so). Whole window. Keys for the states a test steps through:
//   alt+e  the machines report no discovered directories (inventory read, truly empty)
//   alt+f  reading the inventory fails
//   alt+i  no machine's inventory has arrived yet
//   alt+p  only the first machine's inventory has arrived
//   alt+h  a project registered from the palette is not listed by the inventory yet
//   alt+r  back to normal
import { keymap, signal, Text } from "nsh";
import { ProtocolError } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import { FakeDataSource } from "./fixtures/fake";
import type { AddProjectError, AddProjectResult, DiscoveredProject, Project, ProjectSource } from "../src/data/projects";
import type { DataSource } from "../src/data/source";
import type { Machine } from "../src/data/types";
import { localService } from "../src/ui/local-service/service";
import { fakeStagingLocalService } from "../src/enrollment/staging-local-service";
import { createStore } from "../src/store";

const efforts = ["low", "medium", "high", "max"] as const;
export const healthyMachine: Machine = { id: "mini", name: "Mac mini", online: true, lastSeen: "", runtimes: [
  { id: "claude", version: "2.1.0", login: "logged_in", accountCount: 1, limits: [], models: [
    { id: "claude-opus-5-5", label: "Opus 5.5", default: true, efforts: [...efforts], defaultEffort: "medium" },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: [...efforts], defaultEffort: "medium" },
  ] },
  { id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, limits: [], models: [
    { id: "gpt-6.2-sol", label: "gpt-6.2-sol", default: true, efforts: [...efforts], defaultEffort: "high", fast: true },
  ] },
] };

const found: DiscoveredProject[] = [
  { machineId: "mini", name: "fish", path: "~/Desktop/project/fish" },
  { machineId: "mini", name: "honk", path: "~/Desktop/project/honk" },
];

type Mode = "normal" | "empty" | "failed" | "pending" | "partial" | "hold";

/** `refuse`: the writer answers a project-less creation `unsupported_op` (a writer older than §5.2.1). */
export function FirstRun(props: { machines: Machine[]; projects?: Project[]; refuse?: boolean; sharers?: boolean;
  localDevice?: string;
  profileChange?: "project" | "machine" | "runtime" | "profile";
  /** Candidates of other machines, listed with the first machine's. */
  moreFound?: DiscoveredProject[];
  /** The machine refuses every `project_add` with this reason. */
  addFails?: AddProjectError;
  /** A fake desktop folder picker (the port the live source exposes once a native integration exists). `local` is the
   * machine whose verified challenge it answers (undefined: no endpoint); `pick` is what the chooser and the daemon do:
   * `cancel`, `ok` (a new project), `slow` (an `ok` that waits for alt+g, a chooser still open), `duplicate` (a project the view already lists) or the daemon's refusal. */
  localFolder?: { local: string | undefined; pick: "ok" | "slow" | "cancel" | "duplicate" | "throws" | AddProjectError; onPick?: (machine: string) => void } }) {
  const everyFound = [...found, ...(props.moreFound ?? [])];
  const route = signal("");
  const registered = signal<Project[]>([]);
  const initialProjects = signal(props.projects ?? []);
  const mode = signal<Mode>("normal");
  const listeners = new Set<() => void>();
  let release: (() => void) | undefined;
  const set = (next: Mode) => { mode.set(next); for (const l of listeners) l(); };
  keymap.bind({
    "alt+e": () => set("empty"), "alt+f": () => set("failed"), "alt+i": () => set("pending"),
    "alt+p": () => set("partial"), "alt+h": () => set("hold"), "alt+r": () => set("normal"),
    "alt+g": () => release?.(),
  }, { when: "always" });
  async function unavailable(): Promise<never> { throw new Error("unused fixture action"); }
  const projectSource: ProjectSource = {
    async projects() {
      if (mode() === "failed") throw new Error("fixture");
      return [...initialProjects(), ...(mode() === "hold" ? [] : registered())].map(project => ({ ...project }));
    },
    async discovered() {
      return mode() === "normal" || mode() === "hold" ? everyFound.filter(item => !registered().some(project => project.name === item.name)) : [];
    },
    inventoryReady: id => mode() === "pending" ? false : mode() === "partial" ? id === props.machines[0]?.id : true,
    subscribeProjects(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async addDiscovered(machineId, path): Promise<AddProjectResult> {
      const item = everyFound.find(entry => entry.machineId === machineId && entry.path === path);
      if (!item) return { ok: false, reason: "not_found" };
      if (props.addFails) return { ok: false, reason: props.addFails };
      const project: Project = { id: `prj_${item.name}`, machineId, name: item.name, remote: null, branch: null,
        runtimes: ["Claude Code", "Codex"], lastUsedAt: null };
      registered.update(list => [...list, project]);
      return { ok: true, project };
    },
  };
  const commandActions: CommandActions = {
    /** A saved to-do creates its thread with this: recorded, and never answered. */
    createThread(input) {
      route.set(JSON.stringify({ ...input, todo: true }));
      return new Promise<never>(() => {});
    },
    promoteQueued: unavailable, retryQueued: unavailable,
    answer: unavailable, provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async startProjectThread(input, text) {
      route.set(JSON.stringify({ ...input, text }));
      if (props.refuse && input.projectId === null) throw new ProtocolError("unsupported_op", "scratch is not enabled");
      return new Promise(() => {});
    },
  };
  const fake = props.localFolder;
  const localProjectRegistration = fake && {
    async identify(machine?: string) { return machine && machine !== fake.local ? undefined : fake.local; },
    async pick(machine: string): Promise<AddProjectResult | undefined> {
      fake.onPick?.(machine);
      if (fake.pick === "cancel") return undefined;
      if (fake.pick === "slow") await new Promise<void>(resolve => { release = resolve; });
      if (fake.pick === "throws") throw new Error("fixture");
      if (fake.pick !== "ok" && fake.pick !== "slow" && fake.pick !== "duplicate") return { ok: false, reason: fake.pick };
      const existing = (props.projects ?? [])[0];
      if (fake.pick === "duplicate" && existing) return { ok: true, project: existing };
      const project: Project = { id: "prj_picked", machineId: machine, name: "picked", remote: null, branch: null, runtimes: [], lastUsedAt: null };
      registered.update(list => [...list, project]);
      for (const l of listeners) l();
      return { ok: true, project };
    },
  };
  const data = new FakeDataSource();
  const threads = data.threads.bind(data);
  const source: DataSource = Object.assign(data, {
    ...(props.sharers && { threads: async () => (await threads()).slice(0, 2).map(thread => ({
      ...thread, badge: "running" as const,
      location: { ...thread.location, machineId: "mini", projectId: "prj_pay", path: "~/work/pay-gateway" },
    })) }),
    ...(localProjectRegistration && { localProjectRegistration }),
    projectSource, commandActions, machines: async () => props.machines, connection: () => "connected" as const,
  });
  const store = createStore(source);
  const local = props.localDevice;
  const service = local ? localService(fakeStagingLocalService({ state: "ready", device: local, paired: true }, local)) : undefined;
  if (local) {
    const updateLocal = (runtimes: Machine["runtimes"]) => store.machines.set([
      ...props.machines.filter(m => m.id !== local),
      { ...healthyMachine, name: "这台 Mac", id: local, runtimes },
    ]);
    keymap.bind({
      "alt+l": () => updateLocal(null), "alt+y": () => updateLocal(healthyMachine.runtimes),
      "alt+z": () => updateLocal([]),
    }, { when: "always" });
    Object.assign(source, { retryMachineDiscovery: () => updateLocal(healthyMachine.runtimes) });
  }
  if (props.profileChange) keymap.bind({ "alt+v": () => {
    switch (props.profileChange) {
      case "project":
        initialProjects.set([]);
        for (const listener of listeners) listener();
        break;
      case "machine":
        store.machines.set([]);
        break;
      case "profile":
        store.machines.update(list => list.map(machine => ({
          ...machine, runtimes: machine.runtimes?.map(row => row.id === "agy" ? { ...row, profiles: [] } : row) ?? [],
        })));
        break;
      case "runtime":
        store.machines.update(list => list.map(machine => ({
          ...machine, runtimes: machine.runtimes?.filter(runtime => runtime.id !== "agy") ?? [],
        })));
        break;
    }
  } }, { when: "always" });
  void store.load().then(() => store.view.set("new"));
  return <><AppShell store={store} localService={service} /><Text testID="fixture-route">{route()}</Text></>;
}
