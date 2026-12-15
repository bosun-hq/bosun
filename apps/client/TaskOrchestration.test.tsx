// Milestone 3 Multi-Machine Task Orchestration UI & Desktop Incoming Tasks Inbox tests.
// Covers:
//   - buildOrchestrationPrompt / orchestratableMachines / availableRuntimesForMachine pure helpers
//   - TaskBoard header "编排任务", live "待接单请求" banner approval, cross-machine route pill & runtime logo
//   - OrchestrationMap header "编排任务" trigger & tile machine name badges
//   - TaskOrchestrator multi-machine builder (defaults, add/remove workers, peers auto-ON, submit via startProjectThread, single-machine & blocked states)
//   - Desktop Settings MachinePage "收到的跨机任务" inbox + MachineIntake "信任同账号机器（一键自动接单）" toggle
// Headless: `bunx nsh test TaskOrchestration.test.tsx`
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import type { Project } from "./src/data/projects";
import type { Machine } from "./src/data/types";
import {
  availableRuntimesForMachine,
  buildOrchestrationPrompt,
  orchestratableMachines,
} from "./src/ui/TaskOrchestrator";

const openTasks = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/TaskOrchestrationApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 1200,
    clock: {},
    host: { params },
  });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor(params.map === "1" ? "id:task-map-view" : "id:task-board");
  return app;
};

const openSettings = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/TaskOrchestrationApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 1200,
    clock: {},
    host: { params: { view: "settings", ...params } },
  });
  await app.waitFor("id:settings-machine-page");
  return app;
};

const readTextByPrefix = (app: App, prefix: string) =>
  app.texts().flatMap((t) => t.split("\n")).filter((line) => line.startsWith(prefix));

// ---- Pure helper unit tests -------------------------------------------------------------------------------------------

test("buildOrchestrationPrompt emits spawn_tasks with exact targets, projects, runtimes and peers when 2+ workers enabled", () => {
  const prompt = buildOrchestrationPrompt({
    goal: "并行改造后端接口与前端视图并完成联调",
    lead: {
      machineId: "mac-mini",
      machineName: "Mac mini",
      runtimeId: "claude",
      runtimeLabel: "Claude Code",
      projectId: "prj_web",
      projectName: "bosun-web",
    },
    workers: [
      {
        machineId: "dev-vm",
        machineName: "dev-vm",
        runtimeId: "codex",
        runtimeLabel: "Codex",
        projectId: "prj_api",
        projectName: "bosun-api",
        prompt: "实现分页查询 API 并补齐单测",
      },
      {
        machineId: "mac-mini",
        machineName: "Mac mini",
        runtimeId: "claude",
        runtimeLabel: "Claude Code",
        projectId: "prj_web",
        projectName: "bosun-web",
        prompt: "对接分页接口并更新列表 UI",
      },
    ],
    peersEnabled: true,
  });

  const lead = prompt.split("\n").find(line => line.includes("主控 Agent"));
  expect(lead).toContain("Mac mini · 项目 bosun-web · 运行时 Claude Code");
  expect(lead).not.toContain("mac-mini");
  expect(lead).not.toContain("prj_web");
  expect(prompt.startsWith("跨机编排：并行改造后端接口与前端视图并完成联调")).toBe(true);
  expect(prompt).toContain("`spawn_tasks`");
  expect(prompt).toContain("clientKey: `worker_1`");
  expect(prompt).toContain("clientKey: `worker_2`");
  expect(prompt).toContain("dev-vm (target: `dev-vm`)");
  expect(prompt).toContain("bosun-api (project: `prj_api`)");
  expect(prompt).toContain("Codex (runtime: `codex`)");
  expect(prompt).toContain("Mac mini (target: `mac-mini`)");
  expect(prompt).toContain("bosun-web (project: `prj_web`)");
  expect(prompt).toContain("Claude Code (runtime: `claude`)");
  expect(prompt).toContain("互联协作 peers: [`worker_2`]");
  expect(prompt).toContain("互联协作 peers: [`worker_1`]");
  expect(prompt).toContain("实现分页查询 API 并补齐单测");
  expect(prompt).toContain("对接分页接口并更新列表 UI");
});

test("buildOrchestrationPrompt omits peers when disabled and uses spawn_task for single worker", () => {
  const noPeers = buildOrchestrationPrompt({
    goal: "双机独立核查",
    lead: {
      machineId: "mac-mini",
      machineName: "Mac mini",
      runtimeId: "claude",
      runtimeLabel: "Claude Code",
      projectId: "prj_web",
      projectName: "bosun-web",
    },
    workers: [
      { machineId: "dev-vm", machineName: "dev-vm", runtimeId: "codex", runtimeLabel: "Codex", projectId: "prj_api", projectName: "bosun-api", prompt: "跑后端回归" },
      { machineId: "mac-mini", machineName: "Mac mini", runtimeId: "claude", runtimeLabel: "Claude Code", projectId: "prj_web", projectName: "bosun-web", prompt: "跑前端回归" },
    ],
    peersEnabled: false,
  });
  expect(noPeers).toContain("`spawn_tasks`");
  expect(noPeers).not.toContain("互联协作 peers:");

  const single = buildOrchestrationPrompt({
    goal: "单子任务跨机审计",
    lead: {
      machineId: "mac-mini",
      machineName: "Mac mini",
      runtimeId: "claude",
      runtimeLabel: "Claude Code",
      projectId: "prj_web",
      projectName: "bosun-web",
    },
    workers: [
      { machineId: "dev-vm", machineName: "dev-vm", runtimeId: "codex", runtimeLabel: "Codex", projectId: "prj_api", projectName: "bosun-api", prompt: "检查数据库迁移脚本" },
    ],
    peersEnabled: true,
  });
  expect(single).toContain("`spawn_task`");
  expect(single).not.toContain("互联协作 peers:");
});

test("orchestratableMachines and availableRuntimesForMachine filter online machines with projects and runnable runtimes", () => {
  const machines: Machine[] = [
    {
      id: "m1", name: "Mini", online: true, lastSeen: "刚刚",
      runtimes: [
        { id: "claude", version: "2.1.330", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
        { id: "codex", version: "0.174.0", login: "logged_out", healthy: true, accountCount: 0, limits: [] },
      ],
    },
    { id: "m2", name: "Offline", online: false, lastSeen: "1h ago" },
    { id: "m3", name: "Unknown", online: true, presenceUnknown: true, lastSeen: "" },
    { id: "m4", name: "NoProjects", online: true, lastSeen: "刚刚" },
  ];
  const projects: Project[] = [
    { id: "p1", name: "web", machineId: "m1", remote: null, branch: null, lastUsedAt: null, runtimes: ["Claude Code"] },
    { id: "p2", name: "off", machineId: "m2", remote: null, branch: null, lastUsedAt: null, runtimes: [] },
  ];
  expect(orchestratableMachines(machines, projects).map((m) => m.id)).toEqual(["m1"]);
  expect(availableRuntimesForMachine(machines[0], projects[0]).map((r) => r.id)).toEqual(["claude"]);
});

// ---- TaskBoard & OrchestrationMap live orchestration visibility -------------------------------------------------------

test("TaskBoard shows 编排任务 button, live 待接单请求 banner approval, and cross-machine route + runtime logo on rows", async () => {
  const app = await openTasks();
  await app.waitFor("id:task-board-orchestrate");
  expect(app.enabled("id:task-board-orchestrate")).toBe(true);

  // Enhanced task row: cross-machine route badge + runtime logo.
  expect(app.shows("id:task-route:t-pay:tsk_sync >> text:Mac mini → dev-vm")).toBe(true);
  expect(app.shows("id:task-runtime-logo:t-pay:tsk_sync")).toBe(true);

  // Live pending incoming requests banner right at the top of 任务 view.
  expect(app.shows("id:task-board-incoming-banner")).toBe(true);
  expect(app.shows("id:task-board-incoming-count >> text:1")).toBe(true);
  expect(app.shows("id:task-board-incoming-item:dev-vm:tsk_far.a1 >> text:MacBook Pro → dev-vm")).toBe(true);
  // Wait for decision guard dwell, then approve directly inside the banner.
  await app.wait(1000);
  await app.press("id:task-board-incoming-accept:dev-vm:tsk_far.a1");
  await app.waitUntil(() => readTextByPrefix(app, "decide ").includes("decide accept req_far false"));
  await app.waitFor("id:task-board-incoming-banner", { state: "gone" });
});

test("TaskBoard disables 编排任务 when read-only, offline, or without registered projects", async () => {
  const readOnly = await openTasks({ readonly: "1", no_inbox: "1" });
  expect(readOnly.enabled("id:task-board-orchestrate")).toBe(false);
  readOnly.dispose();

  const noProjects = await openTasks({ empty_projects: "1", no_inbox: "1" });
  expect(noProjects.enabled("id:task-board-orchestrate")).toBe(false);
  noProjects.dispose();

  const live = await openTasks({ no_inbox: "1" });
  expect(live.enabled("id:task-board-orchestrate")).toBe(true);
  await live.press("id:go-offline");
  await live.waitFor("id:task-board-offline");
  expect(live.enabled("id:task-board-orchestrate")).toBe(false);
  live.dispose();
});

test("OrchestrationMap exposes 编排任务 trigger and machine name badges on tiles", async () => {
  const app = await openTasks({ map: "1", no_inbox: "1" });
  await app.waitFor("id:task-map-orchestrate");
  expect(app.enabled("id:task-map-orchestrate")).toBe(true);

  // Machine name badges on lead and task tiles.
  expect(app.shows("id:task-map-node-machine:lead:t-pay >> text:Mac mini")).toBe(true);
  expect(app.shows("id:task-map-node-machine:t-pay:tsk_sync >> text:dev-vm")).toBe(true);

  // Clicking 编排任务 from 编排图 opens TaskOrchestrator modal.
  await app.press("id:task-map-orchestrate");
  await app.waitFor("id:task-orchestrator-modal");
  await app.press("id:orchestrator-cancel");
  await app.waitFor("id:task-orchestrator-modal", { state: "gone" });
});

// ---- TaskOrchestrator multi-machine builder ---------------------------------------------------------------------------

test("TaskOrchestrator defaults worker to a different online machine, manages 1..4 workers + peers, and starts verified lead thread", async () => {
  const app = await openTasks({ no_inbox: "1" });
  await app.press("id:task-board-orchestrate");
  await app.waitFor("id:task-orchestrator-modal");

  // Lead defaults to Mac mini; worker 0 automatically defaults to dev-vm (different online machine).
  expect(app.shows("id:orchestrator-lead-machine >> text:Mac mini")).toBe(true);
  expect(app.shows("id:orchestrator-worker-machine:0 >> text:dev-vm")).toBe(true);
  expect(app.shows("id:orchestrator-worker-count >> text:1/4")).toBe(true);
  // Peers toggle is disabled with 1 worker; submit is disabled until goal and prompts are filled.
  expect(app.enabled("id:orchestrator-peers-toggle")).toBe(false);
  expect(app.enabled("id:orchestrator-start")).toBe(false);

  // Add a 2nd worker -> rotates across machines (Mac mini) and peers auto-enables!
  await app.press("id:orchestrator-add-worker");
  await app.waitFor("id:orchestrator-worker:1");
  expect(app.shows("id:orchestrator-worker-machine:1 >> text:Mac mini")).toBe(true);
  expect(app.shows("id:orchestrator-worker-count >> text:2/4")).toBe(true);
  expect(app.enabled("id:orchestrator-peers-toggle")).toBe(true);
  expect(app.texts().join("\n")).toContain("已开启：各子任务可通过 peers 相互同步中间结果与约定。");

  // Can add up to 4 workers (disabling add button at 4/4) and remove back down to 2.
  await app.press("id:orchestrator-add-worker");
  await app.press("id:orchestrator-add-worker");
  await app.waitFor("id:orchestrator-worker:3");
  expect(app.shows("id:orchestrator-worker-count >> text:4/4")).toBe(true);
  expect(app.enabled("id:orchestrator-add-worker")).toBe(false);
  await app.press("id:orchestrator-worker-remove:3");
  await app.press("id:orchestrator-worker-remove:2");
  await app.waitFor("id:orchestrator-worker:2", { state: "gone" });
  expect(app.shows("id:orchestrator-worker-count >> text:2/4")).toBe(true);

  // Fill goal and both worker prompts, then submit.
  await app.type("id:orchestrator-goal", "跨机联调账号同步与状态展示");
  await app.type("id:orchestrator-worker-prompt:0", "在 dev-vm 检查服务端同步接口与测试");
  await app.type("id:orchestrator-worker-prompt:1", "在 Mac mini 更新桌面端界面并验证");
  expect(app.enabled("id:orchestrator-start")).toBe(true);

  await app.press("id:orchestrator-start");
  await app.waitFor("id:task-orchestrator-modal", { state: "gone" });
  await app.waitUntil(() => readTextByPrefix(app, "start ").includes("start mac-mini claude prj_web"));
  await app.waitFor("text:thread:t-orch-1");

  const payloadRaw = app.texts().find((text) => text.startsWith("{\"input\":"));
  expect(payloadRaw).toBeTruthy();
  const payload = JSON.parse(payloadRaw!) as { input: { machineId: string; runtime: string; projectId: string; workspace: string }; text: string };
  expect(payload.input).toMatchObject({ machineId: "mac-mini", runtime: "claude", projectId: "prj_web", workspace: "shared" });
  expect(payload.text).toContain("跨机编排：跨机联调账号同步与状态展示");
  expect(payload.text).toContain("`spawn_tasks`");
  expect(payload.text).toContain("dev-vm (target: `dev-vm`)");
  expect(payload.text).toContain("bosun-api (project: `prj_api`)");
  expect(payload.text).toContain("Mac mini (target: `mac-mini`)");
  expect(payload.text).toContain("bosun-web (project: `prj_web`)");
  expect(payload.text).toContain("互联协作 peers: [`worker_2`]");
  expect(payload.text).toContain("互联协作 peers: [`worker_1`]");
  expect(payload.text).toContain("在 dev-vm 检查服务端同步接口与测试");
  expect(payload.text).toContain("在 Mac mini 更新桌面端界面并验证");
});

test("TaskOrchestrator handles single online machine gracefully", async () => {
  const app = await openTasks({ single: "1", no_inbox: "1" });
  await app.press("id:task-board-orchestrate");
  await app.waitFor("id:task-orchestrator-modal");
  expect(app.shows("id:orchestrator-single-machine-hint")).toBe(true);
  expect(app.shows("id:orchestrator-worker-machine:0 >> text:Mac mini")).toBe(true);
  await app.type("id:orchestrator-goal", "单机并行检查");
  await app.type("id:orchestrator-worker-prompt:0", "执行静态检查");
  expect(app.enabled("id:orchestrator-start")).toBe(true);
  await app.press("id:orchestrator-start");
  await app.waitFor("id:task-orchestrator-modal", { state: "gone" });
  await app.waitUntil(() => readTextByPrefix(app, "start ").includes("start mac-mini claude prj_web"));
});

// ---- Desktop Settings MachinePage incoming tasks inbox + MachineIntake trusted same-account auto-accept ---------------

test("Desktop Settings MachinePage mounts 收到的跨机任务 inbox with badge and approves requests live", async () => {
  const app = await openSettings();
  await app.waitFor("id:settings-machine-incoming");
  expect(app.texts()).toContain("收到的跨机任务");
  expect(app.shows("id:settings-machine-incoming-badge >> text:待处理 1")).toBe(true);
  expect(app.shows("id:incoming-task:mac-mini:tsk_far.a1")).toBe(true);
  expect(app.shows("id:incoming-accept:mac-mini:tsk_far.a1")).toBe(true);

  // Wait for decisionGuard dwell, then approve directly inside Desktop Settings.
  await app.wait(1000);
  await app.press("id:incoming-accept:mac-mini:tsk_far.a1");
  await app.waitUntil(() => readTextByPrefix(app, "decide ").includes("decide accept req_far false"));
  await app.waitFor("id:settings-machine-incoming-badge", { state: "gone" });
  expect(app.shows("id:incoming-badge:mac-mini:tsk_far.a1 >> text:已接单")).toBe(true);
});

test("MachineIntake 信任同账号机器（一键自动接单） toggle signs accept/ask policy patches and stays in sync", async () => {
  const app = await openSettings({ no_inbox: "1" });
  await app.waitFor("id:settings-intake-trust-account");
  expect(app.shows("id:settings-intake-trust-status")).toBe(true);
  expect(app.shows("text:未开启：新任务需手动确认")).toBe(true);
  expect(app.shows("id:settings-intake-policy >> text:需要你批准")).toBe(true);

  // Toggle ON -> sends decisionPatch("accept") at revision 4.
  await app.press("id:settings-intake-trust-account");
  await app.waitFor("text:已开启：同账号机器派发自动接单");
  expect(app.shows("id:settings-intake-policy >> text:自动接受")).toBe(true);
  expect(readTextByPrefix(app, "policy ")).toContain(
    `policy ${JSON.stringify({ machine: "mac-mini", patch: { default: { decision: "accept" } }, ifRevision: 4 })}`,
  );

  // Toggle OFF -> sends decisionPatch("ask") at revision 5.
  await app.press("id:settings-intake-trust-account");
  await app.waitFor("text:未开启：新任务需手动确认");
  expect(app.shows("id:settings-intake-policy >> text:需要你批准")).toBe(true);
  expect(readTextByPrefix(app, "policy ")).toContain(
    `policy ${JSON.stringify({ machine: "mac-mini", patch: { default: { decision: "ask" } }, ifRevision: 5 })}`,
  );
});

test("Issue #1: TaskBoard banner + pending row simultaneously render without decisionGuard collision, 接单设置 routes directly to target machine, and returning keeps Tasks controls actionable", async () => {
  const app = await openTasks({ dual_row: "1" });
  await app.waitFor("id:task-board-incoming-banner");
  await app.waitFor("id:task-offer:t-pay:tsk_far");

  // Wait past decisionGuard dwell: BOTH the banner buttons AND the pending row buttons must be enabled simultaneously!
  await app.wait(1000);
  expect(app.enabled("id:task-board-incoming-accept:dev-vm:tsk_far.a1")).toBe(true);
  expect(app.enabled("id:task-board-incoming-decline:dev-vm:tsk_far.a1")).toBe(true);
  expect(app.enabled("id:task-accept:t-pay:tsk_far")).toBe(true);
  expect(app.enabled("id:task-decline:t-pay:tsk_far")).toBe(true);

  // Clicking 接单设置 opens Settings -> Machines & Services directly on the exact target machine (`dev-vm`).
  await app.press("id:task-board-incoming-settings");
  await app.waitFor("id:settings-machine-page");
  expect(app.shows("id:incoming-task:dev-vm:tsk_far.a1")).toBe(true);

  // Closing Settings back to Tasks preserves active incoming controls (ref-counted subscription stays live!).
  await app.press("id:settings-back");
  await app.waitFor("id:task-board-incoming-banner");
  await app.wait(1000);
  expect(app.enabled("id:task-accept:t-pay:tsk_far")).toBe(true);

  // Decline directly from the Tasks pending row -> confirms signed decision and clears banner!
  await app.press("id:task-decline:t-pay:tsk_far");
  await app.waitUntil(() => readTextByPrefix(app, "decide ").includes("decide decline req_far false"));
  await app.waitFor("id:task-board-incoming-banner", { state: "gone" });
});
