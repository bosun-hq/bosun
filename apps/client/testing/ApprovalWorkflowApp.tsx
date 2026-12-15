// Dedicated P1 real-scenario verification harness (审阅全部 7-long-command rc6 flow, collapsed subagent approvals,
// 允许更多 + 本线程不再询问 confirmation/error/cap, mode descriptions + mid-turn vs end-of-turn notices,
// and NewThread dirty repo -> 新工作树 default).
import { cleanup, host, keymap, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import type { CommandActions, NewThread } from "../src/commands/types";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { PermissionMode } from "../src/data/permissions";
import type { DataSource } from "../src/data/source";
import type { ApprovalItem, TimelineItem } from "../src/data/types";
import { createPicker } from "../src/projects/picker";
import { createStore } from "../src/store";
import { commandRenderTest, type LayoutRect } from "../src/ui/cards/commandRender";
import { dwell } from "../src/ui/cards/approvalChoices";
import { forgetGuards } from "../src/ui/decisionGuard";
import { Button } from "../src/ui/kit";
import { ModePicker } from "../src/ui/ModePicker";
import { createNewThreadState, NewThreadView } from "../src/ui/NewThread";
import { FakeDataSource } from "./fixtures/fake";
import { ProjectModelSource } from "./fixtures/projectModels";
import { FakeProjectSource } from "./fixtures/projects";

const params = host.params as Record<string, string | undefined>;
forgetGuards();

// Shorten dwell in workflow tests unless explicitly testing default 500ms rapid-click lock.
if (params.keepDwell !== "1") {
  dwell.confirmMs = 10;
  dwell.reviewMs = 10;
} else {
  dwell.confirmMs = 500;
  dwell.reviewMs = 500;
}

commandRenderTest.transformLines = undefined;
commandRenderTest.measure = undefined;
commandRenderTest.watchdogMs = params.watchdog ? Number(params.watchdog) : undefined;

if (params.fault === "unverified-row3") {
  commandRenderTest.measure = async ({ testID, role, view }) => {
    if (testID === "approval-review-command:sa-ap-3" && role === "text") {
      return { pagePosition: { x: 24, y: 80 }, bounds: { origin: { x: 0, y: 0 }, size: { width: 388, height: 0 } } };
    }
    return (view as { measure(): Promise<LayoutRect | null> }).measure();
  };
}

const LONG_CMD = (idx: number) =>
  `cd /Users/tester/workspace/berth && git diff --stat origin/main..HEAD -- apps/api/src/routes/service-${idx}.ts apps/web/src/components/Panel-${idx}.tsx && git log -n 5 --oneline -- apps/api/src/routes/service-${idx}.ts && echo review-end-marker-${idx}-0123456789abcdef`;

mount(() => {
  const scene = params.scene ?? "rc6-subagent7";
  const events = signal<string[]>([]);
  const log = (entry: string) => events.update((all) => [...all, entry]);

  if (scene === "dirty-worktree") {
    const projectList = [
      {
        id: "prj_dirty",
        machineId: "mac-mini",
        name: "bosun-dirty",
        path: "/Users/tester/Desktop/project/bosun",
        remote: "github.com/acme/bosun",
        branch: "rc7-p1",
        runtimes: ["Claude Code" as const, "Codex" as const],
        lastUsedAt: 200,
        dirty: true,
        uncommittedChanges: true,
      },
      {
        id: "prj_clean",
        machineId: "mac-mini",
        name: "bosun-clean",
        path: "/Users/tester/Desktop/project/clean-repo",
        remote: "github.com/acme/clean-repo",
        branch: "main",
        runtimes: ["Claude Code" as const, "Codex" as const],
        lastUsedAt: 100,
        dirty: false,
        uncommittedChanges: false,
      },
    ];
    const projectSource = { projects: async () => projectList };
    const baseSource = new ProjectModelSource({ connectDelayMs: 0 });
    const origDirtyMachines = baseSource.machines.bind(baseSource);
    baseSource.machines = async () => {
      const list = await origDirtyMachines();
      if (params.worktree === "0") {
        return list.map((m) => {
          const { worktreeWorkspace: _drop, ...rest } = m;
          return rest;
        });
      }
      return list.map((m) => m.id === "mac-mini" ? { ...m, worktreeWorkspace: true as const } : m);
    };
    const created = signal<string>("");
    const commandActions: Partial<CommandActions> = {
      startProjectThread: async (input: NewThread) => {
        created.set(JSON.stringify({ projectId: input.projectId, workspace: input.projectId !== null ? (input.workspace ?? "shared") : "shared" }));
        return { thread: "t-created", message: "accepted" };
      },
    };
    const source: DataSource = Object.assign(baseSource, { commandActions: commandActions as CommandActions });
    const store = createStore(source);
    const picker = createPicker(projectSource, () => store.machines());
    const state = createNewThreadState();
    cleanup(() => store.dispose());
    void store.load().then(async () => {
      await picker.load();
      picker.choose({ kind: "project", project: projectList[0]! });
    });
    return (
      <View class="flex-1 bg-background p-2">
        <Text testID="created-log" class="text-xs text-description">{created()}</Text>
        <View class="flex-row gap-2 pb-1">
          <Button testID="pick-dirty" label="选脏目录" compact onPress={() => picker.choose({ kind: "project", project: projectList[0]! })} />
          <Button testID="pick-clean" label="选干净目录" compact onPress={() => picker.choose({ kind: "project", project: projectList[1]! })} />
        </View>
        <NewThreadView store={store} picker={picker} state={state} />
      </View>
    );
  }

  const cap = (params.cap as PermissionMode | undefined) ?? "full_access";
  const permissions = createFakePermissions(["mac-mini", "dev-vm"]);
  if (cap !== "full_access") {
    const ALL: PermissionMode[] = ["read_only", "approval_required", "auto_edit", "full_access"];
    const modes = ALL.slice(0, ALL.indexOf(cap) + 1);
    permissions.setCaps("mac-mini", { modes, cap, scopes: ["once", "session", "project", "machine"], rules: true });
    permissions.setCaps("dev-vm", { modes, cap, scopes: ["once", "session", "project", "machine"], rules: true });
  }
  const origSetMode = permissions.setMode.bind(permissions);
  let mutateRequestOnMode: (() => void) | undefined;
  permissions.setMode = async (machine, thread, mode) => {
    log(`mode:${mode}`);
    if (params.failMode === "1") {
      throw Object.assign(new Error("daemon_refused_full_access"), { code: "busy" });
    }
    if (params.clampMode) {
      const clamped = params.clampMode as PermissionMode;
      await origSetMode(machine, thread, clamped);
      return clamped;
    }
    const applied = await origSetMode(machine, thread, mode);
    if (params.mutateOnMode === "1") mutateRequestOnMode?.();
    return applied;
  };

  const makeSubagentApproval = (idx: number, cmd: string): ApprovalItem & { subagent: string } => ({
    kind: "approval",
    id: `sa-ap-${idx}`,
    state: "pending",
    type: "command",
    command: cmd,
    cwd: "/Users/tester/workspace/berth",
    reason: "",
    who: "Claude Code · Mac mini",
    request: `req_sa_${idx}`,
    approvalBind: `bind_sa_${idx}`,
    scopes: [],
    offeredScopes: ["once"],
    rejectDecision: "decline",
    subagent: "sa-review",
  });

  const fixtureFor = (thread: string, items: TimelineItem[]): TimelineItem[] => {
    if (scene === "rc6-subagent7" && thread === "t-pay") {
      const approvals = Array.from({ length: 7 }, (_, i) => makeSubagentApproval(i + 1, LONG_CMD(i + 1)));
      const excludedPermissions: ApprovalItem = {
        kind: "approval",
        id: "excl-perm",
        state: "pending",
        recordType: "permissions",
        command: "授予目录写入权限",
        cwd: "/Users/tester/workspace/berth",
        reason: "",
        who: "Claude Code · Mac mini",
        request: "req_excl_perm",
        approvalBind: "bind_excl_perm",
        scopes: [],
        offeredScopes: ["once"],
        rejectDecision: "decline",
      };
      const excludedDispatch: ApprovalItem = {
        kind: "approval",
        id: "excl-dispatch",
        state: "pending",
        type: "tool",
        recordType: "tool",
        recordTool: "spawn_task",
        command: "委派任务到 dev-vm",
        cwd: ".",
        reason: "",
        who: "Claude Code · Mac mini",
        request: "req_excl_dispatch",
        approvalBind: "bind_excl_dispatch",
        scopes: [],
        offeredScopes: ["once"],
        rejectDecision: "decline",
        tool: { server: "bosun", name: "spawn_task", writes: true, scopeNote: "仅此一次", args: [] },
      };
      return [
        { kind: "user", id: "u-1", md: "/code-review", at: "16:20" },
        {
          kind: "subagent",
          id: "sa-review",
          state: "running",
          title: "Code review checks (berth)",
          body: "Inspecting 7 service diffs in parallel",
          runtime: "Claude Code",
          prompt: "Run /code-review checks on berth",
          startedAt: Date.UTC(2026, 10, 25, 16, 20),
        },
        ...approvals,
        excludedPermissions,
        excludedDispatch,
      ];
    }

    if (scene === "full-access-flow" && thread === "t-pay") {
      return [
        { kind: "user", id: "u-fa", md: "run build check", at: "16:20" },
        {
          kind: "approval",
          id: "fa-ap-1",
          state: "pending",
          type: "command",
          command: "git status",
          cwd: "/Users/tester",
          reason: "",
          who: "Claude Code · Mac mini",
          request: "req_fa_1",
          approvalBind: "bind_fa_1",
          scopes: ["session"],
          offeredScopes: ["once", "session", "project", "machine"],
          rejectDecision: "decline",
        },
      ];
    }

    if (scene === "multifile-review" && thread === "t-pay") {
      const makeChange = (file: string, index: number) => ({
        index,
        hash: `hash_${file}`,
        timestamp: 1,
        run: "run_mf",
        snippet: false,
        patch: `@@ -1 +1 @@\n-old\n+new-${file}\n`,
        diff: {
          file,
          header: "@@ -1 +1 @@",
          lines: [
            { type: "del" as const, text: "old", oldLine: 1 },
            { type: "add" as const, text: `new-${file}`, newLine: 1 },
          ],
        },
      });
      const multiDiffs = [makeChange("src/a.ts", 0), makeChange("src/b.ts", 1), makeChange("src/c.ts", 2)];
      return [
        { kind: "user", id: "u-mf", md: "apply patches", at: "16:20" },
        {
          kind: "approval",
          id: "fc-multi",
          state: "pending",
          type: "file_change",
          recordType: "file_change",
          command: "修改 3 个文件",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Mac mini",
          request: "req_fc_multi",
          approvalBind: "bind_fc_multi",
          changeCount: 3,
          fileChanges: [
            { path: "src/a.ts", additions: 1, deletions: 1 },
            { path: "src/b.ts", additions: 1, deletions: 1 },
            { path: "src/c.ts", additions: 1, deletions: 1 },
          ],
          diffs: multiDiffs,
          diff: multiDiffs[0]!.diff,
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
        },
        {
          kind: "approval",
          id: "fc-partial",
          state: "pending",
          type: "file_change",
          recordType: "file_change",
          command: "修改 3 个文件",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Mac mini",
          request: "req_fc_partial",
          approvalBind: "bind_fc_partial",
          changeCount: 3,
          fileChanges: [
            { path: "src/x.ts", additions: 1, deletions: 1 },
            { path: "src/y.ts", additions: 50, deletions: 0 },
            { path: "src/z.ts", additions: 50, deletions: 0 },
          ],
          diffs: [makeChange("src/x.ts", 0)],
          diff: makeChange("src/x.ts", 0).diff,
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
        },
        {
          kind: "approval",
          id: "fc-nodiff",
          state: "pending",
          type: "file_change",
          recordType: "file_change",
          command: "修改文件（无可显示改动）",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Mac mini",
          request: "req_fc_nodiff",
          approvalBind: "bind_fc_nodiff",
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
        },
      ];
    }

    if (scene === "ineligible-subagent2" && thread === "t-pay") {
      const makePerm = (idx: number): ApprovalItem & { subagent: string } => ({
        kind: "approval",
        id: `sa-perm-${idx}`,
        state: "pending",
        recordType: "permissions",
        command: `授予目录写入权限 #${idx}`,
        cwd: "/Users/tester/workspace/berth",
        reason: "",
        who: "Claude Code · Mac mini",
        request: `req_perm_${idx}`,
        approvalBind: `bind_perm_${idx}`,
        scopes: [],
        offeredScopes: ["once"],
        rejectDecision: "decline",
        subagent: "sa-perm",
      });
      return [
        { kind: "user", id: "u-perm", md: "check perms", at: "16:20" },
        {
          kind: "subagent",
          id: "sa-perm",
          state: "running",
          title: "Permissions subagent",
          body: "Requesting directory permissions",
          runtime: "Claude Code",
          startedAt: Date.UTC(2026, 10, 25, 16, 20),
        },
        makePerm(1),
        makePerm(2),
      ];
    }

    if (scene === "mode-codex-pending" && thread === "t-sync") {
      return [
        { kind: "user", id: "u-mx", md: "sync check", at: "16:20" },
        {
          kind: "approval",
          id: "mx-ap-1",
          state: "pending",
          type: "command",
          command: "git status",
          cwd: ".",
          reason: "",
          who: params.deferred === "1" ? "LegacyRuntime · dev-vm" : "Codex · dev-vm",
          request: "req_mx_1",
          approvalBind: "bind_mx_1",
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
        },
      ];
    }

    return items;
  };

  const source = new FakeDataSource({
    connectDelayMs: 0,
    permissions,
    timelineFixture: fixtureFor,
  });

  if (scene === "mode-codex-pending" && params.deferred === "1") {
    const fake = source as unknown as {
      get: (id: string) => { summary: { location: { runtime: string } } };
    };
    const sync = fake.get("t-sync");
    sync.summary = { ...sync.summary, location: { ...sync.summary.location, runtime: "LegacyRuntime" } };
  }

  // Override machines & thread location for home-dir + dirty git testing on full-access-flow.
  const origMachines = source.machines.bind(source);
  source.machines = async () => {
    const list = await origMachines();
    return list.map((m) => m.id === "mac-mini" ? { ...m, homeDirectory: "/Users/tester", worktreeWorkspace: true as const } : m);
  };
  if (scene === "full-access-flow") {
    const origThreads = source.threads.bind(source);
    source.threads = async () => {
      const list = await origThreads();
      return list.map((t) => t.id === "t-pay" ? {
        ...t,
        location: { ...t.location, path: "/Users/tester", project: "home" },
        workspace: {
          id: "ws_1", owner: "mac-mini", branch: "main", baseCommit: "abc", pinned: false, state: "active", cleanAt: null,
          head: "abc", statusSummary: { modified: 3, untracked: 1 }, discardBind: "b", discardExpiresAt: 0,
        },
      } : t);
    };
  }

  const origApprove = source.approve.bind(source);
  source.approve = async (thread, itemId, decision, options) => {
    log(`approve:${itemId}:${decision}:${options?.scope ?? "once"}:${options?.expectedBinding?.bind ?? ""}`);
    if (params.failApprove === "1") {
      throw new Error("network_down");
    }
    return origApprove(thread, itemId, decision, options);
  };

  mutateRequestOnMode = () => {
    const fake = source as unknown as {
      get: (id: string) => { items: TimelineItem[] };
      emit: (event: unknown) => void;
    };
    const thread = fake.get("t-pay");
    const target = thread.items.find((i): i is ApprovalItem => i.kind === "approval" && i.id === "fa-ap-1");
    if (target) {
      target.approvalBind = "bind_fa_mutated";
      fake.emit({ type: "item", thread: "t-pay", item: { ...target } });
    }
  };

  const store = createStore(source);
  cleanup(() => store.dispose());
  const targetThread = scene === "mode-codex-pending" ? "t-sync" : "t-pay";
  void store.load().then(() => store.select(targetThread));

  if (scene === "mode-codex-pending" && params.withCard !== "true") {
    return (
      <View class="flex-1 gap-3 bg-background p-4">
        <Text testID="event-log" class="text-xs text-description">{events().join(" | ")}</Text>
        <ModePicker store={store} />
      </View>
    );
  }

  const injectEighth = () => {
    const eighth = makeSubagentApproval(8, LONG_CMD(8));
    const fake = source as unknown as {
      get: (id: string) => unknown;
      push: (t: unknown, item: TimelineItem) => void;
    };
    fake.push(fake.get("t-pay"), eighth);
  };
  keymap.bind({ f9: injectEighth }, { when: "always" });

  return (
    <View class="flex-1">
      <View class="flex-row items-center gap-2 border-b border-hairline bg-surface px-3 py-1">
        <Text testID="event-log" class="min-w-0 flex-1 truncate text-xs text-description">{events().join(" | ")}</Text>
        <Button testID="probe-inject-8th" label="注入第8条" compact onPress={injectEighth} />
      </View>
      <AppShell store={store} projectSource={new FakeProjectSource()} />
    </View>
  );
});
