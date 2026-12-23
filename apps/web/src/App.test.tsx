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
  type PendingDeviceJoin,
} from "@bosun/client-core";
import { App } from "./App.tsx";
import { MobileComposer } from "./components/MobileComposer.tsx";
import { PlanReviewCard } from "./components/TimelineCards.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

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

    // Switch to Tasks tab and check parent-grouped orchestration + default collapsed routine subtasks
    fireEvent.click(screen.getByTestId("tab:tasks"));
    expect(screen.getByTestId("tasks-tab")).toBeInTheDocument();
    expect(screen.getByTestId("tasks-machines-strip")).toHaveTextContent("离线");
    expect(screen.getByTestId("tasks-filter-segments")).toBeInTheDocument();
    expect(screen.getByTestId("task-parent-group:thr_web_push")).toBeInTheDocument();
    expect(screen.getByTestId("task-parent-group:thr_kv_cache")).toBeInTheDocument();

    // Failed/offline subtask is highlighted & expanded immediately; routine running/done subtasks collapsed by default!
    expect(screen.getByTestId("subtask-card:itm_sub_offline_long")).toBeInTheDocument();
    expect(screen.queryByTestId("subtask-card:itm_sub_1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("expand-routine:thr_web_push"));
    expect(screen.getByTestId("subtask-card:itm_sub_1")).toBeInTheDocument();
    expect(screen.getByTestId("subtask-card:itm_sub_2")).toBeInTheDocument();

    demo.close();
  });

  it("defaults NewThreadScreen to Auto (自动编辑) mode with original ModeSheet and zero Auto confirmation", async () => {
    setMobileViewport();
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);

    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(screen.getByTestId("new-thread-screen")).toBeInTheDocument();
    // Default permission trigger matches original MODE_LABEL (`自动编辑`) while preserving `auto_edit` default policy
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动编辑");

    // ModeSheet shows original MODE_LABEL items cleanly (`只读`, `需审批`, `自动编辑`, `完全放行`)
    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(screen.getByTestId("mode-option:read_only")).toHaveTextContent("只读");
    expect(screen.getByTestId("mode-option:approval_required")).toHaveTextContent("需审批");
    expect(screen.getByTestId("mode-option:auto_edit")).toHaveTextContent("自动编辑");
    expect(screen.getByTestId("mode-option:full_access")).toHaveTextContent("完全放行");

    // Selecting 自动编辑 closes immediately with zero confirmation dialog
    fireEvent.click(screen.getByTestId("mode-option:auto_edit"));
    expect(screen.queryByTestId("mode-sheet")).not.toBeInTheDocument();

    // Switching runtime to Antigravity (agy) shows its effective native-profile mode (`approval_required`),
    // locks ModeSheet honestly, and creates the thread with `approval_required`!
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Antigravity" }));
    const agyModelBtn = within(screen.getByTestId("model-sheet"))
      .getAllByTestId(/^model-option:/)[0]!;
    fireEvent.click(agyModelBtn);
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("需确认 · 原生");
    expect(screen.getByTestId("agy-native-profile-notice")).toHaveTextContent("agy_native_default");
    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(screen.getByTestId("mode-native-profile-lock")).toBeInTheDocument();
    expect(screen.queryByTestId("mode-option:auto_edit")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("关闭"));

    // Switching back to Claude restores 自动编辑 cleanly
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Claude" }));
    fireEvent.click(within(screen.getByTestId("model-sheet")).getAllByTestId(/^model-option:/)[0]!);
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动编辑");

    // Switch back to Antigravity and create thread -> passes `approval_required` (never `auto_edit`)
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Antigravity" }));
    fireEvent.click(within(screen.getByTestId("model-sheet")).getAllByTestId(/^model-option:/)[0]!);
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "Verify agy profile thread" } });
    fireEvent.click(screen.getByTestId("send-btn"));
    await waitFor(() => {
      const agyThread = demo.threads().find(t => t.title.includes("Verify agy profile thread"));
      expect(agyThread?.location.runtimeId).toBe("agy");
      expect(agyThread?.location.permissionMode).toBe("approval_required");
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

    // Failed tool step auto-expanded with exit code 1
    expect(screen.getByText(/exit code 1/i)).toBeInTheDocument();

    // Consolidated approval card renders structured scopeSummary
    expect(screen.getByTestId("approval-scope:itm_ap_mcp")).toHaveTextContent("合并范围确认");
    expect(screen.getByTestId("approval-scope:itm_ap_mcp")).toHaveTextContent("未受信远程机器：edge-node-03");

    // Thread inline subtasks are grouped & routine tasks collapsed by default to avoid card spam
    expect(screen.getByTestId("thread-subtasks-panel")).toBeInTheDocument();
    expect(screen.getByTestId("subtask-card:itm_sub_offline_long")).toBeInTheDocument();
    expect(screen.queryByTestId("subtask-card:itm_sub_1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
    expect(screen.getByTestId("subtask-card:itm_sub_1")).toBeInTheDocument();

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
    fireEvent.click(screen.getByTestId("settings-row-appearance"));
    const chartSeg = screen.getByTestId("chart-style-segments");
    fireEvent.click(within(chartSeg).getByRole("tab", { name: "交互堆叠细柱" }));

    // Also verify dark theme token switch
    const themeSeg = screen.getByTestId("theme-segments");
    fireEvent.click(within(themeSeg).getByRole("tab", { name: "深色" }));
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Return to Usage tab -> stacked chart should render
    fireEvent.click(screen.getByLabelText("返回设置"));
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
    fireEvent.click(screen.getByTestId("subtask-retry:sub_failed_demo"));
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

    // Pin thr_kv_cache from ThreadScreen header
    fireEvent.click(screen.getByTestId("thread-pin-btn"));
    await waitFor(() => {
      expect(demo.thread("thr_kv_cache")?.summary.pinned).toBe(true);
    });

    // Archive thr_kv_cache and return to ThreadsTab -> hidden from active list, visible in Archived filter!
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
    fireEvent.click(screen.getByTestId("thread-archive-btn"));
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

    // Desktop ModePicker trigger keeps "自动编辑", while popover uses compact GPUI style:
    // Auto first with default marker, no leading row icons, right-side centered check, pending/cap notices intact.
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动编辑");
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const modeMenu = screen.getByTestId("mode-menu");
    const menuItems = within(modeMenu).getAllByRole("menuitemradio");
    expect(menuItems.map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:auto_edit",
      "mode-option:read_only",
      "mode-option:approval_required",
      "mode-option:full_access",
    ]);
    expect(within(modeMenu).getByTestId("mode-option:auto_edit")).toHaveTextContent("Auto 自动编辑（默认）");
    expect(within(modeMenu).getByTestId("mode-option:read_only")).toHaveTextContent("只读规划");
    expect(within(modeMenu).getByTestId("mode-option:approval_required")).toHaveTextContent("严格审批");
    expect(within(modeMenu).getByTestId("mode-option:full_access")).toHaveTextContent("完全访问");
    // No leading icons on desktop rows: active row has only the 1 right-side check SVG; inactive rows have 0 SVGs
    expect(within(modeMenu).getByTestId("mode-option:auto_edit").querySelectorAll("svg")).toHaveLength(1);
    expect(within(modeMenu).getByTestId("mode-option:read_only").querySelectorAll("svg")).toHaveLength(0);
    expect(within(modeMenu).getByTestId("mode-option:approval_required").querySelectorAll("svg")).toHaveLength(0);
    // Pending approval notice preserved in active thread
    expect(modeMenu).toHaveTextContent("切换仅对后续操作生效");
    // Full access confirmation dialog still required before enabling full_access
    fireEvent.click(within(modeMenu).getByTestId("mode-option:full_access"));
    expect(screen.getByTestId("mode-full-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("mode-full-cancel"));
    expect(screen.queryByTestId("mode-full-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent("自动编辑");

    // Draft (new thread) desktop ModePicker uses the same compact style, enforces agy native lock, and respects caps
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const draftMenu = screen.getByTestId("mode-menu");
    expect(within(draftMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:auto_edit",
      "mode-option:read_only",
      "mode-option:approval_required",
      "mode-option:full_access",
    ]);
    fireEvent.click(screen.getByTestId("mode-trigger"));
    // Switching draft runtime to Antigravity (agy) shows locked native profile notice instead of Auto options
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(screen.getByTestId("model-runtime:agy"));
    fireEvent.click(screen.getByTestId("model-option:gemini-2.5-pro"));
    fireEvent.click(screen.getByTestId("mode-trigger"));
    expect(screen.getByTestId("mode-native-profile-lock")).toHaveTextContent("agy_native_default");
    expect(screen.queryByTestId("mode-option:auto_edit")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("mode-trigger"));
    // Switching draft machine to gpu-box-01 via machine sheet dialog leaves agy and restores Auto popover
    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /gpu-box-01/ }));
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const gpuMenu = screen.getByTestId("mode-menu");
    expect(within(gpuMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:auto_edit",
      "mode-option:read_only",
      "mode-option:approval_required",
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
    // Sonnet 4.6 supports fastOutput -> `快速` checkbox visible
    expect(within(modelPicker).getByTestId("model-fast")).toBeInTheDocument();
    // Switch to Opus 4.6 (fastOutput = false) -> `快速` checkbox MUST disappear!
    fireEvent.click(within(modelPicker).getByTestId("model-option:claude-opus-4-6"));
    await waitFor(() => {
      expect(screen.queryByTestId("model-picker")).not.toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("model-trigger"));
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
    fireEvent.click(screen.getByTestId("palette-cmd:theme-dark"));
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

    // Desktop ModePicker respects machine permissionCeiling="auto_edit": Auto first, full_access hidden, cap notice visible
    fireEvent.click(screen.getByTestId("mode-trigger"));
    const cappedMenu = screen.getByTestId("mode-menu");
    expect(within(cappedMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("data-testid"))).toEqual([
      "mode-option:auto_edit",
      "mode-option:read_only",
      "mode-option:approval_required",
    ]);
    expect(within(cappedMenu).queryByTestId("mode-option:full_access")).not.toBeInTheDocument();
    expect(cappedMenu).toHaveTextContent("当前机器/运行时策略上限");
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
      expect(screen.getByText("插话指令")).toBeInTheDocument();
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

    // Selected pinned unread row: title rendered cleanly, single "置顶" detail (NO duplicated <Pin /> svg inside row head!),
    // unread + metadata preserved on line 2 and row aria-label, and sibling hover/selected controls remain accessible.
    const selectedShell = screen.getByTestId("thread-row-shell:thr_web_push");
    const selectedRow = screen.getByTestId("thread-row:thr_web_push");
    expect(selectedShell).toHaveClass("bosun-sidebar-thread-shell--active");
    expect(screen.getByTestId("thread-title:thr_web_push")).toHaveTextContent("Build Rust Desktop Core & Client Engine");
    expect(screen.getByTestId("thread-pinned:thr_web_push")).toHaveTextContent("置顶");
    expect(screen.getAllByTestId("thread-pinned:thr_web_push")).toHaveLength(1);
    expect(selectedRow.querySelectorAll("svg.lucide-pin")).toHaveLength(0);
    expect(screen.getByTestId("thread-unread:thr_web_push")).toHaveTextContent("2 未读");
    expect(selectedRow.getAttribute("aria-label")).toContain("置顶");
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
      const makeSnapshot = (authState: unknown) => ({
        state: {
          connectionState: { kind: "disconnected" },
          authState,
          machines: [],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
          settings: { relayUrl: "ws://127.0.0.1:41235/ws", accountUrl: "http://127.0.0.1:41235" },
          pendingDeviceJoins: [],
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
                return new Response(JSON.stringify(makeSnapshot({ kind: "signed_out" })), {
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

  it("renders truthful device online states (online/offline/unknown), separates removed devices, and supports bilateral DeviceApprovalModal", async () => {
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
    let pendingJoins: PendingDeviceJoin[] = [
      {
        id: "rv_join_1",
        device: "dev_fresh_mac",
        role: "client",
        name: "Bosun Mac",
        platform: "macos",
        sas: "482910",
        expiresAt: Date.now() + 180_000,
      },
    ];
    const joinDecisions: { id: string; approve: boolean }[] = [];
    const listeners = new Set<() => void>();

    const wrappedSource: BosunDataSource = Object.assign(
      Object.create(Object.getPrototypeOf(demo)),
      demo,
      {
        mode: "live" as const,
        accountId: "acc_test_12345",
        devices: () => roster,
        pendingDeviceJoins: () => pendingJoins,
        respondDeviceJoin: async (id: string, approve: boolean) => {
          joinDecisions.push({ id, approve });
          pendingJoins = pendingJoins.filter(j => j.id !== id);
          for (const fn of listeners) fn();
        },
        subscribe: (fn: (ev: import("@bosun/client-core").DataEvent) => void) => {
          const unsub = demo.subscribe(fn);
          const ping = () => fn({ type: "device_joins" });
          listeners.add(ping);
          return () => {
            unsub();
            listeners.delete(ping);
          };
        },
      },
    );

    render(<App initialSource={wrappedSource} />);

    // 1. Bilateral DeviceApprovalModal surfaces automatically with exact device info and 6-digit code
    const modal = screen.getByTestId("device-approval-modal");
    expect(modal).toHaveTextContent("Bosun Mac");
    expect(modal).toHaveTextContent("macOS");
    expect(screen.getByTestId("device-join-sas")).toHaveTextContent("482910");
    expect(modal.textContent).not.toMatch(/CPace|SAS|X25519|Ed25519/);

    // Approve join -> dispatches respondDeviceJoin(id, true) and closes modal
    fireEvent.click(screen.getByTestId("device-join-approve-btn"));
    await waitFor(() => {
      expect(joinDecisions).toEqual([{ id: "rv_join_1", approve: true }]);
      expect(screen.queryByTestId("device-approval-modal")).not.toBeInTheDocument();
    });

    // 2. Open Desktop Settings -> Account section: check online/offline/unknown states and active vs removed separation
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:account"));

    expect(screen.getByTestId("settings-active-device:dev_web_current")).toHaveTextContent("在线");
    expect(screen.getByTestId("settings-active-device:dev_client_unknown")).toHaveTextContent("已授权");
    expect(screen.getByTestId("settings-active-device:dev_client_unknown")).not.toHaveTextContent("离线");
    expect(screen.getByTestId("settings-active-device:dev_machine_offline")).toHaveTextContent("离线");
    expect(screen.queryByTestId("settings-active-device:dev_old_removed")).not.toBeInTheDocument();
    expect(screen.getByTestId("settings-removed-device:dev_old_removed")).toHaveTextContent("已移除");
    expect(screen.getByTestId("settings-pairing-guidance").textContent).not.toMatch(/CPace|SAS/);

    demo.close();
  });

  it("supports desktop bridge existing-account approval request and avoids dead-end buttons when no sponsor is online", async () => {
    setDesktopViewport();
    const calls: string[] = [];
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
            pendingDeviceJoins: [],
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
            if (body.kind === "startDevicePairing") {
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

    // 1. Online sponsor available on Desktop bridge -> shows request-approval button & displays 6-digit code
    const bridgeOnline = makeBridge(true);
    const { unmount: unmountOnline } = render(
      <App initialSource={bridgeOnline} initialSignedIn={false} />,
    );
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "user@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-pair-start-btn")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("signin-pair-start-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-pair-sas")).toHaveTextContent("654321"));
    expect(calls).toContain("startDevicePairing");
    unmountOnline();
    bridgeOnline.close();

    // 2. No sponsor online -> truthful guidance, NO dead-end request-approval button
    const bridgeOffline = makeBridge(false);
    const { unmount: unmountOffline } = render(
      <App initialSource={bridgeOffline} initialSignedIn={false} />,
    );
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "user@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-no-online-sponsor")).toBeInTheDocument());
    expect(screen.queryByTestId("signin-pair-start-btn")).not.toBeInTheDocument();
    unmountOffline();
    bridgeOffline.close();
  });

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
    fireEvent.click(screen.getByTestId("task-board-orchestrate"));
    expect(screen.getByTestId("task-orchestrator-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("orchestrator-close"));
    expect(screen.queryByTestId("task-orchestrator-modal")).not.toBeInTheDocument();

    demo.close();
  });
});
