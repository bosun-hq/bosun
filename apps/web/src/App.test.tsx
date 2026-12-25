import React from "react";
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  DemoDataSource,
  DesktopBridgeDataSource,
  detectWebPushEnvironment,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  PASTE_TEXT_LIMIT,
  type BosunDataSource,
  type DeviceRosterItem,
  type Machine,
} from "@bosun/client-core";
import { NEW_DEVICE_NOTICE_MS } from "./components/AccountDevices.tsx";
import { App } from "./App.tsx";
import { DesktopSplitPane } from "./components/DesktopChrome.tsx";
import { MobileComposer } from "./components/MobileComposer.tsx";
import { MobileDockNav, SegmentedControl } from "./components/Primitives.tsx";
import { PlanReviewCard } from "./components/TimelineCards.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";
import { useWebPush } from "./state/useWebPush.ts";

function setMobileViewport() {
  Object.defineProperty(window, "innerWidth", { value: 390, writable: true, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

function setDesktopViewport() {
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

describe("Bosun Mobile Web PWA", () => {
  it("renders mobile 4-tab shell, attention queue, and navigates between tabs", () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    expect(screen.getByTestId("mobile-tabbar")).toBeInTheDocument();
    expect(screen.getByTestId("tab:threads")).toBeInTheDocument();
    expect(screen.getByTestId("tab:tasks")).toBeInTheDocument();
    expect(screen.getByTestId("tab:usage")).toBeInTheDocument();
    expect(screen.getByTestId("tab:settings")).toBeInTheDocument();

    // Attention queue (等你处理) visible on ThreadsTab
    expect(screen.getByTestId("attention-section")).toBeInTheDocument();

    // Switch to Tasks tab and check the overview grouped by state
    fireEvent.click(screen.getByTestId("tab:tasks"));
    expect(screen.getByTestId("tasks-tab")).toBeInTheDocument();
    expect(screen.getByTestId("task-group-needs_you")).toContainElement(screen.getByTestId("task-row:itm_sub_offline_long"));
    // Finished work is collapsed until asked for
    const pullRequest = within(screen.getByTestId("task-row:thr_web_push")).getByTestId("task-pr:412");
    expect(pullRequest).toHaveTextContent("检查进行中");
    expect(pullRequest).toHaveAttribute("href", "https://github.com/bosun/bosun/pull/412");
    expect(screen.queryByTestId("task-row:itm_sub_2")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("tasks-filter-btn"));
    fireEvent.click(screen.getByTestId("tasks-filter:done"));
    expect(screen.getByTestId("task-row:itm_sub_2")).toBeInTheDocument();
    expect(screen.queryByTestId("task-group-needs_you")).not.toBeInTheDocument();

    // A project narrows the list, and one tap on a request opens the session that asks
    fireEvent.click(screen.getByTestId("tasks-filter-btn"));
    fireEvent.click(screen.getByTestId("tasks-filter:all"));
    fireEvent.click(screen.getByTestId("overview-project:project:inference-engine"));
    expect(screen.queryByTestId("task-row:thr_web_push")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("task-request:thr_kv_cache:itm_kv_q1"));
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_kv_cache");

    demo.close();
  });

  it("starts every runtime in 自动 and offers Antigravity the modes it has", async () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(screen.getByTestId("new-thread-screen")).toBeInTheDocument();
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动");

    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(screen.getByTestId("mode-option:read_only")).toHaveTextContent("只读");
    expect(screen.getByTestId("mode-option:approval_required")).toHaveTextContent("需确认");
    expect(screen.getByTestId("mode-option:full_access")).toHaveTextContent("完全放行");
    fireEvent.click(screen.getByTestId("mode-option:auto_edit"));
    expect(screen.queryByTestId("mode-sheet")).not.toBeInTheDocument();

    // Antigravity starts in 自动 too. It offers no 只读 and no 完全放行.
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Antigravity" }));
    const agyModelBtn = within(screen.getByTestId("model-sheet"))
      .getAllByTestId(/^model-option:/)[0]!;
    fireEvent.click(agyModelBtn);
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动");
    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(screen.getAllByTestId(/^mode-option:/).map(el => el.dataset.testid)).toEqual([
      "mode-option:approval_required",
      "mode-option:auto_edit",
    ]);
    fireEvent.click(screen.getByLabelText("关闭"));

    // Switching back to Claude keeps 自动
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Claude" }));
    fireEvent.click(within(screen.getByTestId("model-sheet")).getAllByTestId(/^model-option:/)[0]!);
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动");

    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Antigravity" }));
    fireEvent.click(within(screen.getByTestId("model-sheet")).getAllByTestId(/^model-option:/)[0]!);
    fireEvent.click(screen.getByLabelText("关闭"));
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "Verify agy profile thread" } });
    fireEvent.click(screen.getByTestId("send-btn"));
    await waitFor(() => {
      const agyThread = demo.threads().find(t => t.title.includes("Verify agy profile thread"));
      expect(agyThread?.location.runtimeId).toBe("agy");
      expect(agyThread?.location.permissionMode).toBe("auto_edit");
    });

    demo.close();
  });

  it("opens thread with zero orange banner, auto-expands failed tool step, and signs reviewed approvals individually", async () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    expect(screen.getByTestId("thread-screen")).toBeInTheDocument();
    // Orange sticky approval banner removed per original `apps/client/src/ui/ThreadView.tsx`
    expect(screen.queryByTestId("approval-jump-bar")).not.toBeInTheDocument();

    // The failed tool step is open
    expect(screen.getByTestId("tool-step:st_4")).toHaveTextContent("退出码 1");
    expect(screen.getByTestId("tool-step:st_4")).toHaveTextContent("AssertionError");

    // Consolidated approval card renders structured scopeSummary
    expect(screen.getByTestId("approval-scope:itm_ap_mcp")).toHaveTextContent("合并范围确认");
    expect(screen.getByTestId("approval-scope:itm_ap_mcp")).toHaveTextContent("未受信远程机器：edge-node-03");

    // Subtasks show in the session itself, under the message that dispatched them
    const dispatched = screen.getAllByTestId("dispatched-tasks");
    expect(dispatched.some(d => within(d).queryByTestId("task-row:itm_sub_offline_long"))).toBe(true);
    expect(dispatched.some(d => within(d).queryByTestId("task-row:itm_sub_1"))).toBe(true);

    // Heterogeneous pending approvals MUST NOT appear in matching-scope ApprovalBatchBar,
    // and instead appear in understated ApprovalReviewBar -> ApprovalReviewModal above composer!
    expect(screen.queryByTestId("approval-batch-bar")).not.toBeInTheDocument();
    expect(screen.getByTestId("approval-review-bar")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("approval-review-open"));
    expect(screen.getByTestId("approval-review-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("approve-all-btn"));

    await waitFor(() => {
      expect(demo.signedApprovalLog).toHaveLength(3);
    });
    const uniqueSigs = new Set(demo.signedApprovalLog.map(entry => entry.sig));
    expect(uniqueSigs.size).toBe(3);

    expect(screen.getByTestId("approval-receipt:itm_ap_file")).toBeInTheDocument();
    expect(screen.getByTestId("approval-receipt:itm_ap_cmd")).toBeInTheDocument();
    expect(screen.getByTestId("approval-receipt:itm_ap_mcp")).toBeInTheDocument();

    demo.close();
  });

  it("enforces Question & Plan Review ceiling and clears SecretCard input in memory", async () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // Open thread with Question + Plan Review (ceiling = auto_edit)
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    expect(screen.getByTestId("question-card:itm_kv_q1")).toBeInTheDocument();
    expect(screen.getByTestId("plan-card:itm_kv_plan1")).toBeInTheDocument();

    // Advanced mode choices are tucked away by default behind a compact toggle
    expect(screen.queryByTestId("plan-mode:auto_edit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("plan-mode:full_access")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("plan-mode-toggle:itm_kv_plan1"));
    // Once expanded, Plan Review MUST STILL NOT offer `full_access` above thread ceiling
    expect(screen.queryByTestId("plan-mode:full_access")).not.toBeInTheDocument();
    expect(screen.getByTestId("plan-mode:auto_edit")).toBeInTheDocument();

    // Plan decision fork + inline step editing before 1-confirm continuous execution
    expect(screen.getByTestId("plan-decisions:itm_kv_plan1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("plan-edit-toggle:itm_kv_plan1"));
    const firstStepInput = screen.getByTestId("plan-step-input:0") as HTMLInputElement;
    fireEvent.change(firstStepInput, { target: { value: "将 prefill 分块大小固定为 4096 token" } });
    // Pick a non-default decision fork option too
    const altDecisionBtn = within(screen.getByTestId("plan-decisions:itm_kv_plan1"))
      .getAllByRole("button")
      .find(btn => btn.getAttribute("data-testid")?.startsWith("plan-decision:") && btn.textContent?.includes("保守"));
    if (altDecisionBtn) {
      fireEvent.click(altDecisionBtn);
    }

    // Trigger a real snapshot refresh on this thread (via answering the question card) and verify
    // unsaved plan step edits and decision choices are NOT wiped by the refresh!
    fireEvent.click(screen.getByTestId("question-submit:itm_kv_q1"));
    await waitFor(() => {
      expect(screen.getByText(/已回答/)).toBeInTheDocument();
    });
    expect((screen.getByTestId("plan-step-input:0") as HTMLInputElement).value).toBe(
      "将 prefill 分块大小固定为 4096 token",
    );

    fireEvent.click(screen.getByTestId("plan-approve:itm_kv_plan1"));
    await waitFor(() => {
      expect(screen.getByTestId("plan-resolution:itm_kv_plan1")).toHaveTextContent("连续");
    });
    expect(screen.getByTestId("plan-card:itm_kv_plan1")).toHaveTextContent("将 prefill 分块大小固定为 4096 token");

    // Navigate back and open thread with SecretCard
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    fireEvent.click(screen.getByTestId("thread-row:thr_secret_sync"));

    const secretInput = screen.getByTestId("secret-input:itm_sec_1") as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: "super_secret_token_xyz" } });
    expect(secretInput.value).toBe("super_secret_token_xyz");

    // Leave thread without submitting: returning must have blank input (cleared on unmount)
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    fireEvent.click(screen.getByTestId("thread-row:thr_secret_sync"));
    const reopenedInput = screen.getByTestId("secret-input:itm_sec_1") as HTMLInputElement;
    expect(reopenedInput.value).toBe("");

    // Submit secret using default `use` mode
    fireEvent.change(reopenedInput, { target: { value: "real_token_123" } });
    fireEvent.click(screen.getByTestId("secret-submit:itm_sec_1"));
    await waitFor(() => {
      expect(screen.getByText(/HTTP 代理使用/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId("secret-input:itm_sec_1")).not.toBeInTheDocument();

    demo.close();
  });

  it("converts pasted text > 400 KB into a .txt attachment in MobileComposer", () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;

    const oversized = "x".repeat(PASTE_TEXT_LIMIT + 1024);
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? oversized : ""),
      },
    });

    expect(screen.getByTestId("paste-notice")).toHaveTextContent("粘贴文本转为文件附件");
    expect(screen.getByTestId("attachment-tray")).toHaveTextContent(/pasted-text-\d{8}-\d{6}\.txt/);
    expect(input.value).toBe("");

    demo.close();
  });

  it("strictly filters ModelSheet runtimes (IRON RULE) and handles 0-runtime empty state", () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.click(screen.getByTestId("model-trigger"));

    const sheet = screen.getByTestId("model-sheet");
    const runtimesBar = within(sheet).getByTestId("model-sheet-runtimes");
    expect(runtimesBar).toHaveTextContent("Claude");
    expect(runtimesBar).toHaveTextContent("Codex");
    expect(runtimesBar).toHaveTextContent("Antigravity");
    // Logged-out Cursor & disabled Grok MUST NOT appear!
    expect(runtimesBar).not.toHaveTextContent("Cursor");
    expect(runtimesBar).not.toHaveTextContent("Grok");

    demo.close();

    // Now test 0-available-runtimes composer state directly
    const emptyMachine: Machine = {
      id: "dev_none",
      name: "Empty Mac",
      os: "macOS",
      online: true,
      lastSeen: "刚刚",
      projects: [],
      runtimes: [
        { id: "claude", version: "2.1.48", login: "logged_out", healthy: true, accountCount: 0, limits: [] },
      ],
    };
    render(
      <PreferencesProvider>
        <MobileComposer
          machine={emptyMachine}
          modelChoice={null}
          permissionMode="approval_required"
          onModelChange={() => {}}
          onModeChange={() => {}}
          onSend={async () => {}}
        />
      </PreferencesProvider>,
    );
    expect(screen.getByTestId("no-runtime-trigger")).toHaveTextContent("去机器页启用或登录");
  });

  it("renders UsageTab cost/tokens/limits views with compact formatting and chart style switching", () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // Open Usage tab
    fireEvent.click(screen.getByTestId("tab:usage"));
    expect(screen.getByTestId("usage-headline-total")).toHaveTextContent("US$946.42");
    expect(screen.getByTestId("usage-chart-swimlanes")).toBeInTheDocument();

    // Switch to Limits view
    const seg = screen.getByTestId("usage-view-segments");
    fireEvent.click(within(seg).getByRole("tab", { name: "限制" }));
    const limitsView = screen.getByTestId("usage-limits-view");
    const limitRows = within(limitsView).getAllByTestId(/^limit-row:/);
    // Low-remaining Codex (12%) MUST be sorted first!
    expect(limitRows[0]).toHaveTextContent("Codex");
    expect(limitRows[0]).toHaveTextContent("12%");
    expect(limitRows[0]).toHaveTextContent("低余量");
    // OpenCode MUST be compact-formatted as 72.5k, NEVER 72513tokens
    expect(limitsView).toHaveTextContent("72.5k");
    expect(limitsView).not.toHaveTextContent("72513tokens");
    expect(limitsView).toHaveTextContent("$42.80");

    // Switch chart style to stacked in Settings -> Appearance, then return to Usage
    fireEvent.click(screen.getByTestId("tab:settings"));
    fireEvent.click(screen.getByTestId("settings-chart-style"));
    fireEvent.click(screen.getByTestId("settings-chart-style-sheet:stacked"));
    expect(screen.getByTestId("settings-chart-style")).toHaveTextContent("交互堆叠细柱");

    // Also verify dark theme token switch
    fireEvent.click(screen.getByTestId("settings-theme"));
    fireEvent.click(screen.getByTestId("settings-theme-sheet:dark"));
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Return to Usage tab -> stacked chart should render
    fireEvent.click(screen.getByTestId("tab:usage"));
    const usageSeg2 = screen.getByTestId("usage-view-segments");
    fireEvent.click(within(usageSeg2).getByRole("tab", { name: "费用" }));
    expect(screen.getByTestId("usage-chart-stacked")).toBeInTheDocument();

    demo.close();
  });

  it("enforces read-only MachineScreen rules, iOS Safari PWA push guidance, and simplified SignInScreen on sign-out", () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    const iosSafariEnv = detectWebPushEnvironment(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      false,
    );
    render(<App initialSource={demo} pushEnvOverride={iosSafariEnv} />);

    // Open Settings -> MacBook Pro MachineScreen
    fireEvent.click(screen.getByTestId("tab:settings"));
    fireEvent.click(screen.getByTestId("settings-machine:dev_macbook_pro"));
    const machineScreen = screen.getByTestId("machine-screen");

    // Only enabled & logged-in runtimes shown, read-only (NO switches, NO logged-out Cursor, NO disabled Grok)
    const runtimesSection = within(machineScreen).getByTestId("machine-runtimes-section");
    expect(within(runtimesSection).getByTestId("machine-runtime-row:claude")).toBeInTheDocument();
    expect(within(runtimesSection).getByTestId("machine-runtime-row:codex")).toBeInTheDocument();
    expect(within(runtimesSection).getByTestId("machine-runtime-row:agy")).toBeInTheDocument();
    expect(within(runtimesSection).queryByTestId("machine-runtime-row:cursor")).not.toBeInTheDocument();
    expect(within(runtimesSection).queryByTestId("machine-runtime-row:grok")).not.toBeInTheDocument();
    expect(within(runtimesSection).queryByRole("switch")).not.toBeInTheDocument();
    expect(runtimesSection).toHaveTextContent("运行时启停与用量来源请在该电脑的桌面端设置中管理。");
    fireEvent.click(within(runtimesSection).getByTestId("machine-runtime-row:claude"));
    expect(screen.getByTestId("runtime-detail:claude")).toHaveTextContent("Claude Code");
    fireEvent.click(screen.getByTestId("settings-back-btn"));
    expect(screen.getByTestId("machine-screen")).toBeInTheDocument();

    // Open Notifications -> verify iOS Safari home screen guidance
    fireEvent.click(screen.getByLabelText("返回设置"));
    fireEvent.click(screen.getByTestId("settings-row-notifications"));
    expect(screen.getByTestId("ios-pwa-guide")).toHaveTextContent(
      "在 Safari 点击分享 → 添加到主屏幕即可接收审批推送",
    );

    // Sign out -> simplified SignInScreen: NO demo bypass, NO verbose security box or algorithm jargon,
    // custom server tucked cleanly under collapsible Advanced (`signin-advanced-toggle`).
    fireEvent.click(screen.getByLabelText("返回设置"));
    fireEvent.click(screen.getByTestId("settings-row-account"));
    fireEvent.click(screen.getByTestId("switch-signin-btn"));
    const signIn = screen.getByTestId("signin-screen");
    expect(signIn).toBeInTheDocument();
    expect(screen.queryByTestId("quick-demo-btn")).not.toBeInTheDocument();
    expect(signIn.textContent).not.toContain("Web 端加密安全边界");
    expect(signIn.textContent).not.toMatch(/Ed25519|X25519|WebCrypto|AES-GCM|IndexedDB|CPace|SAS|VAPID/);
    expect(screen.queryByTestId("relay-url-input")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("signin-advanced-toggle"));
    expect(screen.getByTestId("relay-url-input")).toBeInTheDocument();
    expect(screen.getByTestId("signin-advanced-privacy-note")).toBeInTheDocument();

    demo.close();
  });

  it("shows system-browser Artifact CTA when running inside desktop bridge and supports subtask retry", async () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    const opened: [string, string][] = [];
    const desktopSource: import("@bosun/client-core").BosunDataSource = Object.assign(
      Object.create(Object.getPrototypeOf(demo)),
      demo,
      {
        openArtifactExternal: async (threadId: string, artifactId: string) => {
          opened.push([threadId, artifactId]);
        },
      },
    );
    render(<App initialSource={desktopSource} />);

    // Desktop external browser button on ArtifactCard
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.click(screen.getByTestId("artifact-open-browser:itm_art_1"));
    await waitFor(() => {
      expect(opened).toEqual([["thr_web_push", "itm_art_1"]]);
    });

    // Retry failed online subtask in TasksTab
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    fireEvent.click(screen.getByTestId("tab:tasks"));
    fireEvent.click(screen.getByTestId("task-retry:sub_failed_demo"));
    // Nothing runs again before it was read and confirmed.
    expect(demo.subtasks().find(s => s.id === "sub_failed_demo")?.state).toBe("failed");
    expect(screen.getByTestId("subtask-retry-dialog")).toHaveTextContent("校验旧版 CUDA 12.1 回退路径");
    fireEvent.click(screen.getByTestId("subtask-retry-confirm"));
    await waitFor(() => {
      expect(demo.subtasks().find(s => s.id === "sub_failed_demo")?.state).toBe("running");
    });

    demo.close();
  });

  it("guards unsaved PlanReviewCard step/decision/mode edits across snapshot refreshes", async () => {
    const submitted: unknown[] = [];
    const makeItem = (ts: number): import("@bosun/client-core").PlanReviewItem => ({
      kind: "plan_review",
      id: "itm_plan_guard",
      requestId: "pln_guard_1",
      bindDigest: "bind_guard_1",
      planHash: "hash_guard_1",
      machine: "MacBook Pro",
      runtime: "Claude Code",
      title: "缓存改造计划",
      steps: ["步骤 A", "步骤 B"],
      decisions: [
        {
          id: "cache_mode",
          question: "缓存方案",
          options: ["本地 LRU", "分布式 Redis"],
          recommended: "分布式 Redis",
        },
      ],
      allowedModes: ["read_only", "approval_required", "auto_edit"],
      currentMode: "auto_edit",
      state: "waiting",
      ts,
    });

    const { rerender } = render(
      <PlanReviewCard
        item={makeItem(1000)}
        onReview={async (_id, decision) => {
          submitted.push(decision);
        }}
      />,
    );

    // Mode choices tucked by default
    expect(screen.queryByTestId("plan-mode:approval_required")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("plan-mode-toggle:itm_plan_guard"));
    fireEvent.click(screen.getByTestId("plan-mode:approval_required"));

    // Edit step 0 and select non-default decision
    fireEvent.click(screen.getByTestId("plan-edit-toggle:itm_plan_guard"));
    fireEvent.change(screen.getByTestId("plan-step-input:0"), { target: { value: "改后的步骤 A（未保存）" } });
    fireEvent.click(screen.getByTestId("plan-decision:cache_mode:本地 LRU"));

    // Simulate incoming periodic snapshot refresh with brand-new object & array references for the same item id
    rerender(
      <PlanReviewCard
        item={makeItem(2000)}
        onReview={async (_id, decision) => {
          submitted.push(decision);
        }}
      />,
    );

    // Unsaved edits MUST NOT be wiped by snapshot refresh!
    expect((screen.getByTestId("plan-step-input:0") as HTMLInputElement).value).toBe("改后的步骤 A（未保存）");

    // Submit and confirm exact edited steps, decision choice, and mode override are delivered
    fireEvent.click(screen.getByTestId("plan-approve:itm_plan_guard"));
    await waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect(submitted[0]).toEqual({
      start: true,
      mode: "approval_required",
      steps: ["改后的步骤 A（未保存）", "步骤 B"],
      decisions: { cache_mode: "本地 LRU" },
    });
  });

  it("supports thread pin/unpin, archive/restore filter toggle, and mark-read controls", async () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // Initial state: thr_web_push is pinned and has unread=2; thr_kv_cache is unpinned with unread=1.
    expect(screen.getByTestId("thread-pinned:thr_web_push")).toBeInTheDocument();
    expect(screen.getByTestId("thread-unread:thr_web_push")).toHaveTextContent("2 未读");
    expect(screen.queryByTestId("thread-pinned:thr_kv_cache")).not.toBeInTheDocument();

    // Opening thr_kv_cache marks it read automatically
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    expect(screen.getByTestId("thread-screen")).toBeInTheDocument();
    await waitFor(() => {
      expect(demo.thread("thr_kv_cache")?.summary.unread).toBe(0);
    });

    // Pin thr_kv_cache from the menu of the ThreadScreen header
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-pin-btn"));
    await waitFor(() => {
      expect(demo.thread("thr_kv_cache")?.summary.pinned).toBe(true);
    });

    // Archive thr_kv_cache and return to ThreadsTab -> hidden from active list, visible in Archived filter!
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-archive-btn"));
    await waitFor(() => {
      expect(demo.thread("thr_kv_cache")?.summary.archived).toBe(true);
    });
    fireEvent.click(screen.getByTestId("thread-back-btn"));

    expect(screen.queryByTestId("thread-row:thr_kv_cache")).not.toBeInTheDocument();
    expect(screen.getByTestId("toggle-archived-threads")).toHaveTextContent("已归档 (1)");

    // Switch to Archived view -> thr_kv_cache appears with pinned badge
    fireEvent.click(screen.getByTestId("toggle-archived-threads"));
    expect(screen.getByTestId("thread-row:thr_kv_cache")).toBeInTheDocument();
    expect(screen.getByTestId("thread-pinned:thr_kv_cache")).toBeInTheDocument();

    // Open and restore thr_kv_cache, unpin it, and return to active threads
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-archive-btn"));
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-pin-btn"));
    await waitFor(() => {
      expect(demo.thread("thr_kv_cache")?.summary.archived).toBe(false);
      expect(demo.thread("thr_kv_cache")?.summary.pinned).toBe(false);
    });
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    expect(screen.queryByTestId("toggle-archived-threads")).not.toBeInTheDocument();
    expect(screen.getByTestId("thread-row:thr_kv_cache")).toBeInTheDocument();
    expect(screen.queryByTestId("thread-pinned:thr_kv_cache")).not.toBeInTheDocument();
    expect(screen.queryByTestId("thread-unread:thr_kv_cache")).not.toBeInTheDocument();

    demo.close();
  });

  it("groups the phone list by state, filters it by project, and keeps both choices while a session is open", () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);
    const needsYou = screen.getByTestId("attention-section");

    // A session that waits is one row, however many requests it has, and it is in no other group.
    expect(within(needsYou).getAllByTestId("thread-row:thr_web_push")).toHaveLength(1);
    expect(screen.getAllByTestId("thread-row:thr_web_push")).toHaveLength(1);
    expect(screen.getByTestId("thread-row:thr_web_push")).toHaveTextContent("3 项待处理");
    expect(screen.getByTestId("thread-row:thr_secret_sync")).toHaveTextContent("待填密钥");
    // Every session names its project.
    expect(screen.getByTestId("thread-row:thr_kv_cache")).toHaveTextContent("inference-engine");

    const filter = screen.getAllByTestId(/^home-filter:/).find(b => b.textContent === "inference-engine")!;
    fireEvent.click(filter);
    expect(screen.queryByTestId("thread-row:thr_web_push")).not.toBeInTheDocument();
    const group = within(screen.getByTestId("attention-section")).getByRole("button", { name: "等你处理" });
    expect(group).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    expect(screen.queryByTestId("thread-row:thr_web_push")).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId("attention-section")).getByRole("button", { name: "等你处理" }));
    expect(screen.queryByTestId("thread-row:thr_kv_cache")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("home-filter:all"));
    expect(screen.queryByTestId("thread-row:thr_web_push")).not.toBeInTheDocument();
    // A search also finds what is in a closed group.
    fireEvent.change(screen.getByTestId("thread-search"), { target: { value: "KV" } });
    expect(screen.getByTestId("thread-row:thr_kv_cache")).toBeInTheDocument();
    demo.close();
  });

  it("renders original desktop shell (sidebar, icon-only topbar, workspace card, statusbar, panels, composer menus) with zero demo/switch badges", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // Exact original `apps/client` desktop structure: 280px sidebar + icon-only topbar + rounded workspace card + bottom statusbar
    expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-topbar")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-workspace-card")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-statusbar")).toBeInTheDocument();
    expect(screen.queryByTestId("mobile-tabbar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approval-jump-bar")).not.toBeInTheDocument();

    // Zero demo wording or native/web shell switch buttons anywhere in the desktop shell
    const shellText = screen.getByTestId("bosun-app-shell").textContent ?? "";
    expect(shellText).not.toContain("演示模式");
    expect(shellText).not.toContain("共享 Web UI");
    expect(shellText).not.toContain("原生 GPUI");

    // Topbar right controls are icon-only (`toggle-details`, `toggle-terminal`, `toggle-split`, `chrome-thread-menu`)
    const topActions = screen.getByTestId("desktop-topbar-actions");
    expect(topActions.textContent?.trim()).toBe("");
    fireEvent.click(screen.getByTestId("toggle-details"));
    expect(screen.getByTestId("details-popover")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("toggle-terminal"));
    expect(screen.getByTestId("terminal-dock")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("toggle-split"));
    expect(screen.getByTestId("desktop-split-pane")).toBeInTheDocument();

    // The permission menu lists the modes from strictest to widest, each with its icon, and marks the one in use.
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动");
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const modeMenu = screen.getByTestId("mode-menu");
    const menuItems = within(modeMenu).getAllByRole("menuitemradio");
    expect(menuItems.map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:read_only",
      "mode-option:approval_required",
      "mode-option:auto_edit",
      "mode-option:full_access",
    ]);
    for (const [mode, label] of [["read_only", "只读"], ["approval_required", "需确认"], ["auto_edit", "自动"], ["full_access", "完全放行"]]) {
      expect(within(modeMenu).getByTestId(`mode-option:${mode}`)).toHaveTextContent(label!);
    }
    expect(within(modeMenu).getByTestId("mode-option:auto_edit")).toHaveAttribute("aria-checked", "true");
    // Pending approval notice preserved in active thread
    expect(modeMenu).toHaveTextContent("切换仅对后续操作生效");
    // Full access confirmation dialog still required before enabling full_access
    fireEvent.click(within(modeMenu).getByTestId("mode-option:full_access"));
    expect(screen.getByTestId("mode-full-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("mode-full-cancel"));
    expect(screen.queryByTestId("mode-full-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动");

    // Draft (new thread) desktop ModePicker uses the same compact style, and respects caps
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const draftMenu = screen.getByTestId("mode-menu");
    expect(within(draftMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:read_only",
      "mode-option:approval_required",
      "mode-option:auto_edit",
      "mode-option:full_access",
    ]);
    fireEvent.click(screen.getByTestId("mode-trigger"));
    // Antigravity offers only the two modes it can run in
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(screen.getByTestId("model-runtime:agy"));
    fireEvent.click(screen.getByTestId("model-option:gemini-2.5-pro"));
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(within(screen.getByTestId("mode-menu")).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:approval_required",
      "mode-option:auto_edit",
    ]);
    fireEvent.click(screen.getByTestId("mode-trigger"));
    // Switching draft machine to gpu-box-01 via machine sheet dialog leaves agy and restores Auto popover
    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /gpu-box-01/ }));
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const gpuMenu = screen.getByTestId("mode-menu");
    expect(within(gpuMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:read_only",
      "mode-option:approval_required",
      "mode-option:auto_edit",
      "mode-option:full_access",
    ]);
    fireEvent.click(screen.getByTestId("mode-trigger"));
    // Return to existing thread for remaining checks
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));

    // Desktop ModelPicker popover shows real RuntimeLogo tabs, quota, real fastOutput only when supported
    fireEvent.click(screen.getByTestId("model-trigger"));
    const modelPicker = screen.getByTestId("model-picker");
    expect(within(modelPicker).getByTestId("model-logo:claude")).toBeInTheDocument();
    expect(within(modelPicker).getByTestId("model-option:claude-sonnet-4-6")).toHaveAttribute("aria-selected", "true");
    // Sonnet 4.6 supports fastOutput -> `快速输出` switch visible
    expect(within(modelPicker).getByTestId("model-fast")).toBeInTheDocument();
    // Switch to Opus 4.6 (fastOutput = false) -> `快速输出` MUST disappear, with the picker still open
    fireEvent.click(within(modelPicker).getByTestId("model-option:claude-opus-4-6"));
    await waitFor(() => {
      expect(screen.queryByTestId("model-fast")).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("model-fast")).not.toBeInTheDocument();
    expect(screen.getByTestId("model-option:claude-opus-4-6")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByTestId("model-trigger"));

    // ComposerMenu (`/`) opens local commands on desktop
    const composerInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.focus(composerInput);
    fireEvent.change(composerInput, { target: { value: "/mod", selectionStart: 4 } });
    expect(screen.getByTestId("composer-menu")).toBeInTheDocument();
    expect(screen.getByTestId("composer-menu-cmd:model")).toBeInTheDocument();
    expect(screen.getByTestId("composer-menu-cmd:mode")).toBeInTheDocument();

    // CommandPalette (⌘K) opens, filters commands, and toggles theme
    fireEvent.click(screen.getByTestId("desktop-search-btn"));
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("command-palette-input"), { target: { value: "深色" } });
    fireEvent.click(screen.getByTestId("palette:command:appearance-dark"));
    expect(document.documentElement.dataset.theme).toBe("dark");

    demo.close();
  });

  it("never falls back to default model or shows a false checkmark when an explicit thread model disappears from catalog", () => {
    setDesktopViewport();
    const machine: Machine = {
      id: "dev_test",
      name: "Test Mac",
      os: "macOS",
      online: true,
      lastSeen: "刚刚",
      permissionCap: "auto_edit",
      projects: [],
      runtimes: [
        {
          id: "claude",
          version: "2.1.48",
          login: "logged_in",
          healthy: true,
          accountCount: 1,
          limits: [{ window: "five_hour", remaining: 0.72, resetAt: Date.now() + 3_600_000, observedAt: Date.now(), limited: false }],
          models: [
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true },
            { id: "claude-opus-4-6", label: "Claude Opus 4.6", efforts: ["medium", "high", "max"], defaultEffort: "high" },
          ],
        },
      ],
    };

    const selectedCalls: unknown[] = [];
    render(
      <PreferencesProvider>
        <MobileComposer
          machine={machine}
          inThread
          desktop
          modelChoice={{
            runtimeId: "claude",
            runtime: "Claude Code",
            model: "claude-3-5-removed",
            effort: "medium",
          }}
          permissionMode="auto_edit"
          permissionCeiling="auto_edit"
          onModelChange={c => { selectedCalls.push(c); }}
          onModeChange={() => {}}
          onSend={async () => {}}
        />
      </PreferencesProvider>,
    );

    // Policy cap (`auto_edit`) hides `full_access` in ModePicker!
    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(screen.getByTestId("mode-option:auto_edit")).toBeInTheDocument();
    expect(screen.queryByTestId("mode-option:full_access")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("mode-trigger"));

    // Open ModelPicker: removed model MUST NOT falsely check default Sonnet 4.6 or expose effort/fast!
    fireEvent.click(screen.getByTestId("model-trigger"));
    const picker = screen.getByTestId("model-picker");
    expect(within(picker).getByTestId("model-option:claude-sonnet-4-6")).toHaveAttribute("aria-selected", "false");
    expect(within(picker).getByTestId("model-option:claude-opus-4-6")).toHaveAttribute("aria-selected", "false");
    expect(within(picker).queryByTestId("model-sheet-effort")).not.toBeInTheDocument();
    expect(within(picker).queryByTestId("model-fast")).not.toBeInTheDocument();
    expect(selectedCalls).toHaveLength(0);

    // Explicitly selecting an available model works cleanly
    fireEvent.click(within(picker).getByTestId("model-option:claude-opus-4-6"));
    expect(selectedCalls).toHaveLength(1);
    expect(selectedCalls[0]).toMatchObject({ runtimeId: "claude", model: "claude-opus-4-6" });

    // Desktop ModePicker respects machine permissionCeiling="auto_edit": full_access hidden, cap notice visible
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const cappedMenu = screen.getByTestId("mode-menu");
    expect(within(cappedMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:read_only",
      "mode-option:approval_required",
      "mode-option:auto_edit",
    ]);
    expect(within(cappedMenu).queryByTestId("mode-option:full_access")).not.toBeInTheDocument();
    expect(cappedMenu).toHaveTextContent("这台机器最高允许：自动");
  });

  it("shows understated matching-scope ApprovalBatchBar only for exact matching commands and requires inline confirmation", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    const extraApprovals: import("@bosun/client-core").ApprovalItem[] = [
      {
        kind: "approval",
        id: "itm_match_1",
        requestId: "req_match_01",
        bindDigest: "sha256:aaa111222333",
        type: "command",
        who: "Claude Code · MacBook Pro",
        cwd: "/Users/demo/Desktop/project/bosun",
        command: "git status --short",
        reason: "检查工作区状态",
        state: "pending",
        ts: Date.now(),
      },
      {
        kind: "approval",
        id: "itm_match_2",
        requestId: "req_match_02",
        bindDigest: "sha256:bbb444555666",
        type: "command",
        who: "Claude Code · MacBook Pro",
        cwd: "/Users/demo/Desktop/project/bosun",
        command: "git status --short",
        reason: "检查工作区状态",
        state: "pending",
        ts: Date.now() + 10,
      },
    ];
    const signed: { itemId: string; decision: string; sig: string }[] = [];
    const listeners = new Set<() => void>();
    const wrappedSource: import("@bosun/client-core").BosunDataSource = Object.assign(
      Object.create(Object.getPrototypeOf(demo)),
      demo,
      {
        subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
          const unsub = demo.subscribe(fn);
          const ping = () => fn({ type: "thread", threadId: "thr_web_push" });
          listeners.add(ping);
          return () => {
            unsub();
            listeners.delete(ping);
          };
        },
        thread: (id: string) => {
          const snap = demo.thread(id);
          if (!snap || id !== "thr_web_push") return snap;
          return { ...snap, items: [...snap.items, ...extraApprovals] };
        },
        approve: async (threadId: string, itemId: string, decision: import("@bosun/client-core").ApprovalDecision) => {
          const target = extraApprovals.find(a => a.id === itemId);
          if (target) {
            target.state = decision === "decline" ? "declined" : "approved";
            const sig = `sig_${itemId}_${signed.length + 1}`;
            signed.push({ itemId, decision, sig });
            for (const fn of listeners) fn();
            return { decision, by: "Test Device", at: Date.now(), signaturePreview: sig };
          }
          return demo.approve(threadId, itemId, decision);
        },
      },
    );
    render(<App initialSource={wrappedSource} />);

    // Exact matching-scope batch bar appears with exact label `2 个相同命令「git status --short」等你批准`
    const batchBar = screen.getByTestId("approval-batch-bar");
    expect(batchBar).toHaveTextContent("2 个相同命令「git status --short」等你批准");

    // Clicking `全部批准` opens inline confirmation listing both items before signing individually!
    fireEvent.click(screen.getByTestId("approval-batch-open-confirm"));
    expect(screen.getByTestId("approval-batch-confirm")).toHaveTextContent("逐项批准一次，共 2 项");
    expect(signed).toHaveLength(0);

    fireEvent.click(screen.getByTestId("approval-batch-confirm-btn"));
    await waitFor(() => {
      expect(signed).toHaveLength(2);
    });
    expect(signed.map(e => e.itemId)).toEqual(["itm_match_1", "itm_match_2"]);
    expect(new Set(signed.map(e => e.sig)).size).toBe(2);

    demo.close();
  });

  it("uses one round ActionSlot for idle/running states with Enter/⇧⌘↵ queue+steer and renders QueuedBubbles in timeline", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // Default active thread `thr_web_push` is running=true -> with empty draft, ONLY `interrupt-btn` exists (never multiple text buttons!)
    expect(screen.getByTestId("interrupt-btn")).toBeInTheDocument();
    expect(screen.queryByTestId("queue-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("steer-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("send-btn")).not.toBeInTheDocument();
    // Single icon button has no visible text label
    expect(screen.getByTestId("interrupt-btn").textContent).toBe("");

    // Typing while running switches the SINGLE ActionSlot to `queue-btn` (still zero simultaneous buttons!)
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "排队补充检查一下暗色对比度" } });
    expect(screen.getByTestId("queue-btn")).toBeInTheDocument();
    expect(screen.queryByTestId("interrupt-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("steer-btn")).not.toBeInTheDocument();

    // Clicking the single ActionSlot queues into timeline `QueuedBubbles` (dashed right-aligned bubble)
    const initialQueuedCount = demo.thread("thr_web_push")?.queued.length ?? 0;
    fireEvent.click(screen.getByTestId("queue-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("queued")).toBeInTheDocument();
      expect(screen.getByTestId(`queued-text:${initialQueuedCount}`)).toHaveTextContent(
        "排队补充检查一下暗色对比度",
      );
    });

    // After submit, input clears -> single ActionSlot returns to `interrupt-btn`
    expect(screen.getByTestId("interrupt-btn")).toBeInTheDocument();

    // Inline edit of QueuedBubble works cleanly
    fireEvent.click(screen.getByTestId(`queued-edit:${initialQueuedCount}`));
    fireEvent.change(screen.getByTestId(`queued-input:${initialQueuedCount}`), {
      target: { value: "排队补充检查暗色和浅色对比度" },
    });
    fireEvent.click(screen.getByTestId(`queued-save:${initialQueuedCount}`));
    await waitFor(() => {
      expect(screen.getByTestId(`queued-text:${initialQueuedCount}`)).toHaveTextContent(
        "排队补充检查暗色和浅色对比度",
      );
    });

    // Alternate keyboard shortcut (`⇧⌘↵`) while running steers instead of queueing!
    fireEvent.change(input, { target: { value: "插话：先跑回归测试" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByText("插话")).toBeInTheDocument();
      expect(screen.getByText("插话：先跑回归测试")).toBeInTheDocument();
    });

    // Promote queued bubble via `立即发送` steers & removes from queue
    fireEvent.click(screen.getByTestId(`queued-promote:${initialQueuedCount}`));
    await waitFor(() => {
      expect(screen.queryByTestId(`queued-text:${initialQueuedCount}`)).not.toBeInTheDocument();
      expect(screen.getByText("排队补充检查暗色和浅色对比度")).toBeInTheDocument();
    });

    // Stopping the running turn switches the SINGLE ActionSlot to idle `send-btn` (disabled when empty)
    fireEvent.click(screen.getByTestId("interrupt-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("send-btn")).toBeInTheDocument();
    });
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    expect(screen.queryByTestId("interrupt-btn")).not.toBeInTheDocument();

    // Sidebar filter bar: sliders popover creates removable active filter chips (`sidebar-active-group-chip`)
    fireEvent.click(screen.getByTestId("sidebar-filter-options"));
    fireEvent.click(screen.getByTestId("sidebar-group-mode:machine"));
    expect(screen.getByTestId("sidebar-active-group-chip")).toHaveTextContent("按机器");
    fireEvent.click(screen.getByTestId("sidebar-active-group-chip"));
    expect(screen.queryByTestId("sidebar-active-filters")).not.toBeInTheDocument();

    demo.close();
  });

  it("keeps desktop 280px sidebar rows uncluttered: no duplicated pin, zero-width hidden actions, no dangling line-2 dot, and legible long/ticket titles", () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    const baseThreads = demo.threads();
    const longPinnedUnread: import("@bosun/client-core").ThreadSummary = {
      ...baseThreads[0]!,
      id: "thr_web_push",
      title: "Build Rust Desktop Core & Client Engine",
      pinned: true,
      unread: 2,
      waiting: ["approval"],
      location: { ...baseThreads[0]!.location, branch: "feat/gpui-desktop" },
    };
    const ticketRow: import("@bosun/client-core").ThreadSummary = {
      ...baseThreads[1]!,
      id: "thr_ticket_long",
      title: "ENG-1420 Build Rust Desktop Core & Client Engine With Long Title",
      pinned: true,
      unread: 1,
      waiting: ["approval"],
      location: { ...baseThreads[0]!.location, branch: "" },
    };
    const patchedThreads = [longPinnedUnread, ticketRow, ...baseThreads.slice(1)];
    const wrappedSource: import("@bosun/client-core").BosunDataSource = Object.assign(
      Object.create(Object.getPrototypeOf(demo)),
      demo,
      {
        threads: () => patchedThreads,
      },
    );

    render(<App initialSource={wrappedSource} />);

    // Selected pinned unread row: title rendered cleanly, pinned shown as one word (NO duplicated <Pin /> svg inside row head!),
    // unread + metadata preserved on line 2 and row aria-label, and sibling hover/selected controls remain accessible.
    const selectedShell = screen.getByTestId("thread-row-shell:thr_web_push");
    const selectedRow = screen.getByTestId("thread-row:thr_web_push");
    expect(selectedShell).toHaveClass("bosun-sidebar-thread-shell--active");
    expect(screen.getByTestId("thread-title:thr_web_push")).toHaveTextContent("Build Rust Desktop Core & Client Engine");
    expect(screen.getByTestId("thread-pinned:thr_web_push")).toHaveTextContent("置顶");
    expect(selectedRow.querySelectorAll("svg.lucide-pin")).toHaveLength(0);
    expect(screen.getByTestId("thread-unread:thr_web_push")).toHaveTextContent("2 未读");
    expect(selectedRow.getAttribute("aria-label")).toContain("2 未读");
    expect(selectedRow.getAttribute("aria-label")).toContain("feat/gpui-desktop");

    // Line 2 has no standalone dangling dot before branch
    const sub = screen.getByTestId("thread-sub:thr_web_push");
    expect(sub.textContent).toContain("等你处理");
    expect(sub.textContent).toContain("2 未读");
    expect(sub.textContent).toContain("feat/gpui-desktop");
    expect(sub.textContent?.trim().endsWith("·")).toBe(false);

    // Selected row actions (`✓` + `…`) live outside role="button" as sibling controls and are clickable
    const selectedActions = screen.getByTestId("row-actions:thr_web_push");
    expect(selectedRow.contains(selectedActions)).toBe(false);
    expect(within(selectedActions).getByTestId("thread-complete:thr_web_push")).toBeInTheDocument();
    expect(within(selectedActions).getByTestId("row-menu:thr_web_push")).toBeInTheDocument();

    // Inactive ticket row with empty branch: ticket badge separated cleanly, no dangling trailing dot, hidden actions shell inactive
    const ticketShell = screen.getByTestId("thread-row-shell:thr_ticket_long");
    expect(ticketShell).not.toHaveClass("bosun-sidebar-thread-shell--active");
    expect(screen.getByTestId("ticket:thr_ticket_long")).toHaveTextContent("ENG-1420");
    expect(screen.getByTestId("thread-title:thr_ticket_long")).toHaveTextContent(
      "Build Rust Desktop Core & Client Engine With Long Title",
    );
    const ticketSub = screen.getByTestId("thread-sub:thr_ticket_long");
    expect(ticketSub.textContent?.trim().endsWith("·")).toBe(false);
    expect(screen.getByTestId("thread-unread:thr_ticket_long")).toHaveTextContent("1 未读");

    demo.close();
  });

  it("requires real sign-in on standalone Web (anonymous + deep links) with zero workspace flash or demo bypass", async () => {
    setDesktopViewport();
    const prevPath = window.location.pathname;
    window.history.replaceState({}, "", "/thread/thr_deep_1");
    try {
      const authStore = new MemoryLocalStore();
      const keyStore = new MemoryDeviceKeyStore();
      render(<App authServices={{ authStore, keyStore }} />);

      await waitFor(() => {
        expect(screen.getByTestId("signin-screen")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("bosun-app-shell")).not.toBeInTheDocument();
      expect(screen.queryByTestId("quick-demo-btn")).not.toBeInTheDocument();
    } finally {
      window.history.replaceState({}, "", prevPath || "/");
    }
  });

  it("gates desktop bridge signed_out vs local_only and rejects invalid bridge tokens cleanly", async () => {
    setDesktopViewport();
    const prevBridge = window.__BOSUN_DESKTOP_BRIDGE__;
    window.__BOSUN_DESKTOP_BRIDGE__ = {
      baseUrl: "http://127.0.0.1:41234",
      token: "tok_test_bridge",
      client: "bosun-desktop",
    };
    try {
      const makeSnapshot = (authState: unknown, settings = {}) => ({
        state: {
          connectionState: { kind: "disconnected" },
          authState,
          machines: [],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
          settings: { relayUrl: "ws://127.0.0.1:41235/ws", accountUrl: "http://127.0.0.1:41235", ...settings },
          toasts: [],
        },
        devices: [],
        threadDetails: {},
      });

      // 1. signed_out desktop bridge -> SignInScreen (never workspace!)
      const { unmount: unmountSignedOut } = render(
        <App
          authServices={{
            fetchImpl: async url => {
              const s = String(url);
              if (s.endsWith("/api/desktop/state")) {
                return new Response(JSON.stringify(makeSnapshot({ kind: "signed_out" }, { earlierSignInUnreadable: true })), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                });
              }
              return new Response(null, { status: 404 });
            },
          }}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("signin-screen")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("bosun-app-shell")).not.toBeInTheDocument();
      // An update that can't read the earlier sign-in says so.
      expect(screen.getByTestId("signin-notice")).toHaveTextContent("请重新登录");
      unmountSignedOut();

      // 2. 401 desktop bridge -> SignInScreen (never silent local workspace!)
      const { unmount: unmount401 } = render(
        <App
          authServices={{
            fetchImpl: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
          }}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("signin-screen")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("bosun-app-shell")).not.toBeInTheDocument();
      unmount401();

      // 3. local_only desktop bridge -> native local workspace allowed
      const { unmount: unmountLocal } = render(
        <App
          authServices={{
            fetchImpl: async url => {
              const s = String(url);
              if (s.endsWith("/api/desktop/state")) {
                return new Response(JSON.stringify(makeSnapshot({ kind: "local_only" })), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                });
              }
              return new Response(null, { status: 404 });
            },
          }}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("bosun-app-shell")).toBeInTheDocument();
      });
      unmountLocal();
    } finally {
      if (prevBridge === undefined) delete window.__BOSUN_DESKTOP_BRIDGE__;
      else window.__BOSUN_DESKTOP_BRIDGE__ = prevBridge;
    }
  });

  it("renders truthful device online states (online/offline/unknown), folds old devices away, and tells about a new device", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    const roster: DeviceRosterItem[] = [
      {
        device: "dev_web_current",
        name: "当前 Web 设备",
        role: "client",
        platform: "Web",
        addedAt: Date.now() - 60_000,
        current: true,
        online: true,
        securityCode: ["1A2B", "3C4D", "5E6F", "7081"],
      },
      {
        device: "dev_client_unknown",
        name: "另一台客户端",
        role: "client",
        platform: "Client",
        addedAt: Date.now() - 120_000,
        current: false,
        // online intentionally omitted (undefined) -> MUST NOT render false "离线"!
        securityCode: ["99AA", "BBCC", "DDEE", "FF00"],
      },
      {
        device: "dev_machine_offline",
        name: "GPU 节点",
        role: "machine",
        platform: "Linux",
        addedAt: Date.now() - 180_000,
        current: false,
        online: false,
        securityCode: ["1122", "3344", "5566", "7788"],
      },
      {
        device: "dev_old_removed",
        name: "旧浏览器会话",
        role: "client",
        platform: "Web",
        addedAt: Date.now() - 300_000,
        revokedAt: Date.now() - 10_000,
        current: false,
        securityCode: ["AAAA", "BBBB", "CCCC", "DDDD"],
      },
    ];
    // Left behind by earlier sign-ins on this browser.
    for (const n of [1, 2]) {
      roster.push({
        device: `dev_leftover_${n}`,
        name: "未命名设备",
        role: "client",
        platform: "",
        addedAt: Date.now() - 86_400_000 * (n + 1),
        current: false,
        online: false,
        securityCode: [],
      });
    }
    window.localStorage.removeItem("bosun:seen-devices:v1:acc_test_12345");
    const removed: string[] = [];
    let refuse = true;
    const listeners = new Set<() => void>();

    const wrappedSource: BosunDataSource = Object.assign(
      Object.create(Object.getPrototypeOf(demo)),
      demo,
      {
        mode: "live" as const,
        accountId: "acc_test_12345",
        devices: () => [...roster],
        removeDevice: async (device: string) => {
          if (refuse) {
            refuse = false;
            throw new Error("socket closed");
          }
          removed.push(device);
          roster.splice(roster.findIndex(d => d.device === device), 1);
          for (const fn of listeners) fn();
          return { kind: "done" as const };
        },
        subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
          const unsub = demo.subscribe(fn);
          const ping = () => fn({ type: "devices" });
          listeners.add(ping);
          return () => {
            unsub();
            listeners.delete(ping);
          };
        },
      },
    );

    render(<App initialSource={wrappedSource} />);

    // 1. What was there before is no news. A device that signs in from now on is.
    expect(screen.queryByTestId("new-device-notice")).not.toBeInTheDocument();
    const join = (device: string, name: string, role: "client" | "machine" = "client") => {
      roster.push({ device, name, role, platform: "macOS", addedAt: Date.now(), current: false, online: true, securityCode: [] });
      act(() => {
        for (const fn of listeners) fn();
      });
    };
    join("dev_mine", "Mac mini");
    expect(screen.getByTestId("new-device-notice")).toHaveTextContent("Mac mini · macOS");
    fireEvent.click(screen.getByTestId("new-device-ok"));
    expect(screen.queryByTestId("new-device-notice")).not.toBeInTheDocument();
    // The background service of the same computer is no second notice of its own.
    join("dev_app", "MacBook");
    join("dev_service", "MacBook", "machine");
    expect(screen.getAllByTestId("new-device-notice")).toHaveLength(1);
    expect(screen.getByTestId("new-device-notice")).toHaveTextContent("有一台电脑加入了你的账号");
    fireEvent.click(screen.getByTestId("new-device-ok"));
    expect(screen.queryByTestId("new-device-notice")).not.toBeInTheDocument();
    // It goes away by itself, and the account page lists the device.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    join("dev_later", "iPad");
    expect(screen.getByTestId("new-device-notice")).toHaveTextContent("iPad");
    act(() => vi.advanceTimersByTime(NEW_DEVICE_NOTICE_MS));
    expect(screen.queryByTestId("new-device-notice")).not.toBeInTheDocument();
    vi.useRealTimers();
    join("dev_stranger", "Unknown Mac");
    const stranger = within(screen.getByTestId("new-device-notice"));
    fireEvent.click(stranger.getByTestId("new-device-remove"));
    expect(removed).toEqual([]);
    fireEvent.click(screen.getByTestId("settings-remove-confirm"));
    expect(await stranger.findByRole("alert")).toHaveTextContent("还没有确认是否移除，请重试。");
    fireEvent.click(stranger.getByTestId("new-device-remove"));
    fireEvent.click(screen.getByTestId("settings-remove-confirm"));
    await waitFor(() => expect(screen.queryByTestId("new-device-notice")).not.toBeInTheDocument());
    expect(removed).toEqual(["dev_stranger"]);

    // 2. Open Desktop Settings -> Account section: check online/offline/unknown states and active vs removed separation
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:account"));

    expect(screen.getByTestId("settings-active-device:dev_web_current")).toHaveTextContent("在线");
    expect(screen.getByTestId("settings-active-device:dev_client_unknown")).not.toHaveTextContent("在线");
    expect(screen.getByTestId("settings-active-device:dev_client_unknown")).not.toHaveTextContent("离线");
    expect(screen.getByTestId("settings-active-device:dev_machine_offline")).toHaveTextContent("离线");
    expect(screen.queryByTestId("settings-active-device:dev_old_removed")).not.toBeInTheDocument();
    expect(screen.getByTestId("settings-removed-device:dev_old_removed")).toHaveTextContent("已移除");
    expect(screen.getByTestId("settings-pairing-guidance").textContent).not.toMatch(/CPace|SAS|批准|授权/);
    expect(screen.queryByTestId("settings-device-remove:dev_web_current")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-active-device:dev_leftover_1")).not.toBeInTheDocument();
    expect(screen.getByTestId("old-devices-toggle")).toHaveTextContent("旧设备2");
    fireEvent.click(screen.getByTestId("old-devices-toggle"));
    expect(screen.getByTestId("settings-active-device:dev_leftover_1")).toBeInTheDocument();
    expect(removed).toEqual(["dev_stranger"]);

    demo.close();
  });

  it("asks once before this computer runs tasks, and offers it again in Settings after a no", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    let offer: "ask" | "available" | null = "ask";
    const answers: boolean[] = [];
    const listeners = new Set<() => void>();
    const source: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(demo)), demo, {
      localMachineOffer: () => offer,
      answerLocalMachineOffer: async (allow: boolean) => {
        answers.push(allow);
        offer = allow ? null : "available";
        for (const fn of listeners) fn();
      },
      subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
        const ping = () => fn({ type: "machines" });
        listeners.add(ping);
        return () => listeners.delete(ping);
      },
    });
    render(<App initialSource={source} />);

    expect(screen.getByTestId("local-machine-modal")).toHaveTextContent("退出 Bosun 后服务仍会运行");
    fireEvent.click(screen.getByTestId("local-machine-decline-btn"));
    await waitFor(() => expect(screen.queryByTestId("local-machine-modal")).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:machines"));
    fireEvent.click(screen.getByTestId("settings-local-machine-btn"));
    await waitFor(() => expect(screen.queryByTestId("settings-local-machine-btn")).not.toBeInTheDocument());
    expect(answers).toEqual([false, true]);

    demo.close();
  });

  it("gets into an existing account on the desktop by itself, and waits on the sign-in page while none of its devices is there", async () => {
    setDesktopViewport();
    const calls: string[] = [];
    const later = { online: false, gone: false };
    const makeBridge = (sponsorOnline: boolean) =>
      new DesktopBridgeDataSource(
        { baseUrl: "http://127.0.0.1:41236", token: "tok_pair", client: "bosun-desktop" },
        {
          state: {
            connectionState: { kind: "disconnected" },
            authState: { kind: "signed_out" },
            machines: [],
            projects: [],
            threads: [],
            attention: [],
            subtasks: [],
            usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
            settings: { relayUrl: "ws://127.0.0.1:41237/ws", accountUrl: "http://127.0.0.1:41237" },
              toasts: [],
          },
          devices: [],
          threadDetails: {},
        },
        {
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { kind?: string };
            calls.push(body.kind ?? "unknown");
            if (body.kind === "sendEmailOtp") {
              return new Response(JSON.stringify({ ok: true, outcome: { kind: "ok" } }), { status: 200 });
            }
            if (body.kind === "signInEmailOtp") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  outcome: {
                    kind: "enrollmentRequired",
                    accountId: "acc_existing_1",
                    email: "user@example.test",
                    sponsorOnline,
                    sponsorReachable: sponsorOnline,
                    pairV1: true,
                    hasPassphraseVault: false,
                  },
                }),
                { status: 200 },
              );
            }
            // This computer belongs to another login, so it cannot be used without the account.
            if (body.kind === "startLocalUse") {
              return new Response(JSON.stringify({ ok: false, error: "in use", code: "local_in_use" }), { status: 400 });
            }
            if (body.kind === "checkDeviceSponsors") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  outcome: { kind: "deviceSponsors", sponsorOnline: later.online, sponsorReachable: later.online, pairV1: true },
                }),
                { status: 200 },
              );
            }
            if (body.kind === "startDevicePairing") {
              if (later.gone) {
                later.gone = false;
                return new Response(
                  JSON.stringify({
                    ok: false,
                    error: 'Account HTTP error: Account service returned HTTP 409: {"error":"no_sponsor"}',
                    account: { code: "no_sponsor", status: 409 },
                  }),
                  { status: 400 },
                );
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  outcome: {
                    kind: "pairingStarted",
                    pairingId: "rv_desktop_1",
                    sas: "654321",
                    expiresAt: Date.now() + 180_000,
                    autoCompleting: true,
                  },
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ ok: true, outcome: { kind: "ok" } }), { status: 200 });
          },
        },
      );

    const signIn = async () => {
      fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "user@example.test" } });
      fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
      await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeInTheDocument());
      fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "123456" } });
      fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
      return screen.findByTestId("signin-existing-account");
    };

    // 1. A device is there: it goes on without a click, and shows no digits
    later.online = true;
    const bridgeOnline = makeBridge(true);
    const { unmount: unmountOnline } = render(<App initialSource={bridgeOnline} initialSignedIn={false} />);
    await signIn();
    await waitFor(() => expect(calls).toContain("startDevicePairing"));
    expect(document.body.textContent).not.toMatch(/654321|批准|授权/);
    unmountOnline();
    bridgeOnline.close();

    // 2. None is there: it says what it waits for, and is no error
    later.online = false;
    calls.length = 0;
    const bridgeOffline = makeBridge(false);
    const { unmount: unmountOffline } = render(<App initialSource={bridgeOffline} initialSignedIn={false} />);
    const page = await signIn();
    await waitFor(() => expect(page).toHaveAttribute("data-state", "waiting"));
    expect(page).toHaveTextContent("正在等你的其他设备上线");
    expect(screen.queryByTestId("signin-error")).not.toBeInTheDocument();
    expect(calls).not.toContain("startDevicePairing");

    // 3. One comes, and leaves before the request: still the same quiet page
    later.gone = true;
    later.online = true;
    await waitFor(() => expect(later.gone).toBe(false), { timeout: 8_000 });
    await waitFor(() => expect(page).toHaveAttribute("data-state", "waiting"));
    expect(document.body.textContent).not.toMatch(/HTTP|no_sponsor/);

    // 4. It is back: the page goes on without a click
    await waitFor(() => expect(calls.filter(kind => kind === "startDevicePairing")).toHaveLength(2), { timeout: 8_000 });
    unmountOffline();
    bridgeOffline.close();
  }, 25_000);

  it("renders desktop Usage, Settings, Tasks (list/map + TaskOrchestratorModal), and responsive 960px/900px StatusBar cleanly", async () => {
    Object.defineProperty(window, "innerWidth", { value: 960, writable: true, configurable: true });
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // StatusBar renders cleanly at 960px and 900px without duplicating or breaking
    expect(screen.getByTestId("desktop-statusbar")).toBeInTheDocument();
    act(() => {
      Object.defineProperty(window, "innerWidth", { value: 900, writable: true, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByTestId("desktop-statusbar")).toBeInTheDocument();

    act(() => {
      setDesktopViewport();
    });
    // Desktop Usage: single toolbar in DesktopTopBar, zero duplicate header titles
    fireEvent.click(screen.getByTestId("sidebar-usage-btn"));
    expect(screen.getByTestId("usage-view")).toBeInTheDocument();
    expect(screen.queryByText("用量与限额")).not.toBeInTheDocument();

    // Desktop Tasks: list/map switch + TaskOrchestratorModal via primary plus action
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    expect(screen.getByTestId("tasks-desktop-root")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("project-row:remote:github.com/bosun-hq/bosun"));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("task-board-orchestrate"));
    expect(screen.getByTestId("task-orchestrator-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("orchestrator-close"));
    expect(screen.queryByTestId("task-orchestrator-modal")).not.toBeInTheDocument();

    demo.close();
  });

  it("removes only the inner composer textarea focus outline while giving the rounded composer card a quiet focus treatment across new/existing threads, desktop/mobile, and light/dark themes", () => {
    const nodeProcess = Reflect.get(globalThis, "process") as {
      cwd(): string;
      getBuiltinModule(id: string): {
        readFileSync(path: string, encoding: string): string;
        resolve(...paths: string[]): string;
      };
    };
    const fs = nodeProcess.getBuiltinModule("node:fs");
    const path = nodeProcess.getBuiltinModule("node:path");
    const appCss = fs.readFileSync(path.resolve(nodeProcess.cwd(), "src/styles/app.css"), "utf8");
    const tokensCss = fs.readFileSync(path.resolve(nodeProcess.cwd(), "src/styles/tokens.css"), "utf8");

    // 1. CSS contract: keep global keyboard focus-visible indicators intact, suppress only inner `.composer-textarea` ring,
    //    and highlight the outer rounded `.composer-box` surface without changing border width or padding.
    expect(appCss).toMatch(/button:focus-visible,[\s\S]*textarea:focus-visible,[\s\S]*outline:\s*2px solid var\(--focus\)/);
    expect(appCss).toMatch(/\.composer-textarea:focus,\s*\.composer-textarea:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;\s*\}/);
    expect(appCss).toMatch(/\.composer-box--focused,[\s\S]*\.composer-box:has\(\.composer-textarea:focus-visible\)\s*\{[\s\S]*border-color:\s*var\(--composer-focus-border\);[\s\S]*box-shadow:\s*0 0 0 2px var\(--composer-focus-ring\)/);

    const lightBlock = tokensCss.split(':root[data-theme="dark"]')[0] ?? "";
    const darkBlock = tokensCss.split(':root[data-theme="dark"]')[1] ?? "";
    expect(lightBlock).toContain("--composer-focus-border:");
    expect(lightBlock).toContain("--composer-focus-ring:");
    expect(darkBlock).toContain("--composer-focus-border:");
    expect(darkBlock).toContain("--composer-focus-ring:");

    // 2. Runtime focus class toggling on both desktop and mobile, across new and existing threads
    const assertFocusToggle = (expectInitiallyFocused = false) => {
      const card = screen.getByTestId("composer-card");
      const textarea = screen.getByTestId("composer-input");
      if (expectInitiallyFocused) {
        expect(card).toHaveClass("composer-box--focused");
        fireEvent.blur(textarea);
        expect(card).not.toHaveClass("composer-box--focused");
      } else {
        expect(card).not.toHaveClass("composer-box--focused");
      }
      fireEvent.focus(textarea);
      expect(card).toHaveClass("composer-box--focused");
      // Moving focus off the textarea (e.g. to a toolbar button) removes the card editing highlight
      fireEvent.blur(textarea);
      expect(card).not.toHaveClass("composer-box--focused");
    };

    // Desktop: existing thread & new thread (auto-focused on open)
    setDesktopViewport();
    const desktopDemo = new DemoDataSource();
    const { unmount: unmountDesktop } = render(<App initialSource={desktopDemo} />);
    assertFocusToggle(false);
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(screen.getByTestId("new-thread-screen")).toBeInTheDocument();
    assertFocusToggle(true);
    unmountDesktop();
    desktopDemo.close();

    // Mobile: existing thread & new thread (auto-focused on open)
    setMobileViewport();
    const mobileDemo = new DemoDataSource();
    const { unmount: unmountMobile } = render(<App initialSource={mobileDemo} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    assertFocusToggle(false);
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(screen.getByTestId("new-thread-screen")).toBeInTheDocument();
    assertFocusToggle(true);
    unmountMobile();
    mobileDemo.close();
  });

  it("distinguishes zero machines from attached machines with zero runtimes or empty projects without losing drafts or silently switching to scratch", async () => {
    const makeSource = (
      machines: Machine[],
      connectionState: ReturnType<BosunDataSource["connection"]> = "connected",
    ) => {
      const base = new DemoDataSource();
      const created: Parameters<BosunDataSource["createThread"]>[0][] = [];
      const source: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        connection: () => connectionState,
        machines: () => machines,
        threads: () => [],
        attention: () => [],
        createThread: async (input: Parameters<BosunDataSource["createThread"]>[0]) => {
          created.push(input);
          return "thr_created_zero_check";
        },
      });
      return { base, source, created };
    };

    // --- Case 0: Distinguish connecting vs offline vs never-connected when machines is empty ---
    setDesktopViewport();
    const syncingZero = makeSource([], "connecting");
    const { unmount: unmountSyncing } = render(<App initialSource={syncingZero.source} />);
    expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("正在同步机器…");
    expect(screen.queryByTestId("no-runtime-trigger")).not.toBeInTheDocument();
    unmountSyncing();
    syncingZero.base.close();

    const offlineZero = makeSource([], "offline");
    const { unmount: unmountOfflineZero } = render(<App initialSource={offlineZero.source} />);
    expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("中继离线 · 连接机器");
    expect(screen.queryByTestId("no-runtime-trigger")).not.toBeInTheDocument();
    unmountOfflineZero();
    offlineZero.base.close();

    // --- Case 1 (Desktop): Signed-in user with ZERO machines ---
    setDesktopViewport();
    const zeroDesktop = makeSource([]);
    const { unmount: unmountZeroDesktop } = render(<App initialSource={zeroDesktop.source} />);
    const zeroScreen = screen.getByTestId("new-thread-screen");
    // Minimal composer: hide dummy orange pill, empty project picker, workspace rail, and long technical prose
    expect(screen.queryByTestId("no-runtime-trigger")).not.toBeInTheDocument();
    expect(screen.queryByTestId("model-trigger")).not.toBeInTheDocument();
    expect(screen.queryByTestId("new-thread-project-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("workspace-mode-segments")).not.toBeInTheDocument();
    expect(zeroScreen.textContent).not.toContain("bosund");
    // Auto default mode stays intact
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动");

    // Typing text + adding an attachment keeps Send disabled and preserves BOTH text & attachment on Enter and Cmd+Enter
    const zeroInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(zeroInput, { target: { value: "需要执行任务" } });
    fireEvent.paste(zeroInput, {
      clipboardData: {
        files: [new File(["hello"], "spec.txt", { type: "text/plain" })],
        getData: () => "",
      },
    });
    expect(screen.getByTestId("attachment-chip:spec.txt")).toBeInTheDocument();
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    fireEvent.keyDown(zeroInput, { key: "Enter" });
    fireEvent.keyDown(zeroInput, { key: "Enter", metaKey: true });
    expect(zeroDesktop.created).toHaveLength(0);
    expect(zeroInput.value).toBe("需要执行任务");
    expect(screen.getByTestId("attachment-chip:spec.txt")).toBeInTheDocument();

    // Single concise Connect machine action opens real onboarding dialog and preserves draft + attachment
    const machineBtn = screen.getByTestId("new-thread-machine-btn");
    expect(machineBtn).toHaveTextContent("连接机器");
    fireEvent.click(machineBtn);
    const guide = screen.getByTestId("connect-machine-guide");
    expect(guide).toHaveTextContent("bosun join");
    expect(guide.textContent).not.toContain("bosund 并登录");
    fireEvent.click(screen.getByTestId("connect-machine-guide-close"));
    expect(screen.queryByTestId("connect-machine-guide")).not.toBeInTheDocument();
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("需要执行任务");
    expect(screen.getByTestId("attachment-chip:spec.txt")).toBeInTheDocument();

    // Navigating from onboarding dialog to Settings -> Machines and closing Settings ALSO preserves BOTH draft text AND attachments in memory
    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    fireEvent.click(screen.getByTestId("connect-machine-open-settings"));
    expect(screen.getByTestId("settings-machine-page")).toBeInTheDocument();
    expect(screen.getByTestId("settings-connect-machine-btn")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("chat-settings-close"));
    expect(screen.getByTestId("new-thread-screen")).toBeInTheDocument();
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("需要执行任务");
    expect(screen.getByTestId("attachment-chip:spec.txt")).toBeInTheDocument();
    unmountZeroDesktop();
    zeroDesktop.base.close();

    // --- Case 2 (Mobile): Signed-in user with ZERO machines ---
    setMobileViewport();
    const zeroMobile = makeSource([]);
    const { unmount: unmountZeroMobile } = render(<App initialSource={zeroMobile.source} />);
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    const mobileScreen = screen.getByTestId("new-thread-screen");
    expect(screen.queryByTestId("no-runtime-trigger")).not.toBeInTheDocument();
    expect(screen.queryByTestId("new-thread-project-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("workspace-mode-segments")).not.toBeInTheDocument();
    expect(mobileScreen.textContent).not.toContain("bosund");
    const mobileInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(mobileInput, { target: { value: "移动端草稿" } });
    fireEvent.paste(mobileInput, {
      clipboardData: {
        files: [new File(["mob"], "mobile.txt", { type: "text/plain" })],
        getData: () => "",
      },
    });
    expect(screen.getByTestId("attachment-chip:mobile.txt")).toBeInTheDocument();
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    fireEvent.keyDown(mobileInput, { key: "Enter" });
    fireEvent.keyDown(mobileInput, { key: "Enter", metaKey: true });
    expect(zeroMobile.created).toHaveLength(0);
    expect(mobileInput.value).toBe("移动端草稿");
    expect(screen.getByTestId("attachment-chip:mobile.txt")).toBeInTheDocument();

    // Clicking Connect machine opens in-place mobile BottomSheet guide and closing keeps draft + attachment intact
    expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("连接机器");
    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    const mobileGuide = screen.getByTestId("connect-machine-guide");
    expect(mobileGuide).toHaveTextContent("bosun join");
    fireEvent.click(screen.getByTestId("connect-machine-guide-close"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("移动端草稿");
    expect(screen.getByTestId("attachment-chip:mobile.txt")).toBeInTheDocument();

    // Navigating via guide to Mobile Settings and back to NewThread ALSO preserves text + attachment
    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    fireEvent.click(screen.getByTestId("connect-machine-open-settings"));
    expect(screen.getByTestId("settings-tab")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("tab:threads"));
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("移动端草稿");
    expect(screen.getByTestId("attachment-chip:mobile.txt")).toBeInTheDocument();
    unmountZeroMobile();
    zeroMobile.base.close();

    // --- Case 3 (Desktop): Attached machine with ZERO usable runtimes -> working orange setup pill + disabled send ---
    setDesktopViewport();
    const noRuntimeMachine: Machine = {
      id: "dev_no_rt",
      name: "Workstation Mini",
      os: "macOS",
      online: true,
      lastSeen: "刚刚",
      projects: [],
      runtimes: [
        { id: "claude", version: "2.1.48", login: "logged_out", healthy: true, accountCount: 0, limits: [] },
      ],
    };
    const attachedNoRt = makeSource([noRuntimeMachine]);
    const { unmount: unmountNoRt } = render(<App initialSource={attachedNoRt.source} />);
    const noRtPill = screen.getByTestId("no-runtime-trigger");
    expect(noRtPill).toHaveTextContent("去机器页启用或登录");
    expect(screen.queryByTestId("new-thread-project-btn")).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "无运行时草稿" } });
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Enter" });
    expect(attachedNoRt.created).toHaveLength(0);
    // Clicking orange setup pill navigates to that machine's settings page, and closing restores draft
    fireEvent.click(noRtPill);
    expect(screen.getByTestId("settings-machine-page")).toBeInTheDocument();
    expect(screen.getByTestId("settings-machine-crumb")).toHaveTextContent("Workstation Mini");
    fireEvent.click(screen.getByTestId("chat-settings-close"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("无运行时草稿");
    unmountNoRt();
    attachedNoRt.base.close();

    // --- Case 4 (Desktop): Attached machine with usable runtime and ZERO registered projects ---
    const emptyProjectsMachine: Machine = {
      id: "dev_empty_proj",
      name: "Clean Linux Box",
      os: "Linux",
      online: true,
      lastSeen: "刚刚",
      projects: [],
      runtimes: [
        {
          id: "claude",
          version: "2.1.48",
          login: "logged_in",
          healthy: true,
          accountCount: 1,
          limits: [],
          models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", default: true }],
        },
      ],
    };
    const emptyProj = makeSource([emptyProjectsMachine]);
    const { unmount: unmountEmptyProj } = render(<App initialSource={emptyProj.source} />);
    expect(screen.queryByTestId("no-runtime-trigger")).not.toBeInTheDocument();
    expect(screen.getByTestId("model-trigger")).toHaveTextContent("Claude Sonnet 4.6");
    // No misleading empty project picker
    expect(screen.queryByTestId("new-thread-project-btn")).not.toBeInTheDocument();

    // Without any repository there is nothing to pick, so the session is a scratch one and says so.
    expect(screen.getByTestId("new-thread-scratch-only")).toHaveTextContent("临时对话");
    const emptyProjInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(emptyProjInput, { target: { value: "项目内重构" } });
    expect(screen.getByTestId("send-btn")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("send-btn"));
    await waitFor(() => {
      expect(emptyProj.created).toHaveLength(1);
    });
    expect(emptyProj.created[0]?.machineId).toBe("dev_empty_proj");
    expect(emptyProj.created[0]?.workspaceMode).toBe("scratch");
    expect(emptyProj.created[0]?.projectId).toBeUndefined();
    unmountEmptyProj();
    emptyProj.base.close();
  });

  it("isolates unsent text and attachments per thread and clears them on send or sign-out", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    // Attach file + draft text on thread 1 (`thr_web_push`)
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    const input1 = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input1, { target: { value: "线程一草稿" } });
    fireEvent.paste(input1, {
      clipboardData: {
        files: [new File(["t1"], "thread1.txt", { type: "text/plain" })],
        getData: () => "",
      },
    });
    expect(screen.getByTestId("attachment-chip:thread1.txt")).toBeInTheDocument();

    // Switch to thread 2 (`thr_kv_cache`) -> thread 1 draft & attachment MUST NOT leak!
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByTestId("attachment-chip:thread1.txt")).not.toBeInTheDocument();

    // Add distinct draft + attachment on thread 2, open Settings and return -> thread 2 preserved
    const input2 = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input2, { target: { value: "线程二草稿" } });
    fireEvent.paste(input2, {
      clipboardData: {
        files: [new File(["t2"], "thread2.txt", { type: "text/plain" })],
        getData: () => "",
      },
    });
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("chat-settings-close"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("线程二草稿");
    expect(screen.getByTestId("attachment-chip:thread2.txt")).toBeInTheDocument();

    // Switch back to thread 1 -> thread 1 draft & attachment still intact, thread 2 isolated
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("线程一草稿");
    expect(screen.getByTestId("attachment-chip:thread1.txt")).toBeInTheDocument();
    expect(screen.queryByTestId("attachment-chip:thread2.txt")).not.toBeInTheDocument();

    // New thread screen starts clean (neither thread's draft leaks), and its own attachment clears on sign-out
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByTestId("attachment-chip:thread1.txt")).not.toBeInTheDocument();
    const newInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(newInput, { target: { value: "新对话草稿" } });
    fireEvent.paste(newInput, {
      clipboardData: {
        files: [new File(["new"], "new-draft.txt", { type: "text/plain" })],
        getData: () => "",
      },
    });
    expect(screen.getByTestId("attachment-chip:new-draft.txt")).toBeInTheDocument();

    // Send on thread 2 clears thread 2's draft & attachment while leaving thread 1 untouched
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    fireEvent.click(screen.getByTestId("send-btn"));
    await waitFor(() => {
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
      expect(screen.queryByTestId("attachment-chip:thread2.txt")).not.toBeInTheDocument();
    });

    // Sign out clears remaining unsent drafts & attachments
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:account"));
    fireEvent.click(screen.getByTestId("switch-signin-btn"));
    expect(screen.getByTestId("signin-screen")).toBeInTheDocument();

    demo.close();
  });

  it("renders compact self-start settings tabs, real notification controls, and reliable Web Push state across remount/retry/unsubscribe/denied/offline/absent", async () => {
    // 1. Verify compact intrinsic-width self-start CSS contract for Settings tabs (without breaking Usage/Tasks)
    const nodeProcess = Reflect.get(globalThis, "process") as {
      cwd(): string;
      getBuiltinModule(id: string): {
        readFileSync(path: string, encoding: string): string;
        resolve(...paths: string[]): string;
      };
    };
    const fs = nodeProcess.getBuiltinModule("node:fs");
    const path = nodeProcess.getBuiltinModule("node:path");
    const appCss = fs.readFileSync(path.resolve(nodeProcess.cwd(), "src/styles/app.css"), "utf8");
    expect(appCss).toMatch(/\.bosun-settings-panel \.bosun-usage-seggroup\s*\{[\s\S]*align-self:\s*flex-start;[\s\S]*width:\s*fit-content;[\s\S]*max-width:\s*100%;[\s\S]*overflow-x:\s*auto;/);

    // Save/restore mocked globals safely so zero OS prompts or external requests ever happen
    const origNotification = Reflect.get(globalThis, "Notification");
    const origPushManager = Reflect.get(window, "PushManager");
    const origServiceWorkerDesc = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

    let mockPermission: NotificationPermission = "default";
    let nextRequestPermission: NotificationPermission = "granted";
    let currentSubscription: {
      toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
      unsubscribe: () => Promise<boolean>;
    } | null = null;
    let unsubscribedCalls = 0;

    const makeMockSub = () => ({
      toJSON: () => ({
        endpoint: "https://push.local.test/sub/1",
        keys: { p256dh: "mock_p256dh", auth: "mock_auth" },
      }),
      unsubscribe: async () => {
        unsubscribedCalls++;
        currentSubscription = null;
        return true;
      },
    });

    const MockNotification = {
      get permission(): NotificationPermission {
        return mockPermission;
      },
      requestPermission: async (): Promise<NotificationPermission> => {
        mockPermission = nextRequestPermission;
        return mockPermission;
      },
    };
    Object.defineProperty(globalThis, "Notification", { value: MockNotification, configurable: true, writable: true });
    Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true, writable: true });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
        ready: Promise.resolve({
          pushManager: {
            getSubscription: async () => currentSubscription,
            subscribe: async () => {
              currentSubscription = makeMockSub();
              return currentSubscription;
            },
          },
        }),
      },
    });

    try {
      setDesktopViewport();

      // 2. Absent `registerWebPush` (e.g. desktop bridge): toggle MUST be disabled and never fake success
      const baseNoPush = new DemoDataSource();
      const noPushSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(baseNoPush)), baseNoPush, {
        mode: "live" as const,
        registerWebPush: undefined,
        getWebPushCapability: undefined,
        getRegisteredWebPush: undefined,
      });
      const { unmount: unmountNoPush } = render(<App initialSource={noPushSource} />);
      fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
      fireEvent.click(screen.getByTestId("settings-nav:chat"));
      fireEvent.click(screen.getByTestId("settings-tab:notifications"));
      expect(screen.getByTestId("web-push-toggle")).toBeDisabled();
      expect(screen.getByTestId("notify-lockscreen-note")).toBeInTheDocument();
      unmountNoPush();
      baseNoPush.close();

      // 3. Real live-like source with mocked registerWebPush: timeout/false -> retry -> persist across remount -> unsubscribe failure/retry -> denied/refresh -> offline
      const baseLive = new DemoDataSource();
      let connState: "connected" | "offline" = "connected";
      let nextRegisterResult = false;
      let registeredPayload: { endpoint: string; p256dh: string; auth: string } | null = null;
      const registerCalls: ({ endpoint: string; p256dh: string; auth: string } | null)[] = [];
      const livePushSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(baseLive)), baseLive, {
        mode: "live" as const,
        connection: () => connState,
        getWebPushCapability: () => ({ supported: true, vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" }),
        getRegisteredWebPush: () => registeredPayload,
        registerWebPush: async (payload: { endpoint: string; p256dh: string; auth: string } | null) => {
          registerCalls.push(payload);
          if (connState !== "connected") return false;
          if (!nextRegisterResult) return false;
          registeredPayload = payload;
          return true;
        },
      });

      const { unmount: unmountLive } = render(<App initialSource={livePushSource} />);
      // Open a thread first so per-thread mute row renders in Notifications
      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
      fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
      fireEvent.click(screen.getByTestId("settings-nav:chat"));
      fireEvent.click(screen.getByTestId("settings-tab:notifications"));

      // Real controls present: compact tabs, permission status, content privacy toggle, current thread mute, lockscreen note
      expect(screen.getByTestId("settings-tab")).toBeInTheDocument();
      expect(screen.getByTestId("web-push-permission")).toHaveTextContent("未询问");
      const contentToggle = screen.getByTestId("notify-content-toggle");
      expect(contentToggle).toHaveAttribute("aria-checked", "false");
      fireEvent.click(contentToggle);
      expect(contentToggle).toHaveAttribute("aria-checked", "true");

      // Per-thread mute toggle works and lists muted thread with unmute button
      fireEvent.click(screen.getByTestId("notify-mute-current"));
      expect(screen.getByTestId("notify-mute-current")).toHaveAttribute("aria-checked", "true");
      expect(screen.getByTestId("unmute:thr_web_push")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("unmute:thr_web_push"));
      expect(screen.getByTestId("notify-mute-current")).toHaveAttribute("aria-checked", "false");

      // Denied permission -> toggle disabled; changing permission to granted + clicking Refresh updates live state!
      nextRequestPermission = "denied";
      fireEvent.click(screen.getByTestId("notify-permission-btn"));
      await waitFor(() => {
        expect(screen.getByTestId("web-push-permission")).toHaveTextContent("已拒绝");
        expect(screen.getByTestId("web-push-toggle")).toBeDisabled();
      });
      mockPermission = "granted";
      fireEvent.click(screen.getByTestId("web-push-refresh"));
      await waitFor(() => {
        expect(screen.getByTestId("web-push-permission")).toHaveTextContent("已允许");
        expect(screen.getByTestId("web-push-toggle")).not.toBeDisabled();
      });

      // Enable when relay returns false (e.g. ACK timeout/rejected) -> stays OFF with error + Retry
      nextRegisterResult = false;
      fireEvent.click(screen.getByTestId("web-push-toggle"));
      await waitFor(() => {
        expect(screen.getByTestId("web-push-error")).toBeInTheDocument();
        expect(screen.getByTestId("web-push-retry")).toBeInTheDocument();
        expect(screen.getByTestId("web-push-toggle")).toHaveAttribute("aria-checked", "false");
      });

      // Retry when relay confirms -> flips ON cleanly!
      nextRegisterResult = true;
      fireEvent.click(screen.getByTestId("web-push-retry"));
      await waitFor(() => {
        expect(screen.getByTestId("web-push-toggle")).toHaveAttribute("aria-checked", "true");
        expect(screen.queryByTestId("web-push-error")).not.toBeInTheDocument();
      });

      // Close Settings and reopen Notifications (full remount!) -> MUST stay ON (never reset to false!)
      fireEvent.click(screen.getByTestId("chat-settings-close"));
      fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
      fireEvent.click(screen.getByTestId("settings-nav:chat"));
      fireEvent.click(screen.getByTestId("settings-tab:notifications"));
      expect(screen.getByTestId("web-push-toggle")).toHaveAttribute("aria-checked", "true");

      // Unsubscribe when offline -> fails honestly, stays ON, offers Retry
      connState = "offline";
      fireEvent.click(screen.getByTestId("web-push-toggle"));
      await waitFor(() => {
        expect(screen.getByTestId("web-push-error")).toHaveTextContent("连接已断开");
        expect(screen.getByTestId("web-push-toggle")).toHaveAttribute("aria-checked", "true");
        expect(screen.getByTestId("web-push-retry")).toBeInTheDocument();
      });

      // Reconnect + retry unsubscribe -> flips OFF and unsubscribes browser PushSubscription!
      connState = "connected";
      nextRegisterResult = true;
      fireEvent.click(screen.getByTestId("web-push-retry"));
      await waitFor(() => {
        expect(screen.getByTestId("web-push-toggle")).toHaveAttribute("aria-checked", "false");
        expect(registeredPayload).toBeNull();
      });
      expect(unsubscribedCalls).toBeGreaterThanOrEqual(1);
      expect(registerCalls.some(c => c === null)).toBe(true);

      // Stale ACK timeout -> actionable Retry calls reconnectForWebPush() before succeeding on fresh connection,
      // and rapid double-clicks are guarded against concurrent mutations!
      let staleSession = false;
      let reconnectCalls = 0;
      let slowResolve: ((ok: boolean) => void) | null = null;
      let slowCalls = 0;
      const staleBase = new DemoDataSource();
      const staleSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(staleBase)), staleBase, {
        mode: "live" as const,
        accountId: "acc_push_stale",
        deviceId: "dev_push_stale",
        connection: () => "connected" as const,
        getWebPushCapability: () => ({ supported: true, vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" }),
        getRegisteredWebPush: () => null,
        isWebPushSessionStale: () => staleSession,
        reconnectForWebPush: async () => {
          reconnectCalls++;
          staleSession = false;
          return true;
        },
        registerWebPush: async () => {
          slowCalls++;
          if (slowCalls === 1) {
            return new Promise<boolean>(res => {
              slowResolve = res;
            });
          }
          return true;
        },
      });
      unmountLive();
      baseLive.close();

      const { unmount: unmountStale } = render(<App initialSource={staleSource} />);
      fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
      fireEvent.click(screen.getByTestId("settings-nav:chat"));
      fireEvent.click(screen.getByTestId("settings-tab:notifications"));
      // Double-click toggle while first attempt is pending -> guarded to 1 call
      fireEvent.click(screen.getByTestId("web-push-toggle"));
      fireEvent.click(screen.getByTestId("web-push-toggle"));
      await waitFor(() => expect(slowCalls).toBe(1));
      staleSession = true;
      act(() => {
        slowResolve?.(false);
      });
      await waitFor(() => {
        expect(screen.getByTestId("web-push-error")).toHaveTextContent("超时");
        expect(screen.getByTestId("web-push-retry")).toBeInTheDocument();
      });
      // Clicking Retry triggers reconnectForWebPush() and then succeeds on the fresh connection
      fireEvent.click(screen.getByTestId("web-push-retry"));
      await waitFor(() => {
        expect(reconnectCalls).toBe(1);
        expect(screen.getByTestId("web-push-toggle")).toHaveAttribute("aria-checked", "true");
      });
      unmountStale();
      staleBase.close();
    } finally {
      Object.defineProperty(globalThis, "Notification", { value: origNotification, configurable: true, writable: true });
      Object.defineProperty(window, "PushManager", { value: origPushManager, configurable: true, writable: true });
      if (origServiceWorkerDesc) {
        Object.defineProperty(navigator, "serviceWorker", origServiceWorkerDesc);
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker");
      }
    }
  });

  it("opens every item that waits for the person in turn with ⌘⇧A, also from another conversation", () => {
    setDesktopViewport();
    const source = new DemoDataSource();
    const waiting = source.attentionItems();
    expect(new Set(waiting.map(item => item.threadId)).size).toBeGreaterThan(1);
    render(<App initialSource={source} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    const opened = vi.spyOn(source, "markThreadRead");
    for (const item of [...waiting, waiting[0]!]) {
      fireEvent.keyDown(window, { key: "A", code: "KeyA", metaKey: true, shiftKey: true });
      expect(opened).toHaveBeenLastCalledWith(item.threadId);
      expect(screen.getAllByText(source.thread(item.threadId)!.summary.title).length).toBeGreaterThan(0);
    }
  });

  it("wires notifyShowContent and account-isolated thread mute into real local incoming alerts on desktop and mobile", async () => {
    const makeAlertSource = (accountId: string) => {
      const base = new DemoDataSource();
      const extra: import("@bosun/client-core").AttentionItem[] = [];
      const listeners = new Set<(ev: import("@bosun/client-core").DataEvent) => void>();
      const source: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        accountId,
        deviceId: `dev_${accountId}`,
        attentionItems: () => [...extra, ...base.attentionItems()],
        subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
          listeners.add(fn);
          const unsub = base.subscribe(fn);
          return () => {
            listeners.delete(fn);
            unsub();
          };
        },
      });
      const pushAlert = (id: string, threadId: string, title: string, subtitle: string) => {
        extra.unshift({
          id,
          threadId,
          threadTitle: title,
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtime: "Claude Code",
          kind: "approval",
          itemId: `itm_${id}`,
          title,
          subtitle,
          ts: Date.now(),
        });
        for (const l of listeners) l({ type: "threads" });
      };
      return { base, source, pushAlert };
    };

    // 1. Desktop: default notifyShowContent=false hides title/command plaintext; toggling true reveals locally; muting suppresses!
    setDesktopViewport();
    const accA = makeAlertSource("acc_alpha");
    const { unmount: unmountA } = render(<App initialSource={accA.source} />);
    // Stay on thr_kv_cache so an alert for thr_web_push arrives on a background thread
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));

    act(() => {
      accA.pushAlert("att_secret_1", "thr_web_push", "Secret PR Thread", "rm -rf /sensitive/command");
    });
    const banner1 = await screen.findByTestId("notify-banner:att_secret_1");
    expect(banner1).toHaveTextContent("有新的待处理提醒");
    expect(banner1.textContent).not.toContain("Secret PR Thread");
    expect(banner1.textContent).not.toContain("rm -rf /sensitive/command");

    // Enable `notifyShowContent` in Settings -> local banner immediately shows content!
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:chat"));
    fireEvent.click(screen.getByTestId("settings-tab:notifications"));
    fireEvent.click(screen.getByTestId("notify-content-toggle"));
    expect(screen.getByTestId("notify-banner:att_secret_1")).toHaveTextContent("Secret PR Thread");
    expect(screen.getByTestId("notify-banner:att_secret_1")).toHaveTextContent("rm -rf /sensitive/command");

    // Mute thr_web_push right from the banner -> dismisses & suppresses subsequent alerts for thr_web_push under acc_alpha!
    fireEvent.click(screen.getByTestId("notify-banner-mute:att_secret_1"));
    expect(screen.queryByTestId("notify-banner:att_secret_1")).not.toBeInTheDocument();
    act(() => {
      accA.pushAlert("att_muted_2", "thr_web_push", "Muted Followup", "should be suppressed");
    });
    expect(screen.queryByTestId("notify-banner:att_muted_2")).not.toBeInTheDocument();

    // Unmute in Settings -> subsequent alert for thr_web_push appears again!
    fireEvent.click(screen.getByTestId("unmute:thr_web_push"));
    act(() => {
      accA.pushAlert("att_unmuted_3", "thr_web_push", "Unmuted Alert", "visible again");
    });
    expect(await screen.findByTestId("notify-banner:att_unmuted_3")).toHaveTextContent("Unmuted Alert");

    // Re-mute thr_web_push under acc_alpha before switching to acc_beta to test account isolation!
    fireEvent.click(screen.getByTestId("notify-banner-mute:att_unmuted_3"));
    unmountA();
    accA.base.close();

    // 2. Mobile under a DIFFERENT account (`acc_beta`) with NO localStorage reset between accounts:
    // acc_alpha's mute AND acc_alpha's notifyShowContent opt-in MUST NOT leak to acc_beta!
    setMobileViewport();
    const accB = makeAlertSource("acc_beta");
    const { unmount: unmountB } = render(<App initialSource={accB.source} />);
    act(() => {
      accB.pushAlert("att_beta_1", "thr_web_push", "Beta Account Alert", "isolated from alpha mute");
    });
    const betaBanner = await screen.findByTestId("notify-banner:att_beta_1");
    expect(betaBanner).toHaveTextContent("有新的待处理提醒");
    expect(betaBanner.textContent).not.toContain("Beta Account Alert");
    expect(betaBanner.textContent).not.toContain("isolated from alpha mute");

    // Account B opts in locally via mobile Settings -> Notifications, and sees its own alert content
    fireEvent.click(screen.getByTestId("tab:settings"));
    fireEvent.click(screen.getByTestId("settings-row-notifications"));
    expect(screen.getByTestId("notify-content-toggle")).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByTestId("notify-content-toggle"));
    expect(screen.getByTestId("notify-banner:att_beta_1")).toHaveTextContent("Beta Account Alert");
    expect(screen.getByTestId("notify-banner:att_beta_1")).toHaveTextContent("isolated from alpha mute");
    unmountB();
    accB.base.close();

    // 3. A third account (`acc_gamma`) on the same device STILL defaults to private with no reset
    setDesktopViewport();
    const accC = makeAlertSource("acc_gamma");
    const { unmount: unmountC } = render(<App initialSource={accC.source} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    act(() => {
      accC.pushAlert("att_gamma_1", "thr_web_push", "Gamma Private Alert", "secret gamma command");
    });
    const gammaBanner = await screen.findByTestId("notify-banner:att_gamma_1");
    expect(gammaBanner).toHaveTextContent("有新的待处理提醒");
    expect(gammaBanner.textContent).not.toContain("Gamma Private Alert");
    expect(gammaBanner.textContent).not.toContain("secret gamma command");
    unmountC();
    accC.base.close();
  });

  it("bounds serviceWorker.ready so an absent or hanging registration recovers instead of hanging forever", async () => {
    const origNotification = Reflect.get(globalThis, "Notification");
    const origPushManager = Reflect.get(window, "PushManager");
    const origSwDesc = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

    Object.defineProperty(globalThis, "Notification", {
      value: { permission: "granted", requestPermission: async () => "granted" },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "PushManager", {
      value: function PushManager() {},
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
        // Never settles (simulates failed/missing SW registration)
        ready: new Promise(() => {}),
      },
    });

    const base = new DemoDataSource();
    const hangingSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      mode: "live" as const,
      connection: () => "connected" as const,
      getWebPushCapability: () => ({ supported: true, vapidPublicKey: "BTestKey" }),
      getRegisteredWebPush: () => null,
      registerWebPush: async () => true,
    });

    function Harness() {
      const push = useWebPush(hangingSource, "https://relay.bosun.test", undefined, 30);
      return (
        <div>
          <span data-testid="sw-checking">{String(push.checking)}</span>
          <span data-testid="sw-pending">{String(push.pending)}</span>
          <span data-testid="sw-error">{push.errorMessage ?? ""}</span>
          <button type="button" data-testid="sw-enable" onClick={() => void push.enable()}>enable</button>
        </div>
      );
    }

    try {
      const { unmount } = render(<Harness />);
      await waitFor(() => {
        expect(screen.getByTestId("sw-checking")).toHaveTextContent("false");
        expect(screen.getByTestId("sw-error")).toHaveTextContent("后台服务未就绪");
      });
      fireEvent.click(screen.getByTestId("sw-enable"));
      await waitFor(() => {
        expect(screen.getByTestId("sw-pending")).toHaveTextContent("false");
        expect(screen.getByTestId("sw-error")).toHaveTextContent("后台服务未就绪");
      });
      unmount();
    } finally {
      base.close();
      Object.defineProperty(globalThis, "Notification", { value: origNotification, configurable: true, writable: true });
      Object.defineProperty(window, "PushManager", { value: origPushManager, configurable: true, writable: true });
      if (origSwDesc) Object.defineProperty(navigator, "serviceWorker", origSwDesc);
      else Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  it("shows why a new thread was refused and keeps the draft", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    demo.createThread = async () => {
      throw new Error("bad_thread_id");
    };
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("消息发送失败。bad_thread_id");
    expect(input.value).toBe("你好");
  });

  it("opens and visibly focuses New Thread from sidebar, ⌘N, ⌘K, mobile, already-on-draft, zero threads, and zero machines without losing drafts", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    let createCalls = 0;
    const origCreate = demo.createThread.bind(demo);
    demo.createThread = async input => {
      createCalls++;
      return origCreate(input);
    };

    const { unmount } = render(<App initialSource={demo} />);
    // 1. Sidebar click opens New Thread and focuses composer
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);

    // Type draft + attach file, then blur composer
    fireEvent.change(input, { target: { value: "保留草稿不要丢失" } });
    const fileInput = screen.getByTestId("mobile-composer").querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["notes"], "draft-plan.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(screen.getByTestId("attachment-chip:draft-plan.txt")).toBeInTheDocument();
    input.blur();
    expect(document.activeElement).not.toBe(input);

    // 2. Clicking sidebar New Thread AGAIN while ALREADY on draft focuses composer with visible pulse, preserves draft & attachment, never creates duplicates!
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(document.activeElement).toBe(input);
    expect(screen.getByTestId("composer-card")).toHaveAttribute("data-focus-pulse", "true");
    expect(input.value).toBe("保留草稿不要丢失");
    expect(screen.getByTestId("attachment-chip:draft-plan.txt")).toBeInTheDocument();
    expect(createCalls).toBe(0);

    // 3. ⌘N from inside Settings closes Settings, opens New Thread, preserves draft & focuses composer
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    expect(screen.getByTestId("chat-settings")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(screen.queryByTestId("chat-settings")).not.toBeInTheDocument();
    const inputAfterShortcut = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(inputAfterShortcut);
    expect(inputAfterShortcut.value).toBe("保留草稿不要丢失");

    // 4. ⌘K Command Palette -> 新建线程 closes palette and focuses composer
    inputAfterShortcut.blur();
    fireEvent.click(screen.getByTestId("desktop-search-btn"));
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("palette:command:new-thread"));
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId("composer-input"));
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("保留草稿不要丢失");
    expect(createCalls).toBe(0);
    unmount();
    demo.close();

    // 5. Zero threads AND zero machines: already on NewThreadScreen; clicking sidebar New Thread focuses composer & keeps machine setup actionable
    const emptyBase = new DemoDataSource();
    const zeroSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(emptyBase)), emptyBase, {
      machines: () => [],
      threads: () => [],
      attentionItems: () => [],
      subtasks: () => [],
    });
    const { unmount: unmountZero } = render(<App initialSource={zeroSource} />);
    const zeroInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(zeroInput, { target: { value: "零机器草稿" } });
    zeroInput.blur();
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(document.activeElement).toBe(zeroInput);
    expect(screen.getByTestId("composer-card")).toHaveAttribute("data-focus-pulse", "true");
    expect(zeroInput.value).toBe("零机器草稿");
    // Machine setup guide remains actionable
    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    expect(screen.getByTestId("connect-machine-guide")).toBeInTheDocument();
    unmountZero();
    emptyBase.close();

    // 6. Mobile: tapping '+' opens New Thread and focuses composer
    setMobileViewport();
    const mobileDemo = new DemoDataSource();
    const { unmount: unmountMobile } = render(<App initialSource={mobileDemo} />);
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(document.activeElement).toBe(screen.getByTestId("composer-input"));
    unmountMobile();
    mobileDemo.close();
  });

  it("restores NSH CommandPalette (populated query, message hit routing, Escape/IME, rerender retention), portaled ChoiceSelect Escape layering, and zero-machine Tasks guidance", async () => {
    setDesktopViewport();
    const base = new DemoDataSource();
    const listeners = new Set<(ev: import("@bosun/client-core").DataEvent) => void>();
    const liveDemo: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
        listeners.add(fn);
        const unsub = base.subscribe(fn);
        return () => {
          listeners.delete(fn);
          unsub();
        };
      },
    });

    const { unmount } = render(<App initialSource={liveDemo} />);

    // Open ⌘K Command Palette from a focused button -> verify Shift+Tab stays trapped inside modal & Escape restores prior focus!
    const searchBtn = screen.getByTestId("desktop-search-btn");
    searchBtn.focus();
    fireEvent.click(searchBtn);
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    expect(screen.getByTestId("palette-section:recent")).toHaveTextContent("最近线程");
    expect(screen.getByTestId("palette-section:commands")).toHaveTextContent("命令");

    const searchInput = screen.getByTestId("command-palette-input") as HTMLInputElement;
    searchInput.focus();
    // Shift+Tab from the search input MUST stay inside the palette dialog (never escaping to status-connection behind modal!)
    fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true });
    expect(screen.getByTestId("command-palette").contains(document.activeElement)).toBe(true);
    searchInput.focus();

    // Pressing Escape dismisses the palette AND restores focus to the prior trigger button (never leaving focus on BODY)
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(searchBtn);
    });

    // Reopen palette to test populated query, message hit routing, IME guard, and rerender preservation
    fireEvent.click(searchBtn);
    const searchInputLive = screen.getByTestId("command-palette-input") as HTMLInputElement;
    searchInputLive.focus();
    fireEvent.change(searchInputLive, { target: { value: "KV" } });

    // Background source tick rerender MUST preserve both typed query and input focus!
    act(() => {
      for (const l of listeners) l({ type: "threads" });
    });
    expect((screen.getByTestId("command-palette-input") as HTMLInputElement).value).toBe("KV");
    expect(document.activeElement).toBe(screen.getByTestId("command-palette-input"));

    // Shows matching threads & real message hits; archive filter lives inside the compact filter popover
    expect(screen.getByTestId("palette-section:threads")).toHaveTextContent("线程");
    expect(screen.getByTestId("palette-section:messages")).toBeInTheDocument();
    expect(screen.getByTestId("palette-filter-toggle")).toBeInTheDocument();
    const firstMsgHit = screen
      .getByTestId("palette-section:messages")
      .querySelector('[data-testid^="match:"]') as HTMLElement | null;
    expect(firstMsgHit).not.toBeNull();

    // IME composition guard: ArrowDown / Enter / Escape while composing do NOT close or execute
    fireEvent.compositionStart(searchInputLive);
    fireEvent.keyDown(searchInputLive, { key: "Enter" });
    fireEvent.keyDown(searchInputLive, { key: "Escape" });
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    fireEvent.compositionEnd(searchInputLive);

    // Clicking a real message hit navigates directly to that thread and closes palette
    fireEvent.click(firstMsgHit!);
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
    expect(screen.getByTestId("thread-screen")).toBeInTheDocument();

    // Reopen palette: non-matching query shows clean empty message, Clear restores focus, Enter runs selected command
    fireEvent.click(screen.getByTestId("desktop-search-btn"));
    const searchInput2 = screen.getByTestId("command-palette-input") as HTMLInputElement;
    fireEvent.change(searchInput2, { target: { value: "zzzz_no_such_match_999" } });
    expect(screen.getByTestId("palette-no-messages")).toHaveTextContent("没有匹配的消息");
    fireEvent.click(screen.getByTestId("search-clear"));
    expect(searchInput2.value).toBe("");
    expect(document.activeElement).toBe(searchInput2);
    fireEvent.change(searchInput2, { target: { value: "打开任务" } });
    expect(screen.getByTestId("palette:command:tasks")).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(searchInput2, { key: "Enter" });
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
    expect(screen.getByTestId("task-board")).toBeInTheDocument();
    expect(screen.getByTestId("page-title")).toHaveTextContent("任务");

    // Open TaskOrchestratorModal -> ZERO native <select>; ChoiceSelect is portaled to document.body & Escape closes ONLY the dropdown!
    fireEvent.click(screen.getByTestId("project-row:remote:github.com/bosun-hq/bosun"));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("task-board-orchestrate"));
    expect(screen.getByTestId("task-orchestrator-modal")).toBeInTheDocument();
    expect(document.querySelectorAll("select").length).toBe(0);
    const leadMachineCombo = screen.getByTestId("orchestrator-lead-machine");
    expect(leadMachineCombo).toHaveAttribute("role", "combobox");
    fireEvent.click(leadMachineCombo);
    const leadMenu = screen.getByTestId("orchestrator-lead-machine:menu");
    expect(leadMenu.parentElement).toBe(document.body);
    // First Escape closes ONLY the ChoiceSelect popover, NOT the TaskOrchestratorModal!
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("orchestrator-lead-machine:menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("task-orchestrator-modal")).toBeInTheDocument();
    // Second Escape closes the modal cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("task-orchestrator-modal")).not.toBeInTheDocument();

    // Open Settings -> Machines -> ZERO native <select>; Escape closes ONLY open ChoiceSelect, NOT Settings!
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:machines"));
    expect(document.querySelectorAll("select").length).toBe(0);
    const cleanupCombo = screen.getByTestId("settings-workspace-cleanup");
    fireEvent.click(cleanupCombo);
    const cleanupMenu = screen.getByTestId("settings-workspace-cleanup:menu");
    expect(cleanupMenu.parentElement).toBe(document.body);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("settings-workspace-cleanup:menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-settings")).toBeInTheDocument();
    // Reopen and pick 6h
    fireEvent.click(cleanupCombo);
    fireEvent.click(screen.getByTestId("settings-workspace-cleanup:6h"));
    expect(screen.getByTestId("settings-workspace-cleanup")).toHaveTextContent("6 小时后");
    fireEvent.click(screen.getByTestId("chat-settings-close"));

    // Verify CSS hygiene: inner composite & palette inputs + standalone .field/.bosun-orch-textarea use rounded focus ring,
    // while global button/a/:focus-visible remains intact (no blanket focus suppression)
    const nodeProcess = Reflect.get(globalThis, "process") as {
      cwd: () => string;
      getBuiltinModule: (id: string) => unknown;
    };
    const fsMod = nodeProcess.getBuiltinModule("node:fs") as { readFileSync: (p: string, enc: string) => string };
    const pathMod = nodeProcess.getBuiltinModule("node:path") as { resolve: (...parts: string[]) => string };
    const css = fsMod.readFileSync(pathMod.resolve(nodeProcess.cwd(), "src/styles/app.css"), "utf8");
    expect(css).toMatch(/\.bosun-composite-field--palette:focus-within\s*\{/);
    expect(css).toMatch(/\.bosun-composite-input:focus,\s*\.bosun-composite-input:focus-visible\s*\{[^}]*outline:\s*none;/);
    expect(css).toMatch(/\.field:focus,\s*\.field:focus-visible\s*\{[^}]*outline:\s*none;[^}]*box-shadow:/);
    expect(css).toMatch(/\.bosun-composite-field:focus-within\s*\{/);
    expect(css).toMatch(/button:focus-visible,\s*input:focus-visible/);
    expect(css.indexOf(".bosun-dialog-backdrop.bosun-dialog-backdrop--palette")).toBeGreaterThan(
      css.indexOf(".bosun-dialog-backdrop {"),
    );
    expect(css).toMatch(
      /\.bosun-dialog-backdrop\.bosun-dialog-backdrop--palette\s*\{[^}]*align-items:\s*flex-start;[^}]*max\(24px,\s*min\(96px,\s*calc\(\(100vh - 520px\) \/ 2\)\)\)/,
    );
    unmount();
    base.close();

    // Zero-machine Tasks view: single heading, actionable `连接机器` button
    const zBase = new DemoDataSource();
    const zeroTasksSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(zBase)), zBase, {
      machines: () => [],
      threads: () => [],
      subtasks: () => [],
      attentionItems: () => [],
    });
    const { unmount: unmountZeroTasks } = render(<App initialSource={zeroTasksSource} />);
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    expect(screen.getByTestId("page-title")).toHaveTextContent("任务");
    expect(screen.getByTestId("task-board-empty")).toHaveTextContent("还没有已连接的机器");
    fireEvent.click(screen.getByTestId("tasks-connect-machine-btn"));
    expect(screen.getByTestId("connect-machine-guide")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("connect-machine-guide")).not.toBeInTheDocument();
    unmountZeroTasks();
    zBase.close();
  });

  it("redesigned single-column search: icon filter popover, nested Escape, machine-scoped projects, in-place stripped-markdown preview, archived/deleted/secret boundaries, and mobile access", async () => {
    setDesktopViewport();
    const base = new DemoDataSource();
    let markReadCalls = 0;
    const origMarkRead = base.markThreadRead.bind(base);
    base.markThreadRead = async id => {
      markReadCalls++;
      return origMarkRead(id);
    };

    // Archive one real thread (`thr_web_push`) to test `包含归档` default OFF -> ON toggle
    const archivedThreadId = base.threads().find(t => t.id !== "thr_kv_cache")!.id;
    const archivedThreadTitle = base.threads().find(t => t.id === archivedThreadId)!.title;
    await base.setThreadArchived(archivedThreadId, true);

    // Inject markdown-formatted message, secret item, deleted artifact, active HTML artifact,
    // and an archived-thread artifact to verify clean stripping & strict security boundaries.
    const origThread = base.thread.bind(base);
    const searchSource: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      thread: (id: string) => {
        const snap = origThread(id);
        if (!snap) return snap;
        if (id === archivedThreadId) {
          return {
            ...snap,
            items: [
              ...snap.items,
              {
                id: "it_art_archived_only",
                kind: "artifact" as const,
                ts: Date.now() - 250,
                title: "归档线程专属产物.md",
                artifactKind: "markdown" as const,
                mime: "text/markdown",
                bytes: 512,
                version: 1,
                state: "active" as const,
                previewText: "ARCHIVED_ARTIFACT_PAYLOAD",
              },
            ],
          };
        }
        if (id !== "thr_kv_cache") return snap;
        return {
          ...snap,
          items: [
            ...snap.items,
            {
              id: "it_md_clean",
              kind: "assistant" as const,
              ts: Date.now() - 100,
              md: "## **总结**\n已修复 `kv_cache` 溢出问题，详见 [基准报告](https://example.test/bench)。",
            },
            {
              id: "it_secret_guard",
              kind: "secret" as const,
              ts: Date.now() - 500,
              label: "TOP_SECRET_API_KEY_XYZ987",
              envName: "TOP_SECRET_API_KEY_XYZ987",
              description: "SUPER_SENSITIVE_TOKEN_DO_NOT_INDEX",
              state: "pending" as const,
            },
            {
              id: "it_art_deleted",
              kind: "artifact" as const,
              ts: Date.now() - 400,
              title: "DELETED_ARTIFACT_HIDDEN_999.md",
              artifactKind: "markdown" as const,
              mime: "text/markdown",
              bytes: 128,
              version: 1,
              state: "deleted" as const,
              previewText: "DELETED_ARTIFACT_BODY_SHOULD_NEVER_SHOW",
            },
            {
              id: "it_art_safe_html",
              kind: "artifact" as const,
              ts: Date.now() - 300,
              title: "KV 基准报告",
              artifactKind: "html" as const,
              mime: "text/html",
              bytes: 2048,
              version: 2,
              state: "active" as const,
              previewText: "**吞吐提升** `2.4x`，无 OOM",
              previewHtml: '<img src="x" data-testid="xss-probe" onerror="window.__xss=1" /><script>window.__xss=2</script>',
            },
          ],
        };
      },
    });

    const { unmount } = render(<App initialSource={searchSource} />);

    // Preserve unsent draft in New Thread across search interactions
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    const draftInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(draftInput, { target: { value: "保留草稿：单栏搜索测试" } });

    // Open search palette: calm single-column layout (NO persistent filter strip, NO active chips initially)
    const searchBtn = screen.getByTestId("desktop-search-btn");
    searchBtn.focus();
    fireEvent.click(searchBtn);
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    expect(screen.getByTestId("command-palette")).toHaveTextContent("仅搜索当前账号已加载数据");
    expect(screen.queryByTestId("palette-filter-popover")).not.toBeInTheDocument();
    expect(screen.queryByTestId("palette-active-chips")).not.toBeInTheDocument();

    // Open Filter Popover via icon button -> open State ChoiceSelect -> Escape unwinds strictly one layer at a time!
    fireEvent.click(screen.getByTestId("palette-filter-toggle"));
    expect(screen.getByTestId("palette-filter-popover")).toBeInTheDocument();
    expect(screen.getByTestId("search-archived")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByTestId("palette-filter-state"));
    expect(screen.getByTestId("palette-filter-state:menu")).toBeInTheDocument();
    // 1st Escape: closes ONLY ChoiceSelect dropdown (Filter Popover + Palette stay open)
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("palette-filter-state:menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("palette-filter-popover")).toBeInTheDocument();
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    // 2nd Escape: closes ONLY Filter Popover (Palette stays open & focus returns to filter toggle)
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("palette-filter-popover")).not.toBeInTheDocument();
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("palette-filter-toggle"));
    });

    // Archived thread AND its artifacts are excluded by default, revealed ONLY when `包含归档` is turned ON
    const paletteInput = screen.getByTestId("command-palette-input") as HTMLInputElement;
    fireEvent.change(paletteInput, { target: { value: archivedThreadTitle.slice(0, 8) } });
    expect(screen.queryByTestId(`palette:thread:${archivedThreadId}`)).not.toBeInTheDocument();
    fireEvent.change(paletteInput, { target: { value: "归档线程专属产物" } });
    expect(screen.queryByTestId(`palette:artifact:${archivedThreadId}:it_art_archived_only`)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("palette-filter-toggle"));
    fireEvent.click(screen.getByTestId("search-archived"));
    expect(screen.getByTestId("palette-active-chips")).toBeInTheDocument();
    expect(screen.getByTestId("palette-chip:archived")).toHaveTextContent("包含归档");
    expect(screen.getByTestId(`palette:artifact:${archivedThreadId}:it_art_archived_only`)).toBeInTheDocument();
    // Clear via active chip × button -> chips strip disappears again!
    fireEvent.click(screen.getByTestId("palette-chip-remove:archived"));
    expect(screen.queryByTestId("palette-active-chips")).not.toBeInTheDocument();

    // Same project ID & name (`prj_bosun` / `bosun`) on TWO DIFFERENT machines (`MacBook Pro` vs `build-arm-02`)
    // MUST BOTH appear under Projects without mixing or disappearing!
    fireEvent.change(paletteInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("palette-tab:projects"));
    const macBosunKey = "dev_macbook_pro::id:prj_bosun";
    const armBosunKey = "dev_build_arm_02::id:prj_bosun";
    const macBosunRow = screen.getByTestId(`palette:project:${macBosunKey}`);
    const armBosunRow = screen.getByTestId(`palette:project:${armBosunKey}`);
    expect(macBosunRow).toHaveTextContent("MacBook Pro");
    expect(armBosunRow).toHaveTextContent("build-arm-02");
    // Clicking `MacBook Pro`'s `bosun` project scopes search strictly to that machine+project's sessions
    fireEvent.click(macBosunRow);
    expect(screen.getByTestId("command-palette")).toBeInTheDocument();
    expect(screen.getByTestId("palette-tab:sessions")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("palette-chip:project")).toHaveTextContent("bosun · MacBook Pro");
    expect(screen.getByTestId("palette-chip:machine")).toHaveTextContent("MacBook Pro");
    fireEvent.click(screen.getByTestId("palette-chips-reset"));
    expect(screen.queryByTestId("palette-active-chips")).not.toBeInTheDocument();

    // Security boundaries: secrets and deleted artifacts NEVER appear in results or inline preview
    fireEvent.click(screen.getByTestId("palette-tab:all"));
    fireEvent.change(paletteInput, { target: { value: "TOP_SECRET_API_KEY_XYZ987" } });
    expect(screen.getByTestId("palette-empty")).toBeInTheDocument();
    expect(screen.getByTestId("command-palette").textContent).not.toContain("SUPER_SENSITIVE_TOKEN_DO_NOT_INDEX");

    fireEvent.change(paletteInput, { target: { value: "DELETED_ARTIFACT_HIDDEN_999" } });
    expect(screen.getByTestId("palette-empty")).toBeInTheDocument();
    expect(screen.getByTestId("command-palette").textContent).not.toContain("DELETED_ARTIFACT_BODY_SHOULD_NEVER_SHOW");

    // In-place preview strips raw Markdown clutter (`##`, `**`, backticks, link URLs) & NEVER renders raw HTML
    fireEvent.change(paletteInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("palette-tab:sessions"));
    const kvRow = screen.getByTestId("palette:thread:thr_kv_cache");
    fireEvent.mouseEnter(kvRow, { clientX: 200, clientY: 220 });
    expect(kvRow).toHaveAttribute("aria-selected", "true");
    const inlinePreview = screen.getByTestId("palette-inline-preview");
    expect(inlinePreview).toHaveTextContent("已修复 kv_cache 溢出问题，详见 基准报告");
    expect(inlinePreview.textContent).not.toContain("##");
    expect(inlinePreview.textContent).not.toContain("**");
    expect(inlinePreview.textContent).not.toContain("https://example.test/bench");
    expect(markReadCalls).toBe(0);

    // Stationary synthetic mouseenter at the exact same non-zero coordinates does NOT jitter selection away!
    const otherRow = screen
      .getByTestId("palette")
      .querySelector('[data-testid^="palette:thread:"]:not([data-testid="palette:thread:thr_kv_cache"])') as HTMLElement | null;
    if (otherRow) {
      fireEvent.mouseEnter(otherRow, { clientX: 200, clientY: 220 });
      expect(kvRow).toHaveAttribute("aria-selected", "true");
    }

    // Active HTML artifact inline preview shows clean plain text and zero raw HTML
    fireEvent.click(screen.getByTestId("palette-tab:artifacts"));
    const safeArtRow = screen.getByTestId("palette:artifact:thr_kv_cache:it_art_safe_html");
    fireEvent.mouseEnter(safeArtRow, { clientX: 210, clientY: 260 });
    expect(screen.getByTestId("palette-preview-excerpt")).toHaveTextContent("吞吐提升 2.4x，无 OOM");
    expect(screen.getByTestId("palette-preview-excerpt").textContent).not.toContain("**");
    expect(screen.queryByTestId("xss-probe")).not.toBeInTheDocument();
    expect(document.querySelector('[data-testid="palette-inline-preview"] script')).toBeNull();
    expect(markReadCalls).toBe(0);

    // `>` command mode: hover expands command preview in-place WITHOUT changing theme until explicit Open/Enter
    const initialTheme = document.documentElement.dataset.theme;
    fireEvent.change(paletteInput, { target: { value: ">" } });
    expect(screen.queryByTestId("palette-tabs")).not.toBeInTheDocument();
    expect(screen.queryByTestId("palette-filter-toggle")).not.toBeInTheDocument();
    const darkCmd = screen.getByTestId("palette:command:appearance-dark");
    fireEvent.mouseEnter(darkCmd, { clientX: 220, clientY: 280 });
    expect(darkCmd).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("palette-inline-preview")).toHaveTextContent("深色模式");
    expect(document.documentElement.dataset.theme).toBe(initialTheme);
    expect(markReadCalls).toBe(0);

    // Explicit click on inline Open executes command cleanly & preserves unsent draft
    fireEvent.click(screen.getByTestId("palette-preview-open"));
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("保留草稿：单栏搜索测试");

    // Verify CSS: single-column ~748px max width, results-fitted bounded height, NO persistent two-column split
    const nodeProcess = Reflect.get(globalThis, "process") as {
      cwd: () => string;
      getBuiltinModule: (id: string) => unknown;
    };
    const fsMod = nodeProcess.getBuiltinModule("node:fs") as { readFileSync: (p: string, enc: string) => string };
    const pathMod = nodeProcess.getBuiltinModule("node:path") as { resolve: (...parts: string[]) => string };
    const css = fsMod.readFileSync(pathMod.resolve(nodeProcess.cwd(), "src/styles/app.css"), "utf8");
    expect(css).toMatch(/\.bosun-palette\s*\{[^}]*width:\s*min\(748px,\s*calc\(100vw - 32px\)\)/);
    expect(css).toMatch(/\.bosun-palette__body\s*\{[^}]*max-height:\s*min\(472px,\s*calc\(100vh - 196px\)\)/);
    expect(css).not.toContain(".bosun-palette__split");
    expect(css).not.toContain(".bosun-palette__preview {");

    unmount();
    base.close();

    // Mobile (`320 / 375 / 430`px): edge-to-edge phone search view, zero duplicate search headers,
    // no auto-expanded first row, no Esc/desktop hints, visualViewport keyboard adaptation, bottom-sheet filters,
    // separate 44px detail affordance, single-tap open, IME, and draft retention!
    const origVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const vvListeners = new Map<string, Set<() => void>>();
    const mockVv = {
      height: 812,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(window, "visualViewport", { value: mockVv, configurable: true, writable: true });

    try {
      for (const width of [320, 375, 430]) {
        Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
        window.dispatchEvent(new Event("resize"));
        const mobileBase = new DemoDataSource();
        let mobileMarkRead = 0;
        const origMobileMark = mobileBase.markThreadRead.bind(mobileBase);
        mobileBase.markThreadRead = async id => {
          mobileMarkRead++;
          return origMobileMark(id);
        };
        const { unmount: unmountMob } = render(<App initialSource={mobileBase} />);

        // Thread-list header has ONLY new project and new session (no duplicate search icon in top header!); quick filter stays intact
        const headerBtns = screen.getByTestId("threads-tab").querySelectorAll("header button");
        expect(Array.from(headerBtns, b => b.getAttribute("data-testid"))).toEqual(["new-project-btn", "new-thread-btn"]);
        const quickFilter = screen.getByTestId("thread-search") as HTMLInputElement;
        fireEvent.change(quickFilter, { target: { value: "KV" } });
        expect(quickFilter.value).toBe("KV");

        // Open full edge-to-edge mobile search view from unified search bar
        fireEvent.click(screen.getByTestId("mobile-search-btn"));
        const mDialog = screen.getByTestId("command-palette");
        expect(mDialog).toHaveClass("bosun-msearch");
        // Reuses shared Bosun SearchInput (`bosun-composite-field--mobile`), NO bespoke `.bosun-msearch__pill` and NO card squeeze!
        const mInputEl = screen.getByTestId("command-palette-input");
        expect(mInputEl).toHaveAttribute("placeholder", "搜索或 > 命令");
        expect(mInputEl.closest(".bosun-composite-field--mobile")).not.toBeNull();
        expect(mDialog.querySelector(".bosun-msearch__pill")).toBeNull();
        expect(mDialog.querySelector(".bosun-msearch__card")).toBeNull();
        expect(screen.getByTestId("search-close")).toHaveTextContent("取消");
        // ZERO desktop Esc keycap, ZERO desktop keyboard hints, ZERO auto-expanded first row!
        expect(mDialog.textContent).not.toContain("↑↓");
        expect(mDialog.textContent).not.toContain("↵");
        expect(mDialog.textContent).not.toContain("⌘N");
        expect(screen.queryByTestId("palette-inline-preview")).not.toBeInTheDocument();
        expect(screen.queryByTestId("palette-mobile-preview")).not.toBeInTheDocument();

        // Simulate soft keyboard opening via visualViewport resize to short height 360px
        act(() => {
          mockVv.height = 360;
          mockVv.offsetTop = 0;
          for (const fn of vvListeners.get("resize") ?? []) fn();
        });
        expect(mDialog.style.height).toBe("360px");

        // Status uses calm Bosun StatusDot + neutral label (no orange-only text or duplicate corner dots),
        // separated cleanly from the dedicated full-width Source line (`project · machine`) and tabular timestamp!
        const kvSource = screen.getByTestId("palette-mobile-source:thread:thr_kv_cache");
        expect(kvSource).toHaveClass("bosun-msearch__row-source");
        expect(kvSource.querySelector(".bosun-msearch__source-primary")).not.toBeNull();
        expect(kvSource.querySelector(".bosun-msearch__source-secondary")).not.toBeNull();
        const kvStatus = screen.getByTestId("palette-mobile-status:thread:thr_kv_cache");
        expect(kvStatus).toHaveTextContent(/^待处理/);
        expect(kvStatus.textContent).not.toContain("(");
        expect(kvStatus.querySelector(".status-dot--warning")).not.toBeNull();
        expect(kvStatus.closest(".bosun-msearch__row-foot")).not.toBeNull();
        expect(screen.getByTestId("palette-mobile-time:thread:thr_kv_cache").textContent?.trim().length).toBeGreaterThan(0);
        // 1–2 line Chinese titles stay `display: block` (`text-wrap: balance`, NOT `--clamp`) so 1–2 char orphans cannot happen!
        const kvRowTitle = screen.getByTestId("palette:thread:thr_kv_cache").querySelector(".bosun-msearch__row-title");
        expect(kvRowTitle).not.toBeNull();
        expect(kvRowTitle).not.toHaveClass("bosun-msearch__row-title--clamp");

        // Optional detail affordance expands preview on demand WITHOUT opening thread or marking read
        const detailBtn = screen.getByTestId("palette-mobile-detail:thread:thr_kv_cache");
        fireEvent.click(detailBtn);
        expect(screen.getByTestId("palette-mobile-preview")).toBeInTheDocument();
        expect(screen.getByTestId("command-palette")).toBeInTheDocument();
        expect(mobileMarkRead).toBe(0);
        // Collapse again
        fireEvent.click(detailBtn);
        expect(screen.queryByTestId("palette-mobile-preview")).not.toBeInTheDocument();

        // Shared Bosun BottomSheet Filter Drawer: NO decorative grabber, shared filter chips & shared switch!
        fireEvent.click(screen.getByTestId("palette-filter-toggle"));
        const filterSheet = screen.getByTestId("palette-filter-popover");
        expect(filterSheet).toHaveClass("sheet-panel");
        expect(filterSheet.querySelector(".bosun-msearch__sheet-handle")).toBeNull();
        expect(screen.getByTestId("palette-filter-project:dev_macbook_pro::id:prj_bosun")).toHaveClass("bosun-filter-chip");
        expect(screen.getByTestId("palette-filter-project:dev_build_arm_02::id:prj_bosun")).toHaveClass("bosun-filter-chip");
        expect(screen.getByTestId("search-archived")).toHaveClass("bosun-switch");
        fireEvent.click(screen.getByTestId("palette-filter-state:waiting"));
        fireEvent.click(screen.getByTestId("palette-filter-done"));
        expect(screen.queryByTestId("palette-filter-popover")).not.toBeInTheDocument();
        expect(screen.getByTestId("palette-chip:state")).toHaveTextContent("等你处理");
        fireEvent.click(screen.getByTestId("palette-chips-reset"));
        expect(screen.queryByTestId("palette-active-chips")).not.toBeInTheDocument();

        // Category tabs (sessions / messages / artifacts / projects), Escape unwinding from filter BottomSheet,
        // and project scoping all work cleanly on phone!
        fireEvent.click(screen.getByTestId("palette-tab:projects"));
        expect(screen.getByTestId("palette-tab:projects")).toHaveAttribute("aria-selected", "true");
        const bosunProjectRow = screen.getByTestId("palette:project:dev_macbook_pro::id:prj_bosun");
        fireEvent.click(bosunProjectRow);
        expect(screen.getByTestId("palette-tab:sessions")).toHaveAttribute("aria-selected", "true");
        expect(screen.getByTestId("palette-chip:project")).toBeInTheDocument();
        fireEvent.click(screen.getByTestId("palette-chips-reset"));
        fireEvent.click(screen.getByTestId("palette-tab:all"));

        // Escape unwinds mobile filter BottomSheet first without dismissing search
        fireEvent.click(screen.getByTestId("palette-filter-toggle"));
        expect(screen.getByTestId("palette-filter-popover")).toBeInTheDocument();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByTestId("palette-filter-popover")).not.toBeInTheDocument();
        expect(screen.getByTestId("command-palette")).toBeInTheDocument();

        // `>` command mode executes real actions (theme dark -> light) cleanly on phone
        const mInput = screen.getByTestId("command-palette-input") as HTMLInputElement;
        fireEvent.change(mInput, { target: { value: ">新建" } });
        expect(screen.getByTestId("palette:command:new-thread")).toBeInTheDocument();
        fireEvent.click(screen.getByTestId("search-clear"));
        expect(mInput.value).toBe("");

        // Unmatched query shows ONLY ONE shared EmptyState with recovery action (NEVER duplicate `没有匹配的消息` + `没有匹配的结果`)
        fireEvent.change(mInput, { target: { value: "zz000" } });
        expect(screen.getByTestId("palette-empty")).toHaveClass("bosun-empty");
        expect(screen.getByTestId("palette-empty-clear")).toBeInTheDocument();
        expect(screen.queryByTestId("palette-no-messages")).not.toBeInTheDocument();
        fireEvent.compositionStart(mInput);
        fireEvent.keyDown(mInput, { key: "Enter" });
        expect(screen.getByTestId("command-palette")).toBeInTheDocument();
        fireEvent.compositionEnd(mInput);
        fireEvent.click(screen.getByTestId("palette-empty-clear"));
        expect(mInput.value).toBe("");

        // Tap a thread row ONCE -> opens that exact thread immediately!
        fireEvent.click(screen.getByTestId("palette:thread:thr_kv_cache"));
        expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
        expect(screen.getByTestId("thread-screen")).toBeInTheDocument();

        unmountMob();
        mobileBase.close();
      }

      // Verify light and dark semantic design-system tokens exist cleanly in tokens.css
      const tokensCss = fsMod.readFileSync(pathMod.resolve(nodeProcess.cwd(), "src/styles/tokens.css"), "utf8");
      const [lightSection, darkSection] = tokensCss.split(':root[data-theme="dark"]');
      for (const tok of ["--input-border:", "--input-border-hover:", "--focus-ink:", "--surface-medium:", "--divider:"]) {
        expect(lightSection).toContain(tok);
        expect(darkSection).toContain(tok);
      }

      // Verify ALL desktop search inputs (including CommandPalette, sidebar filter, in-thread find, settings search) reuse shared SearchInput
      setDesktopViewport();
      const deskCheck = new DemoDataSource();
      const { unmount: unmountDeskCheck } = render(<App initialSource={deskCheck} />);
      expect(screen.getByTestId("thread-search").closest(".bosun-composite-field--compact")).not.toBeNull();
      fireEvent.click(screen.getByTestId("desktop-search-btn"));
      expect(screen.getByTestId("command-palette-input").closest(".bosun-composite-field--palette")).not.toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
      expect(screen.getByTestId("settings-search").closest(".bosun-composite-field--pill")).not.toBeNull();
      fireEvent.click(screen.getByTestId("chat-settings-close"));
      fireEvent.keyDown(window, { key: "f", metaKey: true });
      expect(screen.getByTestId("thread-find").closest(".bosun-composite-field--compact")).not.toBeNull();
      unmountDeskCheck();
      deskCheck.close();

      // Verify mobile CSS: flat full-width rows (zero card squeeze), single crisp focus border (no double ring),
      // approved 12:06 capsule SegmentedControl, safe areas, & >= 44px touch targets!
      expect(css).toMatch(/\.bosun-msearch\s*\{[^}]*env\(safe-area-inset-left/);
      expect(css).toMatch(/\.bosun-msearch__header\s*\{[^}]*env\(safe-area-inset-top[^}]*16px/);
      expect(css).toMatch(/\.bosun-msearch__body\s*\{[^}]*env\(safe-area-inset-bottom/);
      expect(css).toMatch(/\.bosun-composite-field:focus-within\s*\{[^}]*border-color:\s*var\(--focus-ink\);/);
      expect(css).not.toContain(".bosun-composite-field:has(.bosun-composite-input:focus-visible)");
      expect(css).toMatch(/\.bosun-composite-field--mobile\s*\{[^}]*height:\s*40px;[^}]*border-radius:\s*9999px;/);
      expect(css).toMatch(/\.bosun-composite-field--palette\s*\{[^}]*height:\s*48px;/);
      expect(css).toMatch(/\.segmented--equal\s*\{[^}]*display:\s*grid;/);
      expect(css).toMatch(/\.segmented--touch\s+\.segmented__btn\s*\{[^}]*min-height:\s*44px;[^}]*height:\s*44px;[^}]*margin:\s*-8px 0;/);
      expect(css).toMatch(/\.bosun-filter-chip\s*\{[^}]*border-radius:\s*9999px;/);
      expect(css).toMatch(/\.bosun-msearch__cancel\s*\{[^}]*min-width:\s*44px;/);
      expect(css).toMatch(/\.bosun-msearch__row-title\s*\{[^}]*display:\s*block;[^}]*font-size:\s*14px;[^}]*text-wrap:\s*balance;[^}]*line-break:\s*strict;/);
      expect(css).toMatch(/\.bosun-msearch__row-source\s*\{[^}]*display:\s*flex;/);
      expect(css).toMatch(/\.bosun-msearch__row-foot\s*\{[^}]*display:\s*flex;/);
      expect(css).toMatch(/\.bosun-msearch__filter-btn\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px;/);
      expect(css).toMatch(/\.bosun-msearch__detail-btn::after\s*\{[^}]*inset:\s*-8px;/);
      expect(css).not.toContain(".bosun-msearch__card {");
      expect(css).not.toContain(".bosun-msearch__pill {");
      expect(css).not.toContain(".bosun-msearch__sheet-handle {");
      expect(css).not.toContain(".bosun-msearch__switch {");
      expect(css).not.toContain(".bosun-split-tab {");
      expect(css).not.toContain(".bosun-split-pane__tabs {");
    } finally {
      if (origVisualViewport) Object.defineProperty(window, "visualViewport", origVisualViewport);
      else Reflect.deleteProperty(window, "visualViewport");
      setDesktopViewport();
    }
  });

  it("unifies all in-content segmented controls with a gliding capsule pill and renders the floating rounded phone bottom dock cleanly", async () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    const { unmount } = render(<App initialSource={demo} />);

    // 1. Desktop audited segmented controls all share the gliding capsule indicator (`data-gliding-indicator="true"`)
    // Sidebar status filter (`radiogroup` + ArrowRight keyboard navigation + roving tabIndex)
    const statusRail = screen.getByTestId("sidebar-status-rail");
    expect(screen.getByTestId("sidebar-status-rail:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    expect(screen.getByTestId("sidebar-status-rail:indicator")).toHaveAttribute("data-animate", "false");
    expect(screen.getByTestId("sidebar-status:all")).toHaveAttribute("tabindex", "0");
    expect(screen.getByTestId("sidebar-status:attention")).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(statusRail, { key: "ArrowRight" });
    expect(screen.getByTestId("sidebar-status:attention")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("sidebar-status:attention")).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(statusRail, { key: "Home" });
    expect(screen.getByTestId("sidebar-status:all")).toHaveAttribute("aria-checked", "true");

    // Search palette category tabs share the same gliding indicator
    fireEvent.click(screen.getByTestId("desktop-search-btn"));
    expect(screen.getByTestId("palette-tabs:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    fireEvent.keyDown(window, { key: "Escape" });

    // New Thread desktop workspace rail + ModelPicker provider rail share the same gliding indicator
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(screen.getByTestId("workspace-mode-segments:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    fireEvent.click(screen.getByTestId("model-trigger"));
    expect(screen.getByTestId("model-sheet-runtimes:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    expect(screen.getByTestId("model-sheet-effort")).toHaveAttribute("role", "slider");
    fireEvent.keyDown(window, { key: "Escape" });

    // Project sections, and the `总览` / `编排图` switch on the map
    fireEvent.click(screen.getByTestId("project-row:remote:github.com/bosun-hq/bosun"));
    expect(screen.getByTestId("project-tabs:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("project-map-btn"));
    expect(screen.getByTestId("task-view-seg:indicator")).toHaveAttribute("data-gliding-indicator", "true");

    // Usage desktop range & view segmented switches
    fireEvent.click(screen.getByTestId("sidebar-usage-btn"));
    expect(screen.getByTestId("usage-range-segments:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    expect(screen.getByTestId("usage-view-segments:indicator")).toHaveAttribute("data-gliding-indicator", "true");

    // Settings desktop sub-tabs (incl. Chat -> 通知/锁屏) & preference segments
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    expect(screen.getByTestId("settings-tab:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    fireEvent.click(screen.getByTestId("settings-tab:notifications"));
    expect(screen.getByTestId("settings-tab:notifications")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByTestId("chat-settings-close"));
    unmount();

    // 2. Phone floating rounded bottom dock + local/global search scope switch + keyboard auto-hide across 320/375/430
    const origVv = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const vvEvents = new Map<string, Set<() => void>>();
    const vvMock = {
      height: 844,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvEvents.has(ev)) vvEvents.set(ev, new Set());
        vvEvents.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvEvents.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(window, "visualViewport", { value: vvMock, configurable: true, writable: true });

    try {
      setMobileViewport();
      const { unmount: unmountMob } = render(<App initialSource={demo} />);

      // Floating dock present with 4 equal tabs, gliding tonal capsule, icon-corner badges, and aria-current
      expect(screen.getByTestId("bosun-app-shell")).toHaveClass("app-shell--has-dock");
      expect(screen.getByTestId("mobile-tabbar:indicator")).toHaveAttribute("data-gliding-indicator", "true");
      expect(screen.getByTestId("mobile-tabbar:indicator")).toHaveAttribute("data-active-id", "threads");
      expect(screen.getByTestId("tab:threads")).toHaveAttribute("aria-current", "page");
      expect(screen.getByTestId("tab-badge:threads")).toBeInTheDocument();

      // One search field, which filters the list and leads to the global search
      expect(screen.getByTestId("threads-tab").querySelectorAll('input[role="searchbox"]').length).toBe(1);

      // Opening global search hides floating dock cleanly; cancelling restores dock!
      fireEvent.click(screen.getByTestId("mobile-search-btn"));
      expect(screen.getByTestId("command-palette")).toBeInTheDocument();
      expect(screen.queryByTestId("mobile-tabbar")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("search-close"));
      expect(screen.getByTestId("mobile-tabbar")).toBeInTheDocument();

      // Focusing local search input when soft keyboard shrinks visualViewport hides dock so fields stay unobstructed
      const localSearch = screen.getByTestId("thread-search");
      act(() => {
        localSearch.focus();
        vvMock.height = 420;
        for (const fn of vvEvents.get("resize") ?? []) fn();
      });
      expect(screen.queryByTestId("mobile-tabbar")).not.toBeInTheDocument();
      act(() => {
        localSearch.blur();
        vvMock.height = 844;
        for (const fn of vvEvents.get("resize") ?? []) fn();
      });
      expect(screen.getByTestId("mobile-tabbar")).toBeInTheDocument();

      // Switching tabs updates aria-current and gliding indicator active ID, and leaves the tasks tab reachable
      fireEvent.click(screen.getByTestId("tab:tasks"));
      expect(screen.getByTestId("tab:tasks")).toHaveAttribute("aria-current", "page");
      expect(screen.getByTestId("mobile-tabbar:indicator")).toHaveAttribute("data-active-id", "tasks");

      // Navigating into a thread hides dock; backing out restores dock cleanly
      fireEvent.click(screen.getByTestId("tab:threads"));
      fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
      expect(screen.queryByTestId("mobile-tabbar")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("thread-back-btn"));
      expect(screen.getByTestId("mobile-tabbar")).toBeInTheDocument();

      // Verify CSS: capsule rail hugging content, gliding pill transition, reduced-motion override, floating dock & bottom scroll reservation
      const nodeProcess = Reflect.get(globalThis, "process") as {
        cwd: () => string;
        getBuiltinModule: (id: string) => unknown;
      };
      const fsMod = nodeProcess.getBuiltinModule("node:fs") as { readFileSync: (p: string, enc: string) => string };
      const pathMod = nodeProcess.getBuiltinModule("node:path") as { resolve: (...parts: string[]) => string };
      const css = fsMod.readFileSync(pathMod.resolve(nodeProcess.cwd(), "src/styles/app.css"), "utf8");
      expect(css).toMatch(/\.segmented\s*\{[^}]*width:\s*fit-content;[^}]*padding:\s*3px;[^}]*border-radius:\s*999px;/);
      expect(css).toMatch(/\.segmented--touch\s*\{[^}]*height:\s*36px;[^}]*margin:\s*4px 0;/);
      expect(css).toMatch(/\.segmented--touch\s+\.segmented__btn\s*\{[^}]*height:\s*44px;[^}]*margin:\s*-8px 0;/);
      expect(css).toMatch(/\.segmented__indicator--animate\s*\{[^}]*transition:\s*transform 205ms/);
      expect(css).toMatch(/\.mobile-dock-wrap\s*\{[^}]*env\(safe-area-inset-left,\s*0px\)[^}]*env\(safe-area-inset-right,\s*0px\)/);
      expect(css).not.toContain("var(--safe-left)");
      expect(css).not.toContain("var(--safe-right)");
      expect(css).not.toContain(".bosun-msearch__rail {");
      expect(css).not.toContain(".bosun-msearch__tab {");
      expect(css).not.toContain(".bosun-palette__tabs {");
      expect(css).not.toContain(".bosun-palette__tab {");
      expect(css).not.toContain(".bosun-split-tab {");
      expect(css).toMatch(/\.bosun-msearch__row-title\s*\{[^}]*text-wrap:\s*balance;[^}]*line-break:\s*strict;/);
      expect(css).toMatch(/\.mobile-dock\s*\{[^}]*border-radius:\s*999px;/);
      expect(css).toMatch(/\.app-shell--has-dock\s+\.scroll-body\s*\{[^}]*padding-bottom:\s*calc\(86px \+ env\(safe-area-inset-bottom,\s*0px\)\)/);
      expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.segmented__indicator/);

      unmountMob();

      // 3. Direct geometry verification: instant first paint (`data-animate="false"`), smooth glide on value change (`data-animate="true"`),
      // ResizeObserver/resize with unchanged geometry MUST NOT cancel an in-flight glide, count width change re-syncs cleanly, and reduced-motion enforcement!
      const origOffsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft");
      const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
      const origMatchMedia = window.matchMedia;
      const origRO = globalThis.ResizeObserver;
      let reducedMotion = false;
      let widthOfB = 102;
      let roInstantiations = 0;
      const roCallbacks: (() => void)[] = [];

      class SpyResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          roInstantiations += 1;
          roCallbacks.push(() => cb([], this as unknown as ResizeObserver));
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;

      Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
        configurable: true,
        get() {
          const id = (this as HTMLElement).getAttribute("data-testid") ?? "";
          if (id.endsWith(":a")) return 3;
          if (id.endsWith(":b")) return 75;
          if (id.endsWith(":c")) return 180;
          return 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
        configurable: true,
        get() {
          const id = (this as HTMLElement).getAttribute("data-testid") ?? "";
          if (id.endsWith(":a")) return 68;
          if (id.endsWith(":b")) return widthOfB;
          if (id.endsWith(":c")) return 84;
          return 0;
        },
      });
      window.matchMedia = ((query: string) => ({
        matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;

      function SegHarness() {
        const [val, setVal] = React.useState<"a" | "b" | "c">("a");
        const [cnt, setCnt] = React.useState(2);
        return (
          <div>
            <SegmentedControl<"a" | "b" | "c">
              label="几何测试"
              testId="geo-seg"
              value={val}
              onChange={setVal}
              items={[
                { id: "a", label: "全部" },
                { id: "b", label: "等你处理", count: cnt },
                { id: "c", label: "运行中" },
              ]}
            />
            <button type="button" data-testid="geo-bump" onClick={() => setCnt(c => c + 1)}>
              bump
            </button>
          </div>
        );
      }

      try {
        const { unmount: unmountGeo } = render(<SegHarness />);
        const ind = screen.getByTestId("geo-seg:indicator");
        const initialRoCount = roInstantiations;
        // First paint: positioned immediately at tab A without flying in
        expect(ind.style.transform).toBe("translate3d(3px, 0, 0)");
        expect(ind.style.width).toBe("68px");
        expect(ind).toHaveAttribute("data-animate", "false");

        // Value change -> smoothly glides & adapts width to tab B WITHOUT rebinding ResizeObserver!
        fireEvent.click(screen.getByTestId("geo-seg:b"));
        expect(roInstantiations).toBe(initialRoCount);
        expect(ind.style.transform).toBe("translate3d(75px, 0, 0)");
        expect(ind.style.width).toBe("102px");
        expect(ind).toHaveAttribute("data-animate", "true");

        // Unchanged-geometry ResizeObserver tick mid-glide MUST NOT cancel `data-animate="true"`!
        act(() => {
          for (const cb of roCallbacks) cb();
        });
        expect(ind).toHaveAttribute("data-animate", "true");

        // Keyboard ArrowRight advances selection cleanly & wraps via roving tabIndex
        fireEvent.keyDown(screen.getByTestId("geo-seg"), { key: "ArrowRight" });
        expect(ind.style.transform).toBe("translate3d(180px, 0, 0)");
        fireEvent.click(screen.getByTestId("geo-seg:b"));
        expect(ind).toHaveAttribute("data-animate", "true");

        // Actual width change (e.g. count grows from 2 -> 100) re-syncs instantaneously (`data-animate="false"`)
        widthOfB = 114;
        fireEvent.click(screen.getByTestId("geo-bump"));
        expect(ind.style.width).toBe("114px");
        expect(ind).toHaveAttribute("data-animate", "false");

        // prefers-reduced-motion: reduce -> keeps `data-animate="false"` even when switching tabs!
        reducedMotion = true;
        fireEvent.click(screen.getByTestId("geo-seg:c"));
        expect(ind.style.transform).toBe("translate3d(180px, 0, 0)");
        expect(ind.style.width).toBe("84px");
        expect(ind).toHaveAttribute("data-animate", "false");

        unmountGeo();

        // MobileDockNav direct geometry + observer stability check
        const beforeDockRo = roInstantiations;
        const { rerender: rerenderDock, unmount: unmountDock } = render(
          <MobileDockNav<"a" | "b">
            activeId="a"
            onSelect={() => {}}
            items={[
              { id: "a", label: "对话", icon: <span />, count: 3 },
              { id: "b", label: "任务", icon: <span /> },
            ]}
          />,
        );
        const afterDockMountRo = roInstantiations;
        expect(afterDockMountRo).toBe(beforeDockRo + 1);
        reducedMotion = false;
        rerenderDock(
          <MobileDockNav<"a" | "b">
            activeId="b"
            onSelect={() => {}}
            items={[
              { id: "a", label: "对话", icon: <span />, count: 3 },
              { id: "b", label: "任务", icon: <span /> },
            ]}
          />,
        );
        expect(roInstantiations).toBe(afterDockMountRo);
        expect(screen.getByTestId("mobile-tabbar:indicator")).toHaveAttribute("data-animate", "true");
        unmountDock();
      } finally {
        globalThis.ResizeObserver = origRO;
        if (origOffsetLeft) Object.defineProperty(HTMLElement.prototype, "offsetLeft", origOffsetLeft);
        else Reflect.deleteProperty(HTMLElement.prototype, "offsetLeft");
        if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origOffsetWidth);
        else Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
        window.matchMedia = origMatchMedia;
      }
    } finally {
      if (origVv) Object.defineProperty(window, "visualViewport", origVv);
      else Reflect.deleteProperty(window, "visualViewport");
      setDesktopViewport();
      demo.close();
    }
  });

  it("uses shared capsule SegmentedControl in DesktopSplitPane with keyboard navigation, actions, and artifact fallback", () => {
    setDesktopViewport();
    const demo = new DemoDataSource();
    const withArtifact = demo.thread("thr_web_push")!;
    expect(withArtifact.items.some(i => i.kind === "artifact")).toBe(true);
    const subtasks = demo.subtasks().filter(s => s.parentThreadId === "thr_web_push");
    let closed = 0;
    let previewedArtifact = "";
    let openedArtifact = "";

    const { rerender, unmount } = render(
      <DesktopSplitPane
        snapshot={withArtifact}
        subtasks={subtasks}
        onClose={() => {
          closed += 1;
        }}
        onOpenArtifact={(tid, aid) => {
          previewedArtifact = `${tid}:${aid}`;
        }}
        onOpenArtifactExternal={(tid, aid) => {
          openedArtifact = `${tid}:${aid}`;
        }}
      />,
    );

    const pane = screen.getByTestId("desktop-split-pane");
    // Uses shared SegmentedControl (`xs` capsule rail + gliding indicator), zero bespoke `.bosun-split-tab`!
    const tablist = screen.getByTestId("split-pane-tabs");
    expect(tablist).toHaveClass("segmented", "segmented--xs");
    expect(tablist.closest(".segmented-scroll-wrap")).not.toBeNull();
    expect(pane.querySelector(".bosun-split-tab")).toBeNull();
    expect(screen.getByTestId("split-pane-tabs:indicator")).toHaveAttribute("data-gliding-indicator", "true");
    expect(screen.getByTestId("split-pane-tab:files")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("split-pane-tab:files").querySelector("svg")).not.toBeNull();
    expect(screen.getByTestId("split-pane-tab:subtasks").querySelector("svg")).not.toBeNull();
    expect(screen.getByTestId("split-pane-tab:artifacts")).toBeInTheDocument();

    // Keyboard navigation advances through files -> subtasks -> artifacts
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(screen.getByTestId("split-pane-tab:subtasks")).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(tablist, { key: "End" });
    expect(screen.getByTestId("split-pane-tab:artifacts")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("split-pane-tabs:indicator")).toHaveAttribute("data-active-id", "artifacts");

    // Default row click opens right-pane preview; explicit external button opens system browser
    fireEvent.click(screen.getByTestId("split-artifact-open:itm_art_1"));
    expect(previewedArtifact).toBe("thr_web_push:itm_art_1");
    expect(openedArtifact).toBe("");
    fireEvent.click(screen.getByTestId("split-artifact-external:itm_art_1"));
    expect(openedArtifact).toBe("thr_web_push:itm_art_1");

    // When artifacts vanish on snapshot update while `"artifacts"` is active, selection falls back cleanly to `"files"`!
    const withoutArtifacts = {
      ...withArtifact,
      items: withArtifact.items.filter(i => i.kind !== "artifact"),
    };
    rerender(
      <DesktopSplitPane
        snapshot={withoutArtifacts}
        subtasks={subtasks}
        onClose={() => {
          closed += 1;
        }}
      />,
    );
    expect(screen.queryByTestId("split-pane-tab:artifacts")).not.toBeInTheDocument();
    expect(screen.getByTestId("split-pane-tab:files")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("split-pane-tabs:indicator")).toHaveAttribute("data-active-id", "files");

    // Expand width & close buttons remain intact
    fireEvent.click(screen.getByRole("button", { name: "加宽分栏" }));
    expect(pane).toHaveClass("bosun-split-pane--wide");
    fireEvent.click(screen.getByRole("button", { name: "还原分栏宽度" }));
    expect(pane).not.toHaveClass("bosun-split-pane--wide");
    fireEvent.click(screen.getByRole("button", { name: "关闭分栏" }));
    expect(closed).toBe(1);

    unmount();
    demo.close();
  });

  it("renders all four 320px/375px recent-thread examples scannably without orphan wrapping or source fragmentation in light and dark", () => {
    const base = new DemoDataSource();
    const now = Date.now();
    const tpl = base.threads()[0]!;
    const fourThreads = [
      {
        ...tpl,
        id: "thr_sample_1",
        title: "重构 Web Push 加密管线与移动端审批推送",
        location: { ...tpl.location, machineId: "dev_macbook_pro", machineName: "MacBook Pro", runtime: "claude" as const, project: "bosun", projectId: "prj_bosun" },
        waiting: [{ id: "w1", kind: "approval" as const, threadId: "thr_sample_1", threadTitle: "重构 Web Push 加密管线与移动端审批推送", machineId: "dev_macbook_pro", machineName: "MacBook Pro", title: "审批", createdAt: now, itemId: "a1" }],
        updatedAt: now - 10_000,
      },
      {
        ...tpl,
        id: "thr_sample_2",
        title: "排查推理批处理 OOM 与量化精度回退",
        location: { ...tpl.location, machineId: "dev_gpu_box_01", machineName: "gpu-box-01", runtime: "codex" as const, project: "inference-engine", projectId: "prj_inf" },
        waiting: [
          { id: "w2a", kind: "approval" as const, threadId: "thr_sample_2", threadTitle: "排查推理批处理 OOM 与量化精度回退", machineId: "dev_gpu_box_01", machineName: "gpu-box-01", title: "审批1", createdAt: now, itemId: "a2a" },
          { id: "w2b", kind: "plan" as const, threadId: "thr_sample_2", threadTitle: "排查推理批处理 OOM 与量化精度回退", machineId: "dev_gpu_box_01", machineName: "gpu-box-01", title: "计划", createdAt: now, itemId: "a2b" },
        ],
        updatedAt: now - 8 * 60_000,
      },
      {
        ...tpl,
        id: "thr_sample_3",
        title: "配置测试环境 VAPID 签名密钥与推送探活",
        location: { ...tpl.location, machineId: "dev_macbook_pro", machineName: "MacBook Pro", runtime: "agy" as const, project: "design-tokens", projectId: "prj_tokens" },
        waiting: [{ id: "w3", kind: "approval" as const, threadId: "thr_sample_3", threadTitle: "配置测试环境 VAPID 签名密钥与推送探活", machineId: "dev_macbook_pro", machineName: "MacBook Pro", title: "审批", createdAt: now, itemId: "a3" }],
        updatedAt: now - 22 * 60_000,
      },
      {
        ...tpl,
        id: "thr_sample_4",
        title: "移动端安全区域与统一分段控件校准",
        location: { ...tpl.location, machineId: "dev_macbook_pro", machineName: "MacBook Pro", runtime: "claude" as const, project: "bosun", projectId: "prj_bosun" },
        waiting: [],
        running: false,
        unread: 0,
        updatedAt: now - 2 * 3600_000,
      },
    ];
    const source: BosunDataSource = Object.assign(Object.create(base) as BosunDataSource, {
      threads: () => fourThreads,
    });

    try {
      for (const [width, theme] of [[320, "light"], [320, "dark"], [375, "dark"]] as const) {
        document.documentElement.setAttribute("data-theme", theme);
        Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
        window.dispatchEvent(new Event("resize"));
        const { unmount } = render(<App initialSource={source} />);
        fireEvent.click(screen.getByTestId("mobile-search-btn"));

        // Unified 12:06 capsule SegmentedControl remains untouched
        expect(screen.getByTestId("palette-tabs")).toHaveClass("segmented", "segmented--sm", "segmented--equal", "segmented--touch");

        // All four examples use balanced non-clamped Body 14 titles + dedicated full-width Source line + dedicated Status/Time footer
        for (const t of fourThreads) {
          const row = screen.getByTestId(`palette:thread:${t.id}`);
          const titleEl = row.querySelector(".bosun-msearch__row-title");
          expect(titleEl).toHaveTextContent(t.title);
          expect(titleEl).not.toHaveClass("bosun-msearch__row-title--clamp");

          const srcEl = screen.getByTestId(`palette-mobile-source:thread:${t.id}`);
          expect(srcEl.querySelector(".bosun-msearch__source-primary")).toHaveTextContent(t.location.project);
          expect(srcEl.querySelector(".bosun-msearch__source-secondary")).toHaveTextContent(t.location.machineName);
          // Source sits on its own unobstructed line (NOT sharing a container with status/time)
          expect(srcEl.querySelector(".bosun-msearch__status")).toBeNull();
          expect(srcEl.querySelector(".bosun-msearch__sub-time")).toBeNull();
        }

        // Row 2 has middle-dot separation between `待处理 2` and `8 分钟前` so digits never collide into `28`
        const row2Foot = screen.getByTestId("palette-mobile-status:thread:thr_sample_2").closest(".bosun-msearch__row-foot");
        expect(row2Foot).not.toBeNull();
        expect(row2Foot?.querySelector(".bosun-msearch__meta-sep")).toHaveTextContent("·");
        expect(screen.getByTestId("palette-mobile-status:thread:thr_sample_2")).toHaveTextContent("待处理 2");
        expect(screen.getByTestId("palette-mobile-time:thread:thr_sample_2")).toHaveTextContent("8 分钟前");

        // Row 4 keeps consistent footer rhythm with timestamp + right-aligned preview toggle
        expect(screen.queryByTestId("palette-mobile-status:thread:thr_sample_4")).not.toBeInTheDocument();
        expect(screen.getByTestId("palette-mobile-time:thread:thr_sample_4")).toHaveTextContent("2 小时前");
        expect(screen.getByTestId("palette-mobile-detail:thread:thr_sample_4")).toBeInTheDocument();

        unmount();
      }
    } finally {
      document.documentElement.removeAttribute("data-theme");
      setDesktopViewport();
      base.close();
    }
  });

  it("starts on a machine with a usable agent and marks the local one with a subtle 本机 label, guides absent/logged-out provider CLIs, and keeps streaming + changed-files UI aligned with authoritative run state", async () => {
    setDesktopViewport();
    const base = new DemoDataSource();
    const [origFirst, origSecond] = base.machines();
    // Place remote machine FIRST and local machine SECOND to prove isLocal wins default selection!
    const remoteFirst = { ...origSecond!, isLocal: false };
    const localSecond = {
      ...origFirst!,
      isLocal: true,
      runtimes: [
        {
          id: "codex" as const,
          installed: true,
          login: "logged_out" as const,
          healthy: true,
          version: "0.179.0",
          limits: [],
          models: [],
        },
      ],
    };
    const refreshCalls: string[] = [];
    let refreshShouldFail = false;
    const listeners = new Set<(ev: import("@bosun/client-core").DataEvent) => void>();
    const targetThreadId = base.threads()[0]!.id;
    const liveSnap = base.thread(targetThreadId)!;
    expect(liveSnap).toBeDefined();
    let currentRunning = true;
    const customThread: import("@bosun/client-core").ThreadSnapshot = {
      ...liveSnap,
      summary: { ...liveSnap.summary, running: true, waiting: [] },
      changedFiles: ["src/a.ts", "assets/logo.bin"],
      fileDiffs: [
        {
          path: "src/a.ts",
          kind: "update",
          added: 1,
          removed: 1,
          lines: [
            { type: "hunk", text: "@@ -1 +1 @@" },
            { type: "del", oldLine: 1, text: "export const v = 1;" },
            { type: "add", newLine: 1, text: "export const v = 2;" },
          ],
        },
      ],
      items: [
        {
          kind: "assistant",
          id: "msg_commentary_done",
          md: "正在检查工作区差异…",
          streaming: false,
          ts: Date.now(),
        },
      ],
    };

    const source: BosunDataSource = Object.assign(Object.create(base) as BosunDataSource, {
      machines: () => [remoteFirst, localSecond],
      threads: () =>
        base.threads().map(t =>
          t.id === targetThreadId ? { ...customThread.summary, running: currentRunning } : t,
        ),
      thread: (id: string) =>
        id === targetThreadId
          ? {
              ...customThread,
              summary: { ...customThread.summary, running: currentRunning },
            }
          : base.thread(id),
      subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
        listeners.add(fn);
        const unsub = base.subscribe(fn);
        return () => {
          listeners.delete(fn);
          unsub();
        };
      },
      refreshRuntimes: async (machineId: string) => {
        refreshCalls.push(machineId);
        if (refreshShouldFail) throw new Error("offline");
      },
    });

    const { unmount } = render(<App initialSource={source} />);
    try {
      // 1. Thread running indicator follows authoritative summary.running even when latest commentary is complete!
      expect(screen.getByTestId("thread-running-indicator")).toHaveTextContent("思考中");

      // Open right split pane: Files & Diff tab count includes BOTH fileDiffs (src/a.ts) AND extra changedFiles (assets/logo.bin) without duplicates!
      fireEvent.click(screen.getByTestId("toggle-split"));
      expect(screen.getByTestId("split-pane-tab:files")).toHaveTextContent("2");
      expect(screen.getByTestId("split-changed-file:assets/logo.bin")).toHaveTextContent("assets/logo.bin");

      // Authoritative run completion clears the live running indicator immediately!
      act(() => {
        currentRunning = false;
        for (const fn of listeners) fn({ type: "thread", threadId: targetThreadId });
      });
      expect(screen.queryByTestId("thread-running-indicator")).not.toBeInTheDocument();

      // 2. The local machine has no usable agent, so NewThread starts on the one that has. The local one stays available.
      fireEvent.click(screen.getByTestId("new-thread-btn"));
      const machineBtn = screen.getByTestId("new-thread-machine-btn");
      expect(machineBtn).toHaveTextContent(remoteFirst.name);
      fireEvent.click(machineBtn);
      fireEvent.click(within(screen.getByRole("dialog", { name: "选择机器" })).getByText(localSecond.name));
      expect(machineBtn).toHaveTextContent(localSecond.name);
      expect(screen.getByTestId("new-thread-local-machine-tag")).toHaveTextContent("本机");

      // 3. Settings defaults to local machine, shows subtle 本机 tag, and Runtimes guides logged-out & absent providers!
      fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
      fireEvent.click(screen.getByTestId("settings-nav:machines"));
      expect(screen.getByTestId("settings-machine-status")).toHaveTextContent("本机");
      expect(screen.getByTestId(`settings-machine-local:${localSecond.id}`)).toHaveTextContent("本机");

      fireEvent.click(screen.getByTestId("settings-nav:runtimes"));
      // Logged-out Codex shows exact login command copy action
      expect(screen.getByTestId("settings-runtime-row:codex")).toHaveTextContent("未登录");
      fireEvent.click(screen.getByTestId("settings-runtime:codex"));
      expect(screen.getByTestId("runtime-detail:codex")).toHaveTextContent("codex login");
      expect(screen.getByTestId("runtime-copy-signin:codex")).toHaveTextContent("复制");
      // Absent Claude & Antigravity show actionable install command / official docs
      fireEvent.click(screen.getByTestId("settings-runtimes-missing"));
      expect(screen.getByTestId("settings-runtime-missing:claude")).toHaveTextContent("Claude Code");
      expect(screen.getByTestId("runtime-copy-install:claude")).toBeInTheDocument();
      expect(screen.getByTestId("settings-runtime-missing:agy")).toHaveTextContent("Antigravity");
      expect(screen.getByTestId("runtime-docs:agy")).toHaveAttribute(
        "href",
        "https://antigravity.google/docs/cli/install",
      );

      // Refresh Runtimes calls source.refreshRuntimes(localSecond.id) and reports errors honestly
      fireEvent.click(screen.getByTestId("settings-refresh-runtimes"));
      await waitFor(() => expect(refreshCalls).toEqual([localSecond.id]));
      refreshShouldFail = true;
      fireEvent.click(screen.getByTestId("settings-refresh-runtimes"));
      await waitFor(() =>
        expect(screen.getByTestId("settings-refresh-runtimes-error")).toBeInTheDocument(),
      );
    } finally {
      unmount();
      base.close();
    }
  });
});
