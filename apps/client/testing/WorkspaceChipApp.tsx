// Headless: `nsh test WorkspaceChip.test.tsx` (desktop) and `nsh test MobileWorkspace.test.tsx` (phone). The fake source with the
// open thread `t-pay` given a workspace (Part A of the workspace design), so the composer chip, the details block, the phone's
// header suffix, 工作区 strip and sheet, and Settings → 项目's 工作区列表 have something to show, and a recorded
// `workspace_action`. Host params:
//   kind      owned (default) | task | checkout | scratch
//   state     active (default) | kept | eligible | cleaned; pinned=1; bytes=<n>; blockers=changes,stash,…
//   discard   <ms> the discard bind stays valid from now (absent: no bind)
//   sharers   <n> other unarchived threads in t-pay's checkout (kind=checkout), the first one running; one archived extra
//   answer    accept (default) | <reason> the writer answers with
//   after     cleaned | kept | same: how the item is republished after an accepted clean or discard (default same: F6)
//   phone=1   the iPhone shell instead of the desktop
import { cleanup, host, mount, signal, Text, View } from "nsh";
import { ProtocolError, type WorkspaceAction, type WorkspaceView } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { DataSource } from "../src/data/source";
import type { Machine, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const params = host.params as Record<string, string | undefined>;
const kind = params.kind ?? "owned";
const NOW = Date.now();
const BIND = "A".repeat(43);
const BRANCH = "bosun/t-pay";

function item(): WorkspaceView | undefined {
  if (kind === "checkout" || kind === "scratch") return undefined;
  const state = (params.state ?? "active") as WorkspaceView["state"];
  const blockers = params.blockers ? params.blockers.split(",") as WorkspaceView["cleanupBlockers"] : undefined;
  return {
    id: "t-pay", owner: "mac-mini", branch: BRANCH, baseCommit: "0123456789abcdef".padEnd(40, "0"), pinned: params.pinned === "1",
    state, cleanAt: state === "eligible" ? NOW + 2 * 3_600_000 : null,
    ...(state === "cleaned" ? { bytes: 0 } : params.bytes ? { bytes: Number(params.bytes) } : {}),
    ...(blockers && { cleanupBlockers: blockers }),
    ...(params.discard && { head: "89abcdef".padEnd(40, "1"), statusSummary: { modified: 3, untracked: 1 }, discardBind: BIND,
      discardExpiresAt: NOW + Number(params.discard) }),
  } as WorkspaceView;
}

function shape<T extends ThreadSummary>(t: T, index: number): T {
  const checkout = { ...t.location, projectId: "prj_pay", path: "~/work/pay-gateway", branch: "main" };
  if (t.id === "t-pay") {
    if (kind === "scratch") return { ...t, location: { ...t.location, project: "临时目录", scratch: true, path: "", branch: "" } };
    const own = item();
    return { ...t, ...(kind === "task" && { parentThreadId: "t-berth" }), ...(own && { workspace: own }),
      location: own ? { ...checkout, path: "", branch: BRANCH } : checkout };
  }
  const sharers = Number(params.sharers ?? 0);
  if (params.second === "1" && t.id === "t-berth") {
    const other: WorkspaceView = {
      id: "t-berth", owner: "mac-mini", branch: "bosun/t-berth", baseCommit: "fedcba9876543210".padEnd(40, "0"),
      pinned: false, state: "active", cleanAt: null,
    };
    return { ...t, workspace: other, location: { ...t.location, projectId: "prj_berth", path: "", branch: "bosun/t-berth" } };
  }
  if (kind === "checkout" && t.location.machineId === "mac-mini" && index <= sharers) {
    return { ...t, location: checkout, ...(index === 1 && { badge: "running" as const }), ...(index === sharers && { archived: true }) };
  }
  return t;
}

mount(() => {
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const fake = new FakeDataSource({ connectDelayMs: 0, permissions });
  const sent = signal<string[]>([]);
  const origThreads = fake.threads.bind(fake);
  fake.threads = async () => {
    const list = await origThreads();
    let others = 0;
    return list.map(t => shape(t, t.id === "t-pay" ? 0 : t.location.machineId === "mac-mini" ? ++others : 0));
  };
  const origMachines = fake.machines.bind(fake);
  fake.machines = async () => (await origMachines()).map((m): Machine => m.id === "mac-mini"
    ? { ...m, worktreeWorkspace: true, workspaceCleanup: { after: "2h", bytes: 5 * 1024 * 1024 } } : m);
  const internals = fake as unknown as { get(id: string): { summary: ThreadSummary }; setSummary(t: { summary: ThreadSummary }, patch: Partial<ThreadSummary>): void };
  const republish = (action: WorkspaceAction) => {
    const thread = internals.get("t-pay");
    const current = thread.summary.workspace ?? item();
    if (!current) return;
    let next: WorkspaceView = current;
    if (action.action === "pin" || action.action === "unpin") next = { ...current, pinned: action.action === "pin", cleanAt: null };
    else if (params.after === "cleaned") next = { id: current.id, owner: current.owner, branch: current.branch, baseCommit: current.baseCommit, pinned: false, state: "cleaned", cleanAt: null, bytes: 0 };
    else if (params.after === "kept") next = { id: current.id, owner: current.owner, branch: current.branch, baseCommit: current.baseCommit, pinned: current.pinned, state: "kept", cleanAt: null };
    else return;
    setTimeout(() => internals.setSummary(thread, { workspace: next }), 50);
  };
  const commandActions: Partial<CommandActions> = {
    workspaceAction: async (machineId, action) => {
      sent.update(all => [...all, `action:${machineId}:${JSON.stringify(action)}`]);
      const answer = params.answer ?? "accept";
      if (answer !== "accept") throw new ProtocolError(answer, answer);
      republish(action);
    },
    workspaceCleanupSettings: async () => {},
  };
  const source: DataSource = Object.assign(fake, { commandActions: commandActions as CommandActions });
  const store = createStore(source);
  cleanup(() => store.dispose());
  void store.load().then(() => store.select("t-pay"));
  return (
    <View class="flex-1">
      <Each of={sent()}>{(line) => <Text testID="workspace-sent" class="text-xs text-description">{line()}</Text>}</Each>
      {params.phone === "1"
        ? <MobileShell store={store} projectSource={new FakeProjectSource()} />
        : <AppShell store={store} projectSource={new FakeProjectSource()} />}
    </View>
  );
});
