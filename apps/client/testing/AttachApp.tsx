// Headless: `nsh test AttachWorkspace.test.tsx`. The fake source with a machine that advertises `workspaceAttach` (workspace
// design §3): a `project_workspaces` answer, and threads in each state of an attached or held workspace. Host params:
//   phone=1     the iPhone shell instead of the desktop
//   noattach=1  the machine does not advertise `workspaceAttach`
//   thread      open this thread (t-pay) shaped as: attached | manual | missing | held; absent opens the new-thread page
//   access=1    two buttons report a file read of the thread as refused or served
import { cleanup, host, mount, signal, Text, View } from "nsh";
import type { ProjectWorkspaces, WorkspaceView } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { DataSource } from "../src/data/source";
import type { Machine, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { TouchProbe } from "./touchProbe";

const params = host.params as Record<string, string | undefined>;
const kind = params.thread;
const HEAD = "0123456789abcdef".padEnd(40, "0");

const listing: ProjectWorkspaces = {
  checkout: { branch: "refs/heads/main", head: HEAD, dirty: false, threads: [], threadCount: 0 },
  worktrees: [
    { worktree: "wtl_" + "a".repeat(26), source: "linked", branch: "refs/heads/feature", head: HEAD, dirty: true, locked: false,
      attachedCount: 0, threads: [], threadCount: 0, lastUsedAt: null },
    { worktree: "wtl_" + "b".repeat(26), source: "linked", branch: "refs/heads/remote-volume", head: HEAD, dirty: null, locked: false,
      attachedCount: 0, threads: [], threadCount: 0, lastUsedAt: null, blocked: "unavailable" },
    { worktree: "t-berth", source: "managed", owner: "t-berth", branch: "refs/heads/bosun/t-berth", head: HEAD, dirty: false,
      locked: false, state: "kept", pinned: false, attachedCount: 1, threads: ["t-berth"], threadCount: 1, lastUsedAt: 1 },
  ],
  branches: [{ ref: "refs/heads/main", head: HEAD, at: 2 }, { ref: "refs/remotes/origin/main", head: HEAD, at: 1 }],
  commits: [{ commit: HEAD, subject: "Base commit", at: 1 }],
  retained: [{ worktree: "t-gone", owner: "t-gone", branch: "refs/heads/bosun/t-gone", bytes: 1024 * 1024, attachedCount: 1 }],
  truncated: { worktrees: true, branches: false, commits: false, retained: false },
};

const owned: WorkspaceView = {
  id: "t-pay", owner: "mac-mini", branch: "bosun/t-pay", baseCommit: HEAD, pinned: false, state: "kept", cleanAt: null,
  held: true, attached: ["t-berth"],
};

function shape<T extends ThreadSummary>(thread: T): T {
  if (thread.id !== "t-pay" || !kind) return thread;
  const location = { ...thread.location, projectId: "prj_pay-gateway", path: "", branch: "" };
  if (kind === "held") return { ...thread, location, workspace: owned };
  const attachment = kind === "attached"
    ? { workspace: "t-berth", source: "managed" as const, owner: "t-berth", branch: "refs/heads/bosun/t-berth", state: "attached" as const }
    : { workspace: "wtl_" + "a".repeat(26), source: "linked" as const, branch: "refs/heads/feature",
        state: kind === "missing" ? "missing" as const : "attached" as const };
  return { ...thread, location, attachment };
}

mount(() => {
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const fake = new FakeDataSource({ connectDelayMs: 0, permissions });
  const created = signal("");
  const origThreads = fake.threads.bind(fake);
  fake.threads = async () => (await origThreads()).map(shape);
  const origMachines = fake.machines.bind(fake);
  fake.machines = async () => (await origMachines()).map((m): Machine => m.id === "mac-mini"
    ? { ...m, runtimes: [{ id: "claude", version: null, login: "logged_in", accountCount: 1, healthy: true, limits: [] }],
        worktreeWorkspace: true, workspaceCleanup: { after: "2h", bytes: 0 }, ...(!params.noattach && { workspaceAttach: true }) } : m);
  const unavailable = async (): Promise<never> => { throw new Error("unused fixture action"); };
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable,
    answer: unavailable, provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    projectWorkspaces: async () => listing,
    workspaceAction: async () => {},
    async startProjectThread(input, text, onQueued, onPrepared) {
      created.set(JSON.stringify({ ...input, text }));
      onPrepared?.({ thread: "fixture-thread" });
      onQueued?.();
      return { thread: "fixture-thread", message: "unconfirmed" };
    },
  };
  /** The stores' listeners for how file reads end; the two buttons stand in for a read refused and one served. */
  const listeners = new Set<(thread: string, refused: boolean) => void>();
  const watchWorktreeAccess: DataSource["watchWorktreeAccess"] = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  let fileUnavailable = false;
  const access = (refused: boolean) => { for (const listener of listeners) listener("t-pay", refused); };
  if (params.access) fake.listFiles = async () => {
    access(fileUnavailable);
    if (fileUnavailable) throw new Error("fixture worktree unavailable");
    return [];
  };
  /** `refused=1`: the thread holds a message its writer refused because it could not reach the worktree. */
  const refusedSend = params.refused ? { composerDraftStorage: {
    async read() { return ""; },
    async write() {},
    async recoveryCopies(id: string) {
      return id === "t-pay" ? [{ receipt: "res_refused", text: "send me", refusal: "unavailable" as const }] : [];
    },
    async dismiss() {},
  } } : {};
  const source: DataSource = Object.assign(fake, { commandActions, watchWorktreeAccess, ...refusedSend });
  const store = createStore(source);
  cleanup(() => store.dispose());
  void store.load().then(() => kind ? store.select("t-pay") : store.view.set("new"));
  return (
    <View class="flex-1">
      <Text testID="created-input" class="absolute opacity-0">{created()}</Text>
      <If when={params.access}>
        <View class="flex-row gap-2">
          <View testID="refuse-file" role="button" accessibilityLabel="refuse-file" onPress={() => { fileUnavailable = true; access(true); }}><Text>refuse-file</Text></View>
          <View testID="reach-file" role="button" accessibilityLabel="reach-file" onPress={() => access(false)}><Text>reach-file</Text></View>
          <View testID="restore-worktree" role="button" onPress={() => { fileUnavailable = false; }}><Text>Restore worktree</Text></View>
        </View>
      </If>
      {params.phone === "1"
        ? <><MobileShell store={store} projectSource={new FakeProjectSource()} /><TouchProbe /></>
        : <AppShell store={store} projectSource={new FakeProjectSource()} />}
    </View>
  );
});
