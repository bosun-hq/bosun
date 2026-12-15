// Dedicated P0 verification harness (fail-closed verified render, fallback, unified main/split subagent approvals,
// rapid-click cooldown, narrow header truncation, multiline newline restoration, and mobile compact/subtask cards).
import { host, mount, Scroll, signal, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import { visibleApprovalText } from "../src/data/approval-display";
import { timelineItem } from "../src/data/record-view";
import type { ApprovalItem, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { ApprovalCard } from "../src/ui/cards/ApprovalCard";
import { commandRenderTest } from "../src/ui/cards/commandRender";
import { planRenderTest } from "../src/ui/cards/planRender";
import { forgetGuards } from "../src/ui/decisionGuard";
import { mobileCard } from "../src/ui/mobile/cards/registry";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const params = host.params as Record<string, string | undefined>;
forgetGuards();

const CMD_335 =
  "cd /Users/tester/workspace/berth && git diff --stat origin/main..HEAD -- apps/api/src/routes/deploy.ts apps/api/src/services/release.ts apps/web/src/components/DeployPanel.tsx && git log -n 5 --oneline -- apps/api/src/routes/deploy.ts apps/api/src/services/release.ts && git show --stat HEAD -- packages/protocol/src/approval.ts packages/protocol/src/command.ts apps/bosund/src/adapters/codex/index.ts apps/bosund/src/adapters/claude/index.ts && echo review-target-end-marker-0123456789abcdefghijklmnopqrstuvwxyz-ok";

const CMD_40_LINES = Array.from({ length: 40 }, (_, i) =>
  `echo "step-${String(i + 1).padStart(2, "0")}: checking berth release manifest and verifying rollout signature"`,
).join("\n");

const RAW_MULTILINE =
  "cd /Users/tester/workspace/berth\ngit status --short\ngit diff --stat origin/main..HEAD\ngit log -n 3 --oneline\nbun run typecheck\nbun test tests/client-approval/\nprintf '%s\\n' '\\u{a}'\necho 'multiline-tail-marker'";

const buildLegacyMultilineApproval = (id: string): ApprovalItem => {
  const record: RecordBody = {
    item: id,
    ts: Date.UTC(2026, 10, 25, 16, 20),
    kind: "approval_request",
    status: "waiting",
    data: {
      request: `req_${id}`,
      type: "command",
      actionKind: "command",
      command: { shell: visibleApprovalText(RAW_MULTILINE) },
      action: { command: { shell: RAW_MULTILINE }, cwd: "/Users/tester/workspace/berth" },
      cwd: ".",
      choices: ["approve_once", "decline"],
      scope: ["once"],
      bind: `bind_${id}`,
    },
  };
  const item = timelineItem(record, { writer: "Demo Mac mini", runtime: "Claude Code" });
  if (!item || item.kind !== "approval") throw new Error("Failed to project legacy approval record");
  return { ...item, who: "Claude Code · Demo Mac mini" };
};

// Optional fault injection for fail-closed verification tests.
commandRenderTest.transformLines = undefined;
commandRenderTest.measure = undefined;
commandRenderTest.watchdogMs = params.watchdog ? Number(params.watchdog) : undefined;
planRenderTest.measure = undefined;
planRenderTest.watchdogMs = params.watchdog ? Number(params.watchdog) : undefined;

if (params.fault === "single-blank") {
  // Single <Text> reports blank lines; fallback line-split mode should automatically recover and unlock.
  commandRenderTest.transformLines = ({ mode, lines }) => (mode === "single" ? [] : lines);
} else if (params.fault === "zero-text-height") {
  // Exact rc6 blank-box signature: container measures 408x124 while text view measures height 0 in every mode.
  commandRenderTest.measure = async ({ role }) => ({
    pagePosition: { x: 24, y: 80 },
    bounds: { origin: { x: 0, y: 0 }, size: role === "container" ? { width: 408, height: 124 } : { width: 388, height: 0 } },
  });
} else if (params.fault === "clipped-height") {
  // Container and text view clamped shorter than laid-out lines (simulates max-h clipping).
  commandRenderTest.measure = async () => ({
    pagePosition: { x: 24, y: 80 },
    bounds: { origin: { x: 0, y: 0 }, size: { width: 388, height: 12 } },
  });
} else if (params.fault === "plan-md-blank") {
  // SafeMarkdown host measures height 0 (blank markdown inside padded px-3.5 py-3 box);
  // VerifiedPlanBody must fall back to verified plain-text ApprovalCommand.
  planRenderTest.measure = async ({ role }) => ({
    pagePosition: { x: 24, y: 80 },
    bounds: { origin: { x: 0, y: 0 }, size: role === "container" ? { width: 380, height: 24 } : { width: 360, height: 0 } },
  });
} else if (params.fault === "plan-double-blank") {
  // Both SafeMarkdown AND plain-text fallback measure height 0: 开始执行 MUST stay locked!
  planRenderTest.measure = async ({ role }) => ({
    pagePosition: { x: 24, y: 80 },
    bounds: { origin: { x: 0, y: 0 }, size: role === "container" ? { width: 380, height: 24 } : { width: 360, height: 0 } },
  });
  commandRenderTest.measure = async ({ role }) => ({
    pagePosition: { x: 24, y: 80 },
    bounds: { origin: { x: 0, y: 0 }, size: role === "container" ? { width: 380, height: 24 } : { width: 360, height: 0 } },
  });
}

mount(() => {
  const scene = params.scene ?? "subagent7";
  const makeSubagentApproval = (idx: number, cmd: string): ApprovalItem & { subagent: string } => ({
    kind: "approval",
    id: `sa-ap-${idx}`,
    state: "pending",
    type: "command",
    command: cmd,
    cwd: "/Users/tester/workspace/berth",
    reason: "",
    who: "Claude Code · Demo Mac mini",
    request: `req_sa_${idx}`,
    approvalBind: `bind_sa_${idx}`,
    scopes: [],
    offeredScopes: ["once"],
    rejectDecision: "decline",
    subagent: "sa-review",
  });

  const fixtureFor = (thread: string, items: TimelineItem[]): TimelineItem[] => {
    if (thread !== "t-pay") return items;
    if (scene === "session-patch") {
      return [timelineItem({
        item: "p0-patch", ts: 1, kind: "approval_request", status: "waiting",
        native: { provider: "codex", thread: "thread-fixture", item: "patch-fixture" },
        data: {
          request: "req_patch", bind: "bind_patch", type: "file_change", action: { grantRoot: params.root ?? null },
          changes: [{ path: "src/page.ts", kind: "update", diff: "@@ -1 +1 @@\n-before\n+after\n" }],
          choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session"],
        },
      })!];
    }
    if (scene === "subagent7") {
      const approvals = Array.from({ length: 7 }, (_, i) =>
        makeSubagentApproval(i + 1, i === 2 ? CMD_40_LINES : `${CMD_335} #${i + 1}`),
      );
      return [
        { kind: "user", id: "p0-u1", md: "/code-review", at: "16:20" },
        {
          kind: "subagent",
          id: "sa-review",
          state: "running",
          title: "Code review checks (berth)",
          body: "Inspecting diffs and commit history across berth services",
          runtime: "Claude Code",
          prompt: "Run /code-review checks on berth",
          startedAt: Date.UTC(2026, 10, 25, 16, 20),
        },
        ...approvals,
      ];
    }
    if (scene === "single-long") {
      return [
        { kind: "user", id: "p0-u1", md: "check deploy diff", at: "16:20" },
        {
          kind: "approval",
          id: "p0-long",
          state: "pending",
          type: "command",
          command: CMD_335,
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Demo Mac mini",
          request: "req_p0_long",
          approvalBind: "bind_p0_long",
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
        },
      ];
    }
    if (scene === "short") {
      return [
        { kind: "user", id: "p0-u1", md: "status", at: "16:20" },
        {
          kind: "approval",
          id: "p0-short",
          state: "pending",
          type: "command",
          command: "git status --short",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Demo Mac mini",
          request: "req_p0_short",
          approvalBind: "bind_p0_short",
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
        },
      ];
    }
    if (scene === "multiline") {
      return [
        { kind: "user", id: "p0-u1", md: "run multiline check", at: "16:20" },
        buildLegacyMultilineApproval("p0-multi"),
      ];
    }
    if (scene === "rapid-two") {
      return [
        { kind: "user", id: "p0-u1", md: "run checks", at: "16:20" },
        {
          kind: "subagent",
          id: "sa-rapid",
          state: "running",
          title: "Parallel checks",
          body: "Running quick checks",
          runtime: "Claude Code",
          startedAt: Date.UTC(2026, 10, 25, 16, 20),
        },
        {
          kind: "approval",
          id: "rapid-1",
          state: "pending",
          type: "command",
          command: "git status",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Demo Mac mini",
          request: "req_rapid_1",
          approvalBind: "bind_rapid_1",
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
          subagent: "sa-rapid",
        },
        {
          kind: "approval",
          id: "rapid-2",
          state: "pending",
          type: "command",
          command: "git branch --show-current",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Demo Mac mini",
          request: "req_rapid_2",
          approvalBind: "bind_rapid_2",
          scopes: [],
          offeredScopes: ["once"],
          rejectDecision: "decline",
          subagent: "sa-rapid",
        },
      ];
    }
    if (scene === "mobile-compact") {
      return [
        {
          kind: "subagent",
          id: "sa-mobile",
          state: "running",
          title: "Code review checks",
          body: "Reviewing diff",
          runtime: "Claude Code",
        },
        {
          ...makeSubagentApproval(1, CMD_335),
          id: "m-sa-ap1",
          subagent: "sa-mobile",
        },
        {
          kind: "subtask",
          id: "m-st-long",
          machineId: "dev-vm",
          target: "dev-vm · Codex · berth",
          title: "Run long command in subtask",
          state: "waiting_approval",
          body: "",
          command: CMD_335,
          reason: "Inspect berth diff",
        },
      ];
    }
    if (scene === "mobile-compact-remember") {
      return [
        {
          kind: "subagent",
          id: "sa-mobile-rem",
          state: "running",
          title: "Remember scope check",
          body: "Running status check",
          runtime: "Codex",
        },
        {
          ...makeSubagentApproval(1, "git status"),
          id: "m-sa-rem1",
          subagent: "sa-mobile-rem",
          scopes: ["session"],
          offeredScopes: ["once", "session", "project"],
          target: { kind: "command", command: "git status" },
        },
      ];
    }
    if (scene === "plan-blank") {
      return [
        {
          kind: "plan_review",
          id: "p0-plan",
          machine: "mac-mini",
          runtime: "Claude Code",
          markdown: "## Rollout Plan\n\n1. Verify staging build.\n2. Promote canary.",
          modes: ["需审批", "自动编辑"],
          currentMode: "需审批",
          state: "waiting",
          decisionBinding: { request: "req_plan_p0", bind: "bind_plan_p0" },
        },
      ];
    }
    if (scene === "resize-clamp") {
      return [
        { kind: "user", id: "p0-u1", md: "check resize", at: "16:20" },
        {
          kind: "approval",
          id: "p0-resize",
          state: "pending",
          type: "command",
          // Under 240 chars (not statically folded), fits in <= 3 lines at wide width,
          // wraps past 3 lines and clamps when narrowed to 260pt.
          command: "git diff --stat origin/main..HEAD -- apps/client/src/ui/cards/ApprovalCommand.tsx apps/client/src/ui/cards/commandRender.ts && echo done-resize-marker",
          cwd: "/Users/tester/workspace/berth",
          reason: "",
          who: "Claude Code · Demo Mac mini",
          request: "req_p0_resize",
          approvalBind: "bind_p0_resize",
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
    timelineFixture: fixtureFor,
  });
  const store = createStore(source);
  void store.load().then(() => store.select("t-pay"));

  if (params.phone === "1") {
    const cards = () => store.displayItems().filter((item) =>
      item.kind === "subagent" || item.kind === "subtask" || item.kind === "approval" || item.kind === "plan_review");
    return (
      <Scroll testID="p0-mobile-list" class="flex-1 bg-background" contentClass="gap-3 p-4">
        <Each of={cards()} key={(item) => item.id}>
          {(item) => mobileCard(store, item(), { openThread: () => {} })}
        </Each>
      </Scroll>
    );
  }

  if (scene === "resize-clamp") {
    const narrow = signal(false);
    const resizeItem = () => store.displayItems().find((i): i is ApprovalItem => i.kind === "approval" && i.id === "p0-resize");
    const triggerNarrow = () => {
      // Simulate the narrow-width clamped layout: if stale pre-resize metrics were reused,
      // ApprovalCommand would falsely unlock 批准一次 at the narrowed width.
      commandRenderTest.transformLines = ({ mode }) => {
        if (mode === "single") {
          return [
            { text: "git diff --stat origin/main..HEAD --", bounds: { origin: { x: 0, y: 0 }, size: { width: 180, height: 18 } } },
            { text: "apps/client/src/ui/cards/ApprovalCommand.tsx", bounds: { origin: { x: 0, y: 18 }, size: { width: 180, height: 18 } } },
            { text: "apps/client/src/ui/cards/commandRender.t…", bounds: { origin: { x: 0, y: 36 }, size: { width: 180, height: 18 } } },
          ];
        }
        return [
          { text: "git diff --stat truncated…", bounds: { origin: { x: 0, y: 0 }, size: { width: 180, height: 18 } } },
        ];
      };
      narrow.set(true);
    };
    return (
      <View class="flex-1 gap-2 bg-background p-4">
        <View role="button" testID="probe-narrow" onPress={triggerNarrow} class="self-start rounded bg-fill px-2 py-1">
          <View style={{ width: 60, height: 24 }} />
        </View>
        <View style={{ width: narrow() ? 220 : 680 }}>
          <If when={resizeItem()}>
            {(item) => <ApprovalCard item={item} store={store} />}
          </If>
        </View>
      </View>
    );
  }

  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={new FakeProjectSource()} />
    </View>
  );
});
