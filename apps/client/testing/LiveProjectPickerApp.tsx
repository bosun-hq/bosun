import { withFolders } from "./fixtures/project-folders";
import { host, mount, signal, Text } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import { FakeDataSource } from "./fixtures/fake";
import type { ProjectSource } from "../src/data/projects";
import type { DataSource } from "../src/data/source";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";

const codex: RuntimeSummary = {
  id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, limits: [],
  models: [{ id: "gpt-6.2-sol", label: "gpt-6.2-sol", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true }],
};
const claude: RuntimeSummary = {
  id: "claude", version: null, login: "logged_in", accountCount: 1, limits: [],
};
const dsh: RuntimeSummary = {
  id: "dsh", version: null, login: "logged_in", accountCount: 1, limits: [],
};

const machines: Machine[] = [
  { id: "mini", name: "Fixture Mini", online: true, lastSeen: "", runtimes: [claude, codex] },
  { id: "book", name: "Fixture MacBook Pro", online: false, lastSeen: "", runtimes: [codex] },
  { id: "dock", name: "Fixture Dock", online: true, lastSeen: "", runtimes: [dsh] },
];
const projectSource: ProjectSource = {
  async projects() {
    return [
      { id: "prj_mini", machineId: "mini", name: "Shared", remote: "git.example.test/fixture/shared", branch: null, runtimes: ["Claude Code", "Codex"], lastUsedAt: 2 },
      { id: "prj_mini_alt", machineId: "mini", name: "Shared", remote: "git.example.test/fixture/shared", branch: null, runtimes: ["Claude Code", "Codex"], lastUsedAt: 2 },
      { id: "prj_book", machineId: "book", name: "Shared", remote: "git.example.test/fixture/shared", branch: null, runtimes: ["Codex"], lastUsedAt: 1 },
      { id: "prj_dock", machineId: "dock", name: "Another project", remote: null, branch: null, runtimes: ["DSH"], lastUsedAt: null },
    ];
  },
};

mount(() => {
  if (host.params.folders) {
    withFolders(projectSource, "mini");
    for (const machine of machines) machine.projectFolders = true;
  }
  const route = signal("");
  async function unavailable(): Promise<never> { throw new Error("unused fixture action"); }
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable,
    answer: unavailable, provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async startProjectThread(input, text, onQueued) {
      route.set(JSON.stringify({ ...input, text }));
      onQueued?.();
      if (input.machineId === "book") return new Promise(() => {});
      return { thread: "fixture-thread", message: "unconfirmed" };
    },
  };
  const source: DataSource = Object.assign(new FakeDataSource(), {
    projectSource, commandActions, machines: async () => machines, connection: () => "connected" as const,
  });
  const store = createStore(source);
  void store.load().then(() => store.view.set("new"));
  store.sidebarOpen.set(!!host.params.sidebar);
  return <><AppShell store={store} /><Text testID="fixture-route">{route()}</Text></>;
});
