import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DemoDataSource, type BosunDataSource, type DataEvent, type MachineId, type WakeJobRecord } from "@bosun/client-core";
import { App } from "./App.tsx";
import { WakeAndWebhookPanel } from "./components/AutomationPanels.tsx";
import { useWorkspaceLayout } from "./state/workspace-layout.tsx";

const HERE = dirname(fileURLToPath(import.meta.url));

function setViewport(width: number, height = 900) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, writable: true, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

describe("P0 & P1 Automation Center, Multi-Desktop Split Panes, and Browser Sharing", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setViewport(1440, 900);
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("supports on-demand split panes & multiple desktops with per-pane draft/shortcut isolation, persistence, and mobile single-column switching", () => {
    const demo = new DemoDataSource();
    const { unmount } = render(<App initialSource={demo} />);

    // Default single-desktop single-pane view stays clean (no workspace strip shown until requested)
    expect(screen.queryByTestId("workspace-desktop-strip")).not.toBeInTheDocument();
    expect(screen.queryByTestId("multi-pane-grid")).not.toBeInTheDocument();

    // Split into 2 parallel session panes on Desktop 1
    fireEvent.click(screen.getByTestId("topbar-split-session-btn"));
    expect(screen.getByTestId("workspace-desktop-strip")).toBeInTheDocument();
    const grid = screen.getByTestId("multi-pane-grid");
    const paneCells = Array.from(grid.querySelectorAll<HTMLElement>('[data-testid^="pane:"]'));
    expect(paneCells.length).toBe(2);

    const pane1 = paneCells[0]!;
    const pane2 = paneCells[1]!;
    const pane2Id = pane2.getAttribute("data-testid")!.replace(/^pane:/, "");

    // ZERO browser-native <select> controls when split (uses shared styled portaled ChoiceSelect!)
    expect(document.querySelectorAll("select").length).toBe(0);
    expect(within(pane2).getByTestId(`pane-thread-select:${pane2Id}`)).toHaveAttribute("aria-haspopup", "listbox");

    // Type independent drafts + attach file in Pane 1 and Pane 2 — verify strict isolation!
    fireEvent.mouseDown(pane1);
    const input1 = within(pane1).getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input1, { target: { value: "窗格一独立草稿" } });

    fireEvent.mouseDown(pane2);
    const input2 = within(pane2).getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input2, { target: { value: "窗格二独立草稿" } });
    const fileInput2 = within(pane2).getByTestId("mobile-composer").querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput2, {
      target: { files: [new File(["pane2 attachment"], "pane2-note.txt", { type: "text/plain" })] },
    });
    expect(within(pane2).getByTestId("attachment-chip:pane2-note.txt")).toBeInTheDocument();
    expect(within(pane1).queryByTestId("attachment-chip:pane2-note.txt")).not.toBeInTheDocument();

    expect(input1.value).toBe("窗格一独立草稿");
    expect(input2.value).toBe("窗格二独立草稿");

    // Switching Pane 2 to a DIFFERENT thread via styled ChoiceSelect MUST NOT leak Pane 2's previous draft or attachment!
    fireEvent.click(within(pane2).getByTestId(`pane-thread-select:${pane2Id}`));
    const pickerMenu = screen.getByRole("listbox", { name: "切换窗格会话" });
    const otherOption = Array.from(pickerMenu.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      opt => opt.getAttribute("aria-selected") !== "true",
    )!;
    const origOption = Array.from(pickerMenu.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      opt => opt.getAttribute("aria-selected") === "true",
    )!;
    const origOptTestId = origOption.getAttribute("data-testid")!;
    fireEvent.click(otherOption);
    expect((within(pane2).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(within(pane2).queryByTestId("attachment-chip:pane2-note.txt")).not.toBeInTheDocument();
    // Switching Pane 2 BACK restores its original thread's draft & attachment cleanly!
    fireEvent.click(within(pane2).getByTestId(`pane-thread-select:${pane2Id}`));
    fireEvent.click(screen.getByTestId(origOptTestId));
    expect((within(pane2).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("窗格二独立草稿");
    expect(within(pane2).getByTestId("attachment-chip:pane2-note.txt")).toBeInTheDocument();

    // ⌘F opens in-thread find ONLY in the focused pane (Pane 2), never Pane 1!
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(within(pane2).getByTestId("thread-find-bar")).toBeInTheDocument();
    expect(within(pane1).queryByTestId("thread-find-bar")).not.toBeInTheDocument();

    // Add a second desktop (`桌面 2`), switch back to `桌面 1` -> Pane 1 & Pane 2 drafts remain intact!
    fireEvent.click(screen.getByTestId("topbar-new-desktop-btn"));
    const desktopTabs = screen.getAllByRole("tab");
    expect(desktopTabs.length).toBe(2);
    expect(screen.queryByTestId("multi-pane-grid")).not.toBeInTheDocument();

    fireEvent.click(desktopTabs[0]!);
    const restoredPanes = Array.from(
      screen.getByTestId("multi-pane-grid").querySelectorAll<HTMLElement>('[data-testid^="pane:"]'),
    );
    expect(restoredPanes.length).toBe(2);
    expect((within(restoredPanes[0]!).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("窗格一独立草稿");
    expect((within(restoredPanes[1]!).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("窗格二独立草稿");

    unmount();

    // Reloading restores persisted 2-desktop + 2-pane layout on desktop...
    const { unmount: unmount2 } = render(<App initialSource={demo} />);
    expect(screen.getByTestId("workspace-desktop-strip")).toBeInTheDocument();
    expect(screen.getByTestId("multi-pane-grid").querySelectorAll('[data-testid^="pane:"]').length).toBe(2);
    unmount2();

    // ...and renders as a single-column switcher (NO side-by-side split grid) on mobile 390px!
    setViewport(390, 844);
    const { unmount: unmountMob } = render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    expect(screen.getByTestId("mobile-workspace-switcher")).toBeInTheDocument();
    expect(screen.queryByTestId("multi-pane-grid")).not.toBeInTheDocument();
    unmountMob();
    demo.close();
  });

  it("renders Global Inbox, Plan Lifecycle, Parent Agent Child Decisions, Delivery Watches, Wake/Cron/Webhooks, and Scoped Browser Sharing end-to-end", async () => {
    const demo = new DemoDataSource();
    const { unmount } = render(<App initialSource={demo} />);

    // Active thread (`thr_web_push`) initially displays unobtrusive active browser-share banner
    expect(screen.getByTestId("thread-browser-share-banner")).toHaveTextContent("http://127.0.0.1:4173");

    // Navigate to Task Center
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    expect(screen.getByTestId("tasks-desktop-root")).toBeInTheDocument();

    // 1. Global Inbox (P1 #6): separates needs_user vs waiting_external, collapses routine items by default
    fireEvent.click(screen.getByTestId("task-center-tab:inbox"));
    expect(screen.getByTestId("global-inbox-panel")).toBeInTheDocument();
    expect(screen.getByTestId("inbox-expand-routine")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("inbox-item:inbox_dec_dec_escalate_prod_1")).toHaveTextContent("升级决策");
    expect(screen.getByTestId("inbox-item:inbox_watch_watch_ci_412")).toHaveTextContent("等待外部");
    expect(screen.getByTestId("inbox-item:inbox_wake_wake_arm_offline")).toHaveTextContent("等待在线");
    fireEvent.click(screen.getByTestId("inbox-expand-routine"));
    expect(screen.getByTestId("inbox-expand-routine")).toHaveAttribute("aria-expanded", "true");

    // 2. Plan Lifecycle (P0 #2), Parent Child Decisions (P0 #3), Delivery Watches (P0 #4)
    fireEvent.click(screen.getByTestId("task-center-tab:plans"));
    expect(screen.getByTestId("plan-delivery-panel")).toBeInTheDocument();
    expect(screen.getByTestId("plan-status:plan_web_push_release")).toHaveTextContent("等待外部状态");
    expect(screen.getByTestId("plan-ext-wait:pi_2")).toHaveTextContent("外部等待");

    // Edit & confirm `plan_kv_rollout`
    fireEvent.click(screen.getByTestId("plan-edit:plan_kv_rollout"));
    fireEvent.change(screen.getByTestId("plan-edit-input:plan_kv_rollout"), {
      target: { value: "KV Cache 优化计划（已编辑）" },
    });
    fireEvent.click(screen.getByTestId("plan-edit-save:plan_kv_rollout"));
    expect(await screen.findByText("KV Cache 优化计划（已编辑）")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("plan-confirm:plan_kv_rollout"));
    expect(await screen.findByTestId("plan-status:plan_kv_rollout")).toHaveTextContent("执行中");
    // Pause & resume the confirmed plan via actual UI controls (verifies bound `source.pausePlan` / `source.resumePlan`)
    fireEvent.click(screen.getByTestId("plan-pause:plan_kv_rollout"));
    expect(await screen.findByTestId("plan-status:plan_kv_rollout")).toHaveTextContent("已暂停");
    fireEvent.click(screen.getByTestId("plan-resume:plan_kv_rollout"));
    expect(await screen.findByTestId("plan-status:plan_kv_rollout")).toHaveTextContent("执行中");

    // Parent Agent auto-resolved decision vs escalated decision
    expect(screen.getByTestId("decision-card:dec_parent_auto_1")).toHaveTextContent("父 Agent 已自动处理");
    expect(screen.getByTestId("decision-card:dec_escalate_prod_1")).toHaveTextContent("升级等你决策");
    fireEvent.click(screen.getByTestId("decision-reject:dec_escalate_prod_1"));
    expect(await screen.findByTestId("decision-card:dec_escalate_prod_1")).toHaveTextContent("你已拒绝");

    // Delivery watches: read-only authority badge, failure log + next step, and cancel
    expect(screen.getByTestId("watch-readonly:watch_ci_412")).toHaveTextContent("只读观测 · 不自动合并/发布");
    expect(screen.getByTestId("watch-card:watch_deploy_staging")).toHaveTextContent("/readyz");
    expect(screen.getByTestId("watch-log:watch_deploy_staging")).toHaveAttribute(
      "href",
      "https://ci.example.test/runs/88214",
    );
    fireEvent.click(screen.getByTestId("watch-cancel:watch_ci_412"));
    expect(await screen.findByTestId("watch-card:watch_ci_412")).toHaveTextContent("cancelled");

    // 3. Wake Timers (P0 #1) + Cron & Authenticated Webhooks (P1 #5)
    fireEvent.click(screen.getByTestId("task-center-tab:schedules"));
    expect(screen.getByTestId("wake-webhook-panel")).toBeInTheDocument();
    expect(screen.getByTestId("wake-state:wake_arm_offline")).toHaveTextContent("等待在线");
    // Legacy wake jobs without explicit `action` default to `仅提醒` (`notify_only`)
    expect(screen.getByTestId("wake-action-badge:wake_ci_check")).toHaveTextContent("仅提醒");
    expect(screen.getByTestId("wake-action-notify_only")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByTestId("wake-kind-cron"));
    fireEvent.change(screen.getByTestId("wake-title-input"), { target: { value: "每日构建巡检" } });
    fireEvent.click(screen.getByTestId("wake-create-submit"));
    expect(await screen.findByText("每日构建巡检")).toBeInTheDocument();

    // Switching to explicit `continue_thread` requires non-empty continuationPrompt and persists action
    fireEvent.click(screen.getByTestId("wake-kind-delay"));
    fireEvent.click(screen.getByTestId("wake-action-continue_thread"));
    expect(screen.getByTestId("wake-continuation-prompt")).toBeInTheDocument();
    expect(screen.getByTestId("wake-continuation-note")).toHaveTextContent("权限上限");
    fireEvent.change(screen.getByTestId("wake-title-input"), { target: { value: "自动续跑验证" } });
    fireEvent.click(screen.getByTestId("wake-create-submit"));
    expect(await screen.findByTestId("wake-webhook-error")).toHaveTextContent("续跑指令");
    fireEvent.change(screen.getByTestId("wake-continuation-prompt"), {
      target: { value: "检查最新 CI 日志并修复失败用例" },
    });
    fireEvent.click(screen.getByTestId("wake-create-submit"));
    expect(await screen.findByText("自动续跑验证")).toBeInTheDocument();
    const contJob = demo.wakeJobs().find(j => j.title === "自动续跑验证");
    expect(contJob?.action).toBe("continue_thread");
    expect(contJob?.continuationPrompt).toBe("检查最新 CI 日志并修复失败用例");
    expect(screen.getByTestId(`wake-action-badge:${contJob!.id}`)).toHaveTextContent("自动续跑");
    expect(screen.getByTestId(`wake-prompt-preview:${contJob!.id}`)).toHaveTextContent("检查最新 CI 日志并修复失败用例");

    // Pause and resume existing wake job
    fireEvent.click(screen.getByTestId("wake-pause:wake_ci_check"));
    expect(await screen.findByTestId("wake-state:wake_ci_check")).toHaveTextContent("已暂停");
    fireEvent.click(screen.getByTestId("wake-resume:wake_ci_check"));
    expect(await screen.findByTestId("wake-state:wake_ci_check")).toHaveTextContent("已排程");

    // Webhook short-secret rejected, valid HMAC secret accepted
    fireEvent.change(screen.getByTestId("webhook-name-input"), { target: { value: "Release Hook" } });
    fireEvent.change(screen.getByTestId("webhook-secret-input"), { target: { value: "short" } });
    fireEvent.click(screen.getByTestId("webhook-create-submit"));
    expect(await screen.findByTestId("wake-webhook-error")).toHaveTextContent("至少 16 位");

    fireEvent.change(screen.getByTestId("webhook-secret-input"), { target: { value: "whsec_valid_0123456789" } });
    fireEvent.click(screen.getByTestId("webhook-create-submit"));
    expect(await screen.findByText("Release Hook")).toBeInTheDocument();

    // 4. Scoped, Revocable Browser Sharing (P1 #8)
    fireEvent.click(screen.getByTestId("task-center-tab:browser"));
    expect(screen.getByTestId("browser-share-panel")).toBeInTheDocument();

    // Reject disallowed scheme
    fireEvent.change(screen.getByTestId("browser-share-origin"), { target: { value: "chrome://settings" } });
    fireEvent.click(screen.getByTestId("browser-share-submit"));
    expect(await screen.findByTestId("browser-share-error")).toHaveTextContent("http://");

    // Create valid scoped operate session & revoke active session immediately
    fireEvent.change(screen.getByTestId("browser-share-origin"), { target: { value: "http://127.0.0.1:8080" } });
    fireEvent.change(screen.getByTestId("browser-share-label"), { target: { value: "本地联调窗口" } });
    fireEvent.click(screen.getByTestId("browser-share-scope-operate"));
    fireEvent.click(screen.getByTestId("browser-share-submit"));
    expect(await screen.findByText("本地联调窗口")).toBeInTheDocument();

    // Revoke original active share
    fireEvent.click(screen.getByTestId("browser-share-revoke:bshare_local_preview"));
    expect(await screen.findByTestId("browser-share-card:bshare_local_preview")).toHaveTextContent("已停止");

    unmount();
    demo.close();
  });

  it("opens linked subtasks in the RIGHT split pane on desktop while keeping parent intact, isolates per parent, handles unavailable children, and navigates single-view on mobile", async () => {
    const demo = new DemoDataSource();
    const { unmount } = render(<App initialSource={demo} />);

    // Child threads do NOT duplicate as top-level sidebar rows (nested under parent subtask rows instead)
    expect(screen.queryByTestId("thread-row:thr_sub_sw_verify")).not.toBeInTheDocument();
    expect(screen.getByTestId("thread-row:thr_web_push")).toBeInTheDocument();

    // Type draft + attach file in parent `thr_web_push`
    const leftWorkspace = screen.getByTestId("desktop-workspace-card");
    const parentInput = within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(parentInput, { target: { value: "父会话未发送草稿" } });
    const parentFileInput = within(leftWorkspace)
      .getByTestId("mobile-composer")
      .querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(parentFileInput, {
      target: { files: [new File(["parent spec"], "parent-spec.txt", { type: "text/plain" })] },
    });
    expect(within(leftWorkspace).getByTestId("attachment-chip:parent-spec.txt")).toBeInTheDocument();

    // 1. Expand routine subtasks in parent timeline and click linked subtask `itm_sub_1` -> opens child on RIGHT!
    fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
    fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));

    const rightPane = screen.getByTestId("subtask-right-pane");
    expect(rightPane).toHaveAttribute("data-child-thread", "thr_sub_sw_verify");
    expect(screen.getByTestId("subtask-right-breadcrumb")).toHaveTextContent("重构 Web Push 加密管线");
    expect(screen.getByTestId("subtask-locate:itm_sub_1")).toHaveTextContent("正在右侧显示");

    // Parent remains visible on LEFT with draft & attachment untouched!
    expect((within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("父会话未发送草稿");
    expect(within(leftWorkspace).getByTestId("attachment-chip:parent-spec.txt")).toBeInTheDocument();

    // 2. Repeat click from sidebar (`subtask-row:itm_sub_1`) reuses the SAME tab (no duplicates!) and focuses child composer
    fireEvent.click(screen.getByTestId("subtask-row:itm_sub_1"));
    expect(screen.getAllByTestId("split-pane-tab:child:thr_sub_sw_verify")).toHaveLength(1);
    expect(document.activeElement).toBe(within(rightPane).getByTestId("composer-input"));

    // 3. Running child reply queues strictly on child thread (`queue-btn`) & authorized approval operates strictly on child!
    const childInput = within(rightPane).getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(childInput, { target: { value: "补充 iOS Safari 深链测试" } });
    fireEvent.click(within(rightPane).getByTestId("queue-btn"));
    expect(await within(rightPane).findByText("补充 iOS Safari 深链测试")).toBeInTheDocument();
    expect(demo.thread("thr_sub_sw_verify")?.queued.some(q => q.text.includes("补充 iOS Safari"))).toBe(true);
    expect(demo.thread("thr_web_push")?.queued.some(q => q.text.includes("补充 iOS Safari"))).toBe(false);
    expect((within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("父会话未发送草稿");

    // Approve child's own pending approval card (`itm_sw_ap_1`) -> parent approvals remain untouched!
    const parentPendingBefore = demo
      .thread("thr_web_push")!
      .items.filter(i => i.kind === "approval" && i.state === "pending").length;
    fireEvent.click(within(rightPane).getByTestId("approve-once:itm_sw_ap_1"));
    const childApItem = demo
      .thread("thr_sub_sw_verify")!
      .items.find(i => i.kind === "approval" && i.id === "itm_sw_ap_1");
    expect(childApItem?.kind === "approval" ? childApItem.state : null).toBe("approved");
    expect(
      demo.thread("thr_web_push")!.items.filter(i => i.kind === "approval" && i.state === "pending").length,
    ).toBe(parentPendingBefore);

    // 4. Right split keeps Files/Diff, Subtasks, and Artifacts tabs working; opening a 2nd child from right Subtasks works!
    fireEvent.click(screen.getByTestId("split-pane-tab:files"));
    expect(screen.queryByTestId("subtask-right-pane")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("split-pane-tab:artifacts"));
    expect(within(screen.getByTestId("desktop-split-pane")).getByText("Web Push 协议校验报告.html")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("split-pane-tab:subtasks"));
    fireEvent.click(screen.getByTestId("split-subtask-open:itm_sub_2"));
    expect(screen.getByTestId("subtask-right-pane")).toHaveAttribute("data-child-thread", "thr_sub_cors_check");

    // 5. Clicking offline/unlinked subtask (`itm_sub_offline_long`) stays on parent with honest inline notice!
    fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_offline_long"));
    expect(screen.getByTestId("subtask-unavailable-notice")).toHaveTextContent("离线");
    expect((within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("父会话未发送草稿");

    // 6. Switching to another parent (`thr_kv_cache`) isolates right-split state (no child bleed from `thr_web_push`)!
    fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
    expect(screen.queryByTestId("desktop-split-pane")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    expect(screen.getByTestId("subtask-right-pane")).toHaveAttribute("data-child-thread", "thr_sub_cors_check");

    // 7. Closing child tabs returns cleanly to parent on the left
    fireEvent.click(screen.getByTestId("subtask-right-close"));
    expect(screen.getByTestId("subtask-right-pane")).toHaveAttribute("data-child-thread", "thr_sub_sw_verify");
    fireEvent.click(screen.getByTestId("subtask-right-close"));
    expect(screen.queryByTestId("desktop-split-pane")).not.toBeInTheDocument();
    expect((within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("父会话未发送草稿");

    // 8. Opening linked subtask from Task Center list (`task-child:itm_sub_1`) opens parent on LEFT + child on RIGHT!
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    fireEvent.click(screen.getByTestId("task-child:itm_sub_1"));
    expect(screen.getByTestId("subtask-right-pane")).toHaveAttribute("data-child-thread", "thr_sub_sw_verify");
    expect(within(screen.getByTestId("desktop-workspace-card")).getByTestId("thread-screen")).toHaveAttribute(
      "data-thread-id",
      "thr_web_push",
    );

    // 9. Opening linked subtask from Orchestration Map opens parent on LEFT + child on RIGHT!
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    fireEvent.click(screen.getByTestId("task-center-tab:map"));
    fireEvent.click(screen.getByTestId("task-map-node:itm_sub_1"));
    fireEvent.click(screen.getByTestId("task-child:itm_sub_1"));
    expect(screen.getByTestId("subtask-right-pane")).toHaveAttribute("data-child-thread", "thr_sub_sw_verify");

    unmount();

    // 10. Mobile (`390x844`): single-view child navigation + Back returns to the EXACT same parent with draft intact!
    setViewport(390, 844);
    const { unmount: unmountMob } = render(<App initialSource={demo} />);
    expect(screen.queryByTestId("thread-row:thr_sub_sw_verify")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "手机端父会话草稿" } });
    fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
    fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));

    // Child opened in single view (NO desktop split pane) with parent return breadcrumb!
    expect(screen.queryByTestId("desktop-split-pane")).not.toBeInTheDocument();
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_sub_sw_verify");
    expect(screen.getByTestId("mobile-subtask-parent-bar")).toHaveTextContent("重构 Web Push 加密管线");

    // Clicking Back returns to the exact parent (`thr_web_push`) with parent draft intact!
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_web_push");
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("手机端父会话草稿");

    unmountMob();
    demo.close();
  });

  it("enforces shared outer-container focus styling without nested blue outlines across parent, right child, multi-pane, new-thread, mobile, and automation inputs while keeping keyboard & forced-colors accessibility", () => {
    const tokensCss = readFileSync(resolve(HERE, "./styles/tokens.css"), "utf8");
    const appCss = readFileSync(resolve(HERE, "./styles/app.css"), "utf8");

    // 1. CSS contract: Bosun focus tokens exist in light & dark, global focus-visible stays intact (no blanket suppression),
    // inner composite inputs suppress nested rings while outer containers + `.field` show quiet shared focus, and forced-colors is covered.
    expect(tokensCss).toContain("--composer-focus-border:");
    expect(tokensCss).toContain("--composer-focus-ring:");
    expect(appCss).toMatch(/button:focus-visible,[\s\S]*?a:focus-visible,[\s\S]*?\[tabindex\]:focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--focus\)/);
    expect(appCss).toMatch(/\.composer-textarea:focus,\s*\.composer-textarea:focus-visible\s*\{[\s\S]*?outline:\s*none;[\s\S]*?box-shadow:\s*none;/);
    expect(appCss).toMatch(/\.composer-box--focused,[\s\S]*?\.composer-box:has\(\.composer-textarea:focus-visible\)\s*\{[\s\S]*?border-color:\s*var\(--composer-focus-border\);[\s\S]*?box-shadow:\s*0 0 0 2px var\(--composer-focus-ring\)/);
    expect(appCss).toMatch(/\.field:focus,\s*\.field:focus-visible\s*\{[\s\S]*?outline:\s*none;[\s\S]*?border-color:\s*var\(--composer-focus-border\);[\s\S]*?box-shadow:\s*0 0 0 2px var\(--composer-focus-ring\)/);
    expect(appCss).toMatch(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.composer-box--focused[\s\S]*?\.field:focus-visible[\s\S]*?outline:\s*2px solid Highlight/);

    const demo = new DemoDataSource();
    const { unmount } = render(<App initialSource={demo} />);

    // 2. Parent composer uses shared `.composer-box` focus state (outer border/ring, no child-specific variant)
    const leftWorkspace = screen.getByTestId("desktop-workspace-card");
    const parentComposer = within(leftWorkspace).getByTestId("composer-card");
    const parentTextarea = within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement;
    expect(parentTextarea.className).toContain("composer-textarea");
    fireEvent.focus(parentTextarea);
    expect(parentComposer).toHaveAttribute("data-focused", "true");
    expect(parentComposer.className).toContain("composer-box--focused");
    fireEvent.blur(parentTextarea);
    expect(parentComposer).toHaveAttribute("data-focused", "false");

    // 3. Right child composer: initial autofocus AND repeat-click re-focus both activate `.composer-box--focused` cleanly
    fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
    fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));
    const rightPane = screen.getByTestId("subtask-right-pane");
    const childComposer = within(rightPane).getByTestId("composer-card");
    const childTextarea = within(rightPane).getByTestId("composer-input") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(childTextarea);
    expect(childComposer).toHaveAttribute("data-focused", "true");
    expect(childComposer.className).toContain("composer-box--focused");
    expect(childTextarea.className).toContain("composer-textarea");

    // Move real DOM focus back to parent, then click same subtask again -> child re-focuses cleanly via same outer focus state
    act(() => {
      parentTextarea.focus();
    });
    expect(document.activeElement).toBe(parentTextarea);
    expect(childComposer).toHaveAttribute("data-focused", "false");
    expect(parentComposer).toHaveAttribute("data-focused", "true");
    fireEvent.click(screen.getByTestId("subtask-row:itm_sub_1"));
    expect(document.activeElement).toBe(childTextarea);
    expect(childComposer).toHaveAttribute("data-focused", "true");

    // 4. General multi-pane split uses the exact same `.composer-box` + `.composer-textarea`
    fireEvent.click(screen.getByTestId("topbar-split-session-btn"));
    const paneCells = Array.from(
      screen.getByTestId("multi-pane-grid").querySelectorAll<HTMLElement>('[data-testid^="pane:"]'),
    );
    expect(paneCells.length).toBe(2);
    const pane2Composer = within(paneCells[1]!).getByTestId("composer-card");
    const pane2Textarea = within(paneCells[1]!).getByTestId("composer-input");
    fireEvent.focus(pane2Textarea);
    expect(pane2Composer).toHaveAttribute("data-focused", "true");
    expect(pane2Composer.className).toContain("composer-box--focused");

    // 5. New-thread screen composer uses the exact same shared `.composer-box`
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    const newThreadComposer = screen.getByTestId("composer-card");
    const newThreadInput = screen.getByTestId("composer-input");
    fireEvent.focus(newThreadInput);
    expect(newThreadComposer).toHaveAttribute("data-focused", "true");
    expect(newThreadComposer.className).toContain("composer-box--focused");

    // 6. New automation fields (Wake / Webhook / Browser Share) all use shared `.field` class (no unstyled raw inputs)
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    fireEvent.click(screen.getByTestId("task-center-tab:schedules"));
    fireEvent.click(screen.getByTestId("wake-action-continue_thread"));
    for (const id of ["wake-title-input", "wake-continuation-prompt", "webhook-name-input", "webhook-secret-input"]) {
      const el = screen.getByTestId(id);
      expect(el.className).toContain("field");
      act(() => {
        el.focus();
      });
      expect(document.activeElement).toBe(el);
    }
    fireEvent.click(screen.getByTestId("task-center-tab:browser"));
    for (const id of ["browser-share-origin", "browser-share-label"]) {
      const el = screen.getByTestId(id);
      expect(el.className).toContain("field");
      act(() => {
        el.focus();
      });
      expect(document.activeElement).toBe(el);
    }

    unmount();

    // 7. Mobile (`390x844`) composer uses the exact same shared outer focus treatment
    setViewport(390, 844);
    const { unmount: unmountMob } = render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    const mobComposer = screen.getByTestId("composer-card");
    const mobInput = screen.getByTestId("composer-input");
    fireEvent.focus(mobInput);
    expect(mobComposer).toHaveAttribute("data-focused", "true");
    expect(mobComposer.className).toContain("composer-box--focused");
    unmountMob();
    demo.close();
  });

  it("auto-scrolls the active child tab into view horizontally at 1024px without scrolling parent content", () => {
    setViewport(1024, 900);
    const demo = new DemoDataSource();
    const scrollIntoViewSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      const { unmount } = render(<App initialSource={demo} />);

      // Open linked subtask `itm_sub_1` -> appends & activates child tab on the right of the strip
      fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
      fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));

      const tablist = screen.getByTestId("split-pane-tabs");
      const scroller = tablist.parentElement?.classList.contains("segmented-scroll-wrap")
        ? tablist.parentElement
        : tablist;
      const filesTab = screen.getByTestId("split-pane-tab:files");
      const childTab = screen.getByTestId("split-pane-tab:child:thr_sub_sw_verify");
      const parentScroll = within(screen.getByTestId("desktop-workspace-card"))
        .getByTestId("thread-screen")
        .querySelector<HTMLElement>(".scroll-body");

      // Simulate constrained 1024px tab strip geometry (`clientWidth = 220`, `scrollWidth = 420`)
      Object.defineProperty(scroller, "clientWidth", { value: 220, configurable: true });
      Object.defineProperty(scroller, "scrollWidth", { value: 420, configurable: true });
      let currentScrollLeft = 0;
      Object.defineProperty(scroller, "scrollLeft", {
        get: () => currentScrollLeft,
        set: (v: number) => {
          currentScrollLeft = v;
        },
        configurable: true,
      });
      Object.defineProperty(filesTab, "offsetLeft", { value: 4, configurable: true });
      Object.defineProperty(filesTab, "offsetWidth", { value: 88, configurable: true });
      Object.defineProperty(childTab, "offsetLeft", { value: 290, configurable: true });
      Object.defineProperty(childTab, "offsetWidth", { value: 115, configurable: true });

      // Trigger layout recalculation at 1024px -> child tab (`290..405`) MUST scroll horizontally into view!
      window.dispatchEvent(new Event("resize"));
      expect(currentScrollLeft).toBeGreaterThanOrEqual(185);
      expect(290).toBeGreaterThanOrEqual(currentScrollLeft);
      expect(290 + 115).toBeLessThanOrEqual(currentScrollLeft + 220);

      // Parent content scroll MUST stay untouched & `scrollIntoView` MUST NEVER be called
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();
      if (parentScroll) {
        expect(parentScroll.scrollTop).toBe(0);
        expect(parentScroll.scrollLeft).toBe(0);
      }

      // Switching back to the left-most `files` tab (`4..92`) scrolls cleanly back to `0`
      fireEvent.click(filesTab);
      expect(currentScrollLeft).toBe(0);

      // Re-selecting child tab from sidebar scrolls it back into view again cleanly
      fireEvent.click(screen.getByTestId("subtask-row:itm_sub_1"));
      expect(currentScrollLeft).toBeGreaterThanOrEqual(185);

      // Even if the user manually scrolls the strip back to `0`, clicking the SAME subtask again reveals the active child tab!
      currentScrollLeft = 0;
      fireEvent.click(screen.getByTestId("subtask-row:itm_sub_1"));
      expect(currentScrollLeft).toBeGreaterThanOrEqual(185);
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();

      unmount();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
      demo.close();
    }
  });

  it("uses container-aware card headers across approval, question, plan, secret, and subtask cards so title/icon/status stay on one line and context gets a full readable line when tight (390px mobile & 1024px split)", () => {
    const appCss = readFileSync(resolve(HERE, "./styles/app.css"), "utf8");

    // 1. Container query contract on `.action-card` and `.subtask-group` (adapts to ACTUAL card width, never shrinks font or hides data)
    expect(appCss).toMatch(/\.action-card\s*\{[\s\S]*?width:\s*100%;[\s\S]*?container-type:\s*inline-size;[\s\S]*?container-name:\s*action-card;/);
    expect(appCss).toMatch(/\.action-card__title\s*\{[\s\S]*?font-size:\s*13\.5px;[\s\S]*?white-space:\s*nowrap;[\s\S]*?flex-shrink:\s*0;/);
    expect(appCss).toMatch(/@container\s+action-card\s*\(max-width:\s*520px\)\s*\{[\s\S]*?grid-template-areas:\s*"title status"\s*"context context";[\s\S]*?\.action-card__context\s*\{[\s\S]*?white-space:\s*normal;[\s\S]*?overflow:\s*visible;[\s\S]*?text-overflow:\s*clip;/);
    expect(appCss).toMatch(/\.subtask-card\s*\{[\s\S]*?container-type:\s*inline-size;/);
    expect(appCss).toMatch(/@container\s+subtask-group\s*\(max-width:\s*480px\)/);

    const demo = new DemoDataSource();

    // 2. Desktop 1024px right split child `thr_sub_sw_verify` -> `itm_sw_ap_1` renders shared ActionCardHeader structure
    setViewport(1024, 900);
    const { unmount: unmountDesktop } = render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
    fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));

    const rightPane = screen.getByTestId("subtask-right-pane");
    const childApHead = within(rightPane).getByTestId("approval-card-head:itm_sw_ap_1");
    expect(childApHead.querySelector(".action-card__title")?.textContent).toBe("命令执行审批");
    expect(childApHead.querySelector(".action-card__context")?.textContent).toBe("Codex · MacBook Pro (子会话)");
    expect(childApHead.querySelector(".action-card__status")?.textContent).toContain("待审批");
    // No inline font-shrink or `.truncate` class overriding `.action-card__context` container-query behavior
    expect(childApHead.querySelector(".action-card__context")?.className).not.toContain("truncate");

    // 3. Audit all sibling card headings across every demo thread (approval, plan, question, secret, subtask)
    const leftWorkspace = screen.getByTestId("desktop-workspace-card");
    const parentSubtaskHead = within(leftWorkspace).getByTestId("subtask-card-head:itm_sub_offline_long");
    expect(parentSubtaskHead.querySelector(".subtask-card__title")).toBeTruthy();
    expect(within(leftWorkspace).getByTestId("subtask-card-meta:itm_sub_offline_long")).toHaveTextContent("build-arm-02");

    let checkedApprovals = 0;
    let checkedPlans = 0;
    let checkedQuestions = 0;
    let checkedSecrets = 0;
    for (const t of demo.threads()) {
      if (t.parentThreadId) continue;
      const snap = demo.thread(t.id);
      if (!snap) continue;
      const hasActionCards = snap.items.some(
        i => i.kind === "approval" || i.kind === "plan_review" || i.kind === "question" || i.kind === "secret",
      );
      if (!hasActionCards) continue;
      fireEvent.click(screen.getByTestId(`thread-row:${t.id}`));
      const ws = screen.getByTestId("desktop-workspace-card");
      for (const item of snap.items) {
        if (item.kind === "approval") {
          const apHead = within(ws).getByTestId(`approval-card-head:${item.id}`);
          expect(apHead.querySelector(".action-card__title")).toBeTruthy();
          expect(apHead.querySelector(".action-card__context")?.textContent).toBe(item.who);
          expect(apHead.querySelector(".action-card__context")?.className).not.toContain("truncate");
          expect(apHead.querySelector(".action-card__status")).toBeTruthy();
          checkedApprovals += 1;
        }
        if (item.kind === "plan_review") {
          const pHead = within(ws).getByTestId(`plan-card-head:${item.id}`);
          expect(pHead.querySelector(".action-card__title")?.textContent).toBe("执行计划");
          expect(pHead.querySelector(".action-card__context")?.textContent).toContain(item.machine);
          expect(pHead.querySelector(".action-card__context")?.className).not.toContain("truncate");
          expect(pHead.querySelector(".action-card__status")).toBeTruthy();
          checkedPlans += 1;
        }
        if (item.kind === "question") {
          const qHead = within(ws).getByTestId(`question-card-head:${item.id}`);
          expect(qHead.querySelector(".action-card__title")?.textContent).toBe("需要你的选择");
          expect(qHead.querySelector(".action-card__context")?.textContent).toContain(item.machine);
          expect(qHead.querySelector(".action-card__context")?.className).not.toContain("truncate");
          expect(qHead.querySelector(".action-card__status")).toBeTruthy();
          checkedQuestions += 1;
        }
        if (item.kind === "secret") {
          const sHead = within(ws).getByTestId(`secret-card-head:${item.id}`);
          expect(sHead.querySelector(".action-card__title")?.textContent).toBe("密钥请求");
          expect(sHead.querySelector(".action-card__context")?.textContent).toBe(item.label);
          expect(sHead.querySelector(".action-card__context")?.className).toContain("mono");
          expect(sHead.querySelector(".action-card__status")).toBeTruthy();
          checkedSecrets += 1;
        }
      }
    }
    expect(checkedApprovals).toBeGreaterThanOrEqual(1);
    expect(checkedPlans).toBeGreaterThanOrEqual(1);
    expect(checkedQuestions).toBeGreaterThanOrEqual(1);
    expect(checkedSecrets).toBeGreaterThanOrEqual(1);
    unmountDesktop();

    // 4. Mobile 390px child `thr_sub_sw_verify` -> `itm_sw_ap_1` renders identical shared ActionCardHeader with full context visible
    setViewport(390, 844);
    const { unmount: unmountMob } = render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
    fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));

    const mobApHead = screen.getByTestId("approval-card-head:itm_sw_ap_1");
    expect(mobApHead.querySelector(".action-card__title")?.textContent).toBe("命令执行审批");
    expect(mobApHead.querySelector(".action-card__context")?.textContent).toBe("Codex · MacBook Pro (子会话)");
    expect(mobApHead.querySelector(".action-card__status")?.textContent).toContain("待审批");
    unmountMob();
    demo.close();
  });

  it("hides unavailable automation forms/actions and surfaces explicit unavailable & failure states when source lacks optional automation methods (e.g. DesktopBridgeDataSource)", async () => {
    const base = new DemoDataSource();
    // Create a proxy simulating Mac DesktopBridgeDataSource without optional automation write/read methods
    const limitedSource = new Proxy(base, {
      get(target, prop, receiver) {
        if (
          prop === "scheduleWake" ||
          prop === "pauseWake" ||
          prop === "resumeWake" ||
          prop === "cancelWake" ||
          prop === "deleteWake" ||
          prop === "createWebhook" ||
          prop === "setWebhookPaused" ||
          prop === "deleteWebhook" ||
          prop === "createBrowserShare" ||
          prop === "revokeBrowserShare" ||
          prop === "confirmPlanLifecycle" ||
          prop === "updatePlanLifecycle" ||
          prop === "requestPlanRevision" ||
          prop === "pausePlan" ||
          prop === "resumePlan" ||
          prop === "completePlan" ||
          prop === "cancelPlan" ||
          prop === "answerChildDecision" ||
          prop === "cancelDeliveryWatch"
        ) {
          return undefined;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const { unmount } = render(<App initialSource={limitedSource} />);

    // Active thread banner still shows read-only share status, WITHOUT a dead clickable stop button
    const banner = screen.getByTestId("thread-browser-share-banner");
    expect(banner).toBeInTheDocument();
    expect(within(banner).queryByTestId("thread-browser-share-stop:bshare_local_preview")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));

    // 1. Global Inbox: no dead cancel buttons for wake/watch/plan items when methods are absent
    fireEvent.click(screen.getByTestId("task-center-tab:inbox"));
    expect(screen.queryByTestId("inbox-cancel:inbox_watch_watch_ci_412")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-cancel:inbox_wake_wake_arm_offline")).not.toBeInTheDocument();

    // 2. Plan & Delivery: explicit unavailable notice, ZERO dead confirm/edit/pause/cancel/decision/watch buttons
    fireEvent.click(screen.getByTestId("task-center-tab:plans"));
    expect(screen.getByTestId("plan-delivery-unavailable")).toBeInTheDocument();
    expect(screen.queryByTestId("plan-confirm:plan_kv_rollout")).not.toBeInTheDocument();
    expect(screen.queryByTestId("plan-edit:plan_kv_rollout")).not.toBeInTheDocument();
    expect(screen.queryByTestId("decision-approve:dec_escalate_prod_1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("watch-cancel:watch_ci_412")).not.toBeInTheDocument();

    // 3. Wake & Webhook: NO dead create forms or row mutation buttons; clear unavailable notices rendered
    fireEvent.click(screen.getByTestId("task-center-tab:schedules"));
    expect(screen.getByTestId("wake-unavailable-notice")).toBeInTheDocument();
    expect(screen.getByTestId("webhook-unavailable-notice")).toBeInTheDocument();
    expect(screen.queryByTestId("wake-create-form")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wake-create-submit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("webhook-create-form")).not.toBeInTheDocument();
    expect(screen.queryByTestId("webhook-create-submit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wake-pause:wake_ci_check")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wake-delete:wake_ci_check")).not.toBeInTheDocument();

    // 4. Browser Share: NO dead create form or revoke button; clear unavailable notice rendered
    fireEvent.click(screen.getByTestId("task-center-tab:browser"));
    expect(screen.getByTestId("browser-share-unavailable-notice")).toBeInTheDocument();
    expect(screen.queryByTestId("browser-share-form")).not.toBeInTheDocument();
    expect(screen.queryByTestId("browser-share-submit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("browser-share-revoke:bshare_local_preview")).not.toBeInTheDocument();

    unmount();

    // 5. When a supported write action fails, failure MUST be visibly reported (never silent or fake success)
    const failingSource = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "pauseWake") {
          return async () => {
            throw new Error("守护进程拒绝暂停：权限不足");
          };
        }
        if (prop === "revokeBrowserShare") {
          return async () => {
            throw new Error("中继连接已断开");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { unmount: unmountFail } = render(<App initialSource={failingSource} />);
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    fireEvent.click(screen.getByTestId("task-center-tab:schedules"));
    fireEvent.click(screen.getByTestId("wake-pause:wake_ci_check"));
    expect(await screen.findByTestId("wake-webhook-error")).toHaveTextContent("权限不足");

    fireEvent.click(screen.getByTestId("task-center-tab:browser"));
    fireEvent.click(screen.getByTestId("browser-share-revoke:bshare_local_preview"));
    expect(await screen.findByTestId("browser-share-error")).toHaveTextContent("中继连接已断开");
    unmountFail();
    base.close();
  });

  it("isolates workspace layout persistence and pane drafts strictly across account switches without writing Account A's layout to Account B's key", () => {
    const keyA = "bosun.workspace.layout.v1:live:acc_alpha:dev_alpha";
    const keyB = "bosun.workspace.layout.v1:live:acc_beta:dev_beta";
    const keyAnon = "bosun.workspace.layout.v1:anon";
    const betaSaved = {
      desktops: [
        {
          id: "desk_beta_only",
          name: "Beta 专属桌面",
          panes: [{ id: "pane_beta_1", threadId: "thr_kv_cache" }],
          focusedPaneId: "pane_beta_1",
        },
      ],
      activeDesktopId: "desk_beta_only",
    };
    window.localStorage.setItem(keyB, JSON.stringify(betaSaved));

    // 1. Direct live `useWorkspaceLayout` account switch (A -> B -> A) with ZERO intermediate unmount:
    // verifies previous account's layout is NEVER written back to the new account's storage key and drafts never leak.
    const observedRenders: Array<{ key: string; desktopCount: number; draftText: string }> = [];
    let latestApi: ReturnType<typeof useWorkspaceLayout> | null = null;
    function LayoutHarness({ accountKey }: { accountKey: string }) {
      const api = useWorkspaceLayout(accountKey);
      latestApi = api;
      observedRenders.push({
        key: accountKey,
        desktopCount: api.layout.desktops.length,
        draftText: api.getPaneDraft(api.focusedPane.id, "thr_web_push").text,
      });
      return <div data-testid="layout-active-desk">{api.activeDesktop.name}</div>;
    }

    const { rerender, unmount: unmountHook } = render(<LayoutHarness accountKey="live:acc_alpha:dev_alpha" />);
    act(() => {
      latestApi!.addPane("thr_kv_cache");
      latestApi!.addDesktop("thr_web_push");
      latestApi!.setPaneDraftText(latestApi!.focusedPane.id, "thr_web_push", "账号 A 机密草稿");
      latestApi!.setPaneDraftAttachments(latestApi!.focusedPane.id, "thr_web_push", [
        { id: "att_a", name: "alpha-only.txt", mime: "text/plain", bytes: 12, status: "pending", kind: "file" },
      ]);
    });
    expect(window.localStorage.getItem(keyA)).toContain("桌面 2");

    // Live switch to Account B without unmounting:
    rerender(<LayoutHarness accountKey="live:acc_beta:dev_beta" />);

    // EVERY render observed for Account B must see Beta's own layout & empty draft (zero stale-frame leak!)
    const betaRenders = observedRenders.filter(r => r.key === "live:acc_beta:dev_beta");
    expect(betaRenders.length).toBeGreaterThanOrEqual(1);
    for (const r of betaRenders) {
      expect(r.desktopCount).toBe(1);
      expect(r.draftText).toBe("");
    }
    expect(screen.getByTestId("layout-active-desk")).toHaveTextContent("Beta 专属桌面");
    expect(latestApi!.paneDrafts).toEqual({});
    // Account B's localStorage key MUST NOT be overwritten with Account A's 2-desktop layout!
    expect(JSON.parse(window.localStorage.getItem(keyB)!)).toEqual(betaSaved);

    // Live switch to `"anon"` (simulating sign-out) MUST NOT write Account B's layout into `"anon"` either!
    rerender(<LayoutHarness accountKey="anon" />);
    expect(window.localStorage.getItem(keyAnon)).toBeNull();
    expect(latestApi!.paneDrafts).toEqual({});

    // Switching back to Account A restores Account A's persisted 2-desktop layout with fresh empty drafts
    rerender(<LayoutHarness accountKey="live:acc_alpha:dev_alpha" />);
    expect(latestApi!.layout.desktops).toHaveLength(2);
    expect(latestApi!.paneDrafts).toEqual({});
    unmountHook();

    // 2. Full `<App>` verification across Account A -> Account B separate authenticated mounts
    const baseA = new DemoDataSource();
    const baseB = new DemoDataSource();
    const sourceA = new Proxy(baseA, {
      get(target, prop, receiver) {
        if (prop === "accountId") return "acc_alpha_app";
        if (prop === "deviceId") return "dev_alpha_app";
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const sourceB = new Proxy(baseB, {
      get(target, prop, receiver) {
        if (prop === "accountId") return "acc_beta_app";
        if (prop === "deviceId") return "dev_beta_app";
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const appKeyB = "bosun.workspace.layout.v1:demo:acc_beta_app:dev_beta_app";
    window.localStorage.setItem(appKeyB, JSON.stringify(betaSaved));

    const { unmount: unmountA } = render(<App initialSource={sourceA} />);
    fireEvent.click(screen.getByTestId("topbar-split-session-btn"));
    const gridA = screen.getByTestId("multi-pane-grid");
    const paneA1 = Array.from(gridA.querySelectorAll<HTMLElement>('[data-testid^="pane:"]'))[0]!;
    fireEvent.change(within(paneA1).getByTestId("composer-input"), {
      target: { value: "账号 A 未发送草稿" },
    });
    fireEvent.click(screen.getByTestId("topbar-new-desktop-btn"));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    unmountA();

    const { unmount: unmountB } = render(<App initialSource={sourceB} />);
    expect(screen.queryByTestId("workspace-desktop-strip")).not.toBeInTheDocument();
    expect(screen.queryByTestId("multi-pane-grid")).not.toBeInTheDocument();
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(JSON.parse(window.localStorage.getItem(appKeyB)!)).toEqual(betaSaved);
    unmountB();
    baseA.close();
    baseB.close();
  });

  it("displays Wake schedules strictly in job timezone (demo weekday 09:00 Shanghai never midnight) and reconciles Wake list when visible, on foreground, after due times, and on remote cancellation", async () => {
    // 1. Demo weekday 09:00 Shanghai at 16:38 Shanghai (08:38Z) MUST render 09:00, never 00:00
    const afternoonUtc = Date.UTC(2026, 11, 24, 8, 38);
    const demo = new DemoDataSource(() => afternoonUtc);
    const { unmount: unmountDemo } = render(<WakeAndWebhookPanel source={demo} onOpenThread={() => {}} />);
    const nightlyCard = screen.getByTestId("wake-card:wake_nightly_audit");
    expect(nightlyCard).toHaveTextContent("cron 0 9 * * 1-5 · Asia/Shanghai");
    expect(nightlyCard).toHaveTextContent("下次触发 09:00");
    expect(nightlyCard).not.toHaveTextContent("下次触发 00:00");
    unmountDemo();
    demo.close();

    // 1b. Narrow-screen responsive Wake card CSS & markup (390x812 & 320x568):
    // content uses full width above a separate wrapping actions row ONLY at <=639px, leaving desktop unchanged.
    const css = readFileSync(resolve(HERE, "styles/app.css"), "utf8");
    const wakeNarrowMatch = css.match(
      /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*?\.bosun-wake-card\s+\.bosun-auto-card__head\s*\{[\s\S]*?\}\s*\}/,
    );
    expect(wakeNarrowMatch).not.toBeNull();
    const wakeNarrowCss = wakeNarrowMatch![0];
    expect(wakeNarrowCss).toContain("flex-direction: column;");
    expect(wakeNarrowCss).toContain(".bosun-wake-card__content");
    expect(wakeNarrowCss).toContain("width: 100%;");
    expect(wakeNarrowCss).toContain(".bosun-wake-card__actions");
    expect(wakeNarrowCss).toContain("border-top: 1px solid var(--hairline);");
    expect(wakeNarrowCss).toContain("flex-wrap: wrap;");

    for (const [w, h] of [
      [390, 812],
      [320, 568],
    ] as const) {
      setViewport(w, h);
      const narrowDemo = new DemoDataSource(() => afternoonUtc);
      const { unmount: unmountNarrow } = render(<WakeAndWebhookPanel source={narrowDemo} onOpenThread={() => {}} />);
      const card = screen.getByTestId("wake-card:wake_nightly_audit");
      expect(card).toHaveClass("bosun-wake-card");
      const content = screen.getByTestId("wake-content:wake_nightly_audit");
      const actions = screen.getByTestId("wake-actions:wake_nightly_audit");
      expect(content).toHaveClass("bosun-wake-card__content");
      expect(content).toHaveTextContent("每日 KV Cache 吞吐与显存回归巡检");
      expect(content).toHaveTextContent("cron 0 9 * * 1-5 · Asia/Shanghai");
      expect(content).toHaveTextContent("下次触发 09:00");
      expect(actions).toHaveClass("bosun-wake-card__actions");
      expect(within(actions).getAllByRole("button")).toHaveLength(4);
      expect(within(actions).getByRole("button", { name: "会话" })).toBeInTheDocument();
      expect(within(actions).getByTestId("wake-pause:wake_nightly_audit")).toBeInTheDocument();
      expect(within(actions).getByTestId("wake-cancel:wake_nightly_audit")).toBeInTheDocument();
      expect(within(actions).getByTestId("wake-delete:wake_nightly_audit")).toBeInTheDocument();
      unmountNarrow();
      narrowDemo.close();
    }
    setViewport(1440, 900);

    // 2. Live reconciliation lifecycle with fake timers (visible mount, foreground burst coalescing,
    // hidden suppression, post-due machine firing, remote cancellation, and zero unrelated RPCs)
    vi.useFakeTimers();
    const origVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visState,
    });

    try {
      const baseTime = Date.UTC(2026, 11, 25, 0, 59, 57); // 08:59:57 Asia/Shanghai (3s before 09:00)
      vi.setSystemTime(baseTime);

      const dueAtMs = Date.UTC(2026, 11, 25, 1, 0, 0); // 09:00:00 Shanghai / 01:00 UTC / 17:00 LA
      let currentJobs: WakeJobRecord[] = [
        {
          id: "wake_sh",
          accountId: "acc_live",
          threadId: "thr_web_push",
          machineId: "dev_macbook_pro",
          title: "上海时区到期测试",
          kind: "at",
          state: "scheduled",
          timezone: "Asia/Shanghai",
          nextRunAtMs: dueAtMs,
          misfirePolicy: "coalesce_once",
          retryCount: 0,
          maxRetries: 3,
          minIntervalMs: 60_000,
          revision: 1,
          idempotencyKey: "k_sh",
          permissionMode: "auto_edit",
          createdAtMs: baseTime - 60_000,
          updatedAtMs: baseTime - 10_000,
        },
        {
          id: "wake_la",
          accountId: "acc_live",
          threadId: "thr_kv_cache",
          machineId: "dev_gpu_box_01",
          title: "美西时区远端取消测试",
          kind: "at",
          state: "scheduled",
          timezone: "America/Los_Angeles",
          nextRunAtMs: dueAtMs + 60 * 60_000, // 02:00 UTC = 18:00 PST
          misfirePolicy: "coalesce_once",
          retryCount: 0,
          maxRetries: 3,
          minIntervalMs: 60_000,
          revision: 1,
          idempotencyKey: "k_la",
          permissionMode: "auto_edit",
          createdAtMs: baseTime - 60_000,
          updatedAtMs: baseTime - 10_000,
        },
      ];

      const listeners = new Set<(ev: DataEvent) => void>();
      const emit = (ev: DataEvent) => {
        for (const fn of listeners) fn(ev);
      };

      const refreshCalls: Array<MachineId | undefined> = [];
      let nextRemoteJobs: WakeJobRecord[] | null = null;
      const stubDemo = new DemoDataSource(() => baseTime);
      const liveSource: BosunDataSource = Object.assign(
        Object.create(Object.getPrototypeOf(stubDemo)),
        stubDemo,
        {
          subscribe: (fn: (ev: DataEvent) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          wakeJobs: () => currentJobs.map(j => ({ ...j })),
          refreshWakeJobs: vi.fn(async (machineId?: MachineId) => {
            refreshCalls.push(machineId);
            if (nextRemoteJobs) {
              currentJobs = nextRemoteJobs;
              nextRemoteJobs = null;
              emit({ type: "automation" });
            }
          }),
        },
      );

      const { unmount } = render(<WakeAndWebhookPanel source={liveSource} onOpenThread={() => {}} />);

      // Verify each job displays strictly in its own IANA timezone
      expect(screen.getByTestId("wake-card:wake_sh")).toHaveTextContent("下次触发 09:00");
      expect(screen.getByTestId("wake-card:wake_la")).toHaveTextContent("下次触发 18:00");

      // Mount triggers exactly ONE wake_list reconciliation
      await act(async () => {
        await Promise.resolve();
      });
      expect(refreshCalls).toEqual([undefined]);

      // Burst visibilitychange + focus right after mount is coalesced (0 extra calls)
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });
      expect(refreshCalls).toHaveLength(1);

      // Advance past dueAtMs (3000ms) + due grace (500ms): machine fires `wake_sh` -> completed + lastFiredAtMs
      const { nextRunAtMs: _dropSh, ...shBase } = currentJobs[0]!;
      nextRemoteJobs = [
        {
          ...shBase,
          state: "completed",
          lastFiredAtMs: dueAtMs,
          revision: 2,
        },
        currentJobs[1]!,
      ];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });
      expect(refreshCalls).toEqual([undefined, "dev_macbook_pro"]);
      expect(screen.getByTestId("wake-state:wake_sh")).toHaveTextContent("已完成");
      expect(screen.getByTestId("wake-card:wake_sh")).toHaveTextContent("上次触发 09:00");

      // Hide tab -> NO background polling while hidden (even over 60 seconds!)
      visState = "hidden";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(refreshCalls).toHaveLength(2);

      // Return to foreground with remote cancellation of `wake_la`; burst visibilitychange + focus coalesces into ONE call!
      const { nextRunAtMs: _dropLa, ...laBase } = currentJobs[1]!;
      nextRemoteJobs = [
        currentJobs[0]!,
        {
          ...laBase,
          state: "cancelled",
          revision: 3,
        },
      ];
      visState = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });
      expect(refreshCalls).toHaveLength(3);
      expect(screen.getByTestId("wake-state:wake_la")).toHaveTextContent("已取消");

      // Bounded visible periodic refresh catches another remote change after 15s, then stops completely on unmount
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(refreshCalls).toHaveLength(4);

      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(refreshCalls).toHaveLength(4);
      stubDemo.close();
    } finally {
      if (origVisibility) Object.defineProperty(document, "visibilityState", origVisibility);
      else Reflect.deleteProperty(document, "visibilityState");
      vi.useRealTimers();
    }
  });

  it("renders authoritative next-wake strip directly above thread composer with date, timezone, relative time, multiple/paused/fired/offline/child-pane/mobile states, and preserves drafts on manage/cancel", async () => {
    setViewport(1440, 900);
    const nowUtc = Date.UTC(2026, 11, 24, 10, 0, 0); // 2026-12-24 18:00 Asia/Shanghai
    const firstDue = Date.UTC(2026, 11, 25, 1, 0, 0); // 2026-12-25 09:00 Asia/Shanghai
    const secondDue = Date.UTC(2026, 11, 25, 2, 0, 0); // 2026-12-24 18:00 America/Los_Angeles
    const childDue = Date.UTC(2026, 11, 24, 11, 30, 0); // 2026-12-24 19:30 Asia/Shanghai

    const listeners = new Set<(ev: DataEvent) => void>();
    const emit = (ev: DataEvent) => {
      for (const fn of listeners) fn(ev);
    };
    let connState: "connected" | "offline" = "connected";
    let jobs: WakeJobRecord[] = [
      {
        id: "wake_t1_primary",
        accountId: "acc_test",
        threadId: "thr_web_push",
        machineId: "dev_macbook_pro",
        title: "早间回归检查",
        kind: "cron",
        cronExpr: "0 9 * * 1-5",
        state: "scheduled",
        timezone: "Asia/Shanghai",
        nextRunAtMs: firstDue,
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 3,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "k_p1",
        permissionMode: "auto_edit",
        createdAtMs: nowUtc - 60_000,
        updatedAtMs: nowUtc - 10_000,
      },
      {
        id: "wake_t1_paused",
        accountId: "acc_test",
        threadId: "thr_web_push",
        machineId: "dev_macbook_pro",
        title: "已暂停的晚间巡检",
        kind: "delay",
        state: "paused",
        timezone: "America/Los_Angeles",
        nextRunAtMs: secondDue,
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 3,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "k_p2",
        permissionMode: "auto_edit",
        createdAtMs: nowUtc - 60_000,
        updatedAtMs: nowUtc - 20_000,
      },
      {
        id: "wake_child_1",
        accountId: "acc_test",
        threadId: "thr_sub_sw_verify",
        machineId: "dev_macbook_pro",
        title: "子会话测试复检",
        kind: "delay",
        state: "waiting_online",
        timezone: "Asia/Shanghai",
        nextRunAtMs: childDue,
        misfirePolicy: "coalesce_once",
        retryCount: 0,
        maxRetries: 3,
        minIntervalMs: 60_000,
        revision: 1,
        idempotencyKey: "k_c1",
        permissionMode: "auto_edit",
        createdAtMs: nowUtc - 60_000,
        updatedAtMs: nowUtc - 5_000,
      },
    ];

    const cancelCalls: string[] = [];
    const resumeCalls: string[] = [];
    const baseDemo = new DemoDataSource(() => nowUtc);
    const source: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(baseDemo)), baseDemo, {
      connection: () => connState,
      subscribe: (fn: (ev: DataEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      wakeJobs: () => jobs.map(j => ({ ...j })),
      cancelWake: async (jobId: string) => {
        cancelCalls.push(jobId);
        jobs = jobs.map(j => (j.id === jobId ? { ...j, state: "cancelled", revision: j.revision + 1 } : j));
        emit({ type: "automation" });
        return jobs.find(j => j.id === jobId)!;
      },
      resumeWake: async (jobId: string) => {
        resumeCalls.push(jobId);
        jobs = jobs.map(j => (j.id === jobId ? { ...j, state: "scheduled", revision: j.revision + 1 } : j));
        emit({ type: "automation" });
        return jobs.find(j => j.id === jobId)!;
      },
    });

    vi.useFakeTimers();
    vi.setSystemTime(nowUtc);
    try {
      const { unmount } = render(<App initialSource={source} />);

      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));

      // 1. Composer strip appears directly above composer with date, timezone, relative time, title, and +1 expand
      const wakeBar = screen.getByTestId("thread-wake-bar");
      expect(within(wakeBar).getByTestId("thread-wake-datetime")).toHaveTextContent("2026-12-25 09:00");
      expect(within(wakeBar).getByTestId("thread-wake-timezone")).toHaveTextContent("Asia/Shanghai");
      expect(within(wakeBar).getByTestId("thread-wake-relative")).toHaveTextContent("15 小时后");
      expect(within(wakeBar).getByTestId("thread-wake-title")).toHaveTextContent("早间回归检查");

      // Enter unsent composer draft before interacting with Wake bar
      const composer = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(composer, { target: { value: "保留未发送草稿文本" } });
      expect(composer.value).toBe("保留未发送草稿文本");

      // Expand multiple wakes -> shows paused job in America/Los_Angeles timezone
      fireEvent.click(within(wakeBar).getByTestId("thread-wake-expand"));
      const secondaryItem = within(wakeBar).getByTestId("thread-wake-item:wake_t1_paused");
      expect(secondaryItem).toHaveTextContent("已暂停");
      expect(secondaryItem).toHaveTextContent("2026-12-24 18:00");
      expect(secondaryItem).toHaveTextContent("America/Los_Angeles");

      // 2. Open right-split child pane -> child pane independently shows its own `waiting_online` wake strip!
      fireEvent.click(screen.getByTestId("thread-subtasks-panel:toggle-routine"));
      fireEvent.click(screen.getByTestId("subtask-locate:itm_sub_1"));
      const childWakeBar = screen.getByTestId("thread-wake-bar:secondary:thr_sub_sw_verify");
      expect(within(childWakeBar).getByTestId("thread-wake-state")).toHaveTextContent("等待在线");
      expect(within(childWakeBar).getByTestId("thread-wake-datetime")).toHaveTextContent("2026-12-24 19:30");

      // 3. Manage opens Tasks -> schedules tab AND returning preserves BOTH parent composer draft & child right-split!
      fireEvent.click(within(wakeBar).getByTestId("thread-wake-manage"));
      expect(screen.getByTestId("wake-webhook-panel")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
      const parentComposerValue = () =>
        (screen.getAllByTestId("composer-input")[0] as HTMLTextAreaElement).value;
      expect(parentComposerValue()).toBe("保留未发送草稿文本");
      expect(screen.getByTestId("thread-wake-bar:secondary:thr_sub_sw_verify")).toBeInTheDocument();

      // 4. Cancel primary wake -> advances strip to paused job, shows Resume, AND preserves draft!
      await act(async () => {
        fireEvent.click(within(screen.getByTestId("thread-wake-bar")).getByTestId("thread-wake-cancel"));
        await Promise.resolve();
      });
      expect(cancelCalls).toEqual(["wake_t1_primary"]);
      const afterCancelBar = screen.getByTestId("thread-wake-bar");
      expect(afterCancelBar.getAttribute("data-primary-wake-id")).toBe("wake_t1_paused");
      expect(within(afterCancelBar).getByTestId("thread-wake-state")).toHaveTextContent("已暂停");
      expect(within(afterCancelBar).getByTestId("thread-wake-resume")).toBeInTheDocument();
      expect(parentComposerValue()).toBe("保留未发送草稿文本");

      // 5. Offline state disables cancel & resume honestly without clearing draft
      await act(async () => {
        connState = "offline";
        emit({ type: "connection", state: "offline" });
      });
      expect(within(screen.getByTestId("thread-wake-bar")).getByTestId("thread-wake-offline")).toBeInTheDocument();
      expect(within(screen.getByTestId("thread-wake-bar")).getByTestId("thread-wake-cancel")).toBeDisabled();
      expect(within(screen.getByTestId("thread-wake-bar")).getByTestId("thread-wake-resume")).toBeDisabled();

      // Reconnect -> Resume works -> Fired (`completed`) removes strip cleanly!
      await act(async () => {
        connState = "connected";
        emit({ type: "connection", state: "connected" });
      });
      await act(async () => {
        fireEvent.click(within(screen.getByTestId("thread-wake-bar")).getByTestId("thread-wake-resume"));
        await Promise.resolve();
      });
      expect(resumeCalls).toEqual(["wake_t1_paused"]);

      await act(async () => {
        jobs = jobs.map(j => (j.id === "wake_t1_paused" ? { ...j, state: "completed", lastFiredAtMs: secondDue } : j));
        emit({ type: "automation" });
      });
      expect(screen.queryByTestId("thread-wake-bar")).not.toBeInTheDocument();
      expect(parentComposerValue()).toBe("保留未发送草稿文本");

      // 6. Switch to thread with no wake -> clean empty, switch to mobile 390px on child thread -> strip renders & preserves draft
      fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
      expect(screen.queryByTestId("thread-wake-bar")).not.toBeInTheDocument();
      unmount();

      setViewport(390, 844);
      jobs = [
        {
          id: "wake_mobile_1",
          accountId: "acc_test",
          threadId: "thr_web_push",
          machineId: "dev_macbook_pro",
          title: "移动端唤醒检查",
          kind: "at",
          state: "scheduled",
          timezone: "Asia/Shanghai",
          nextRunAtMs: firstDue,
          misfirePolicy: "coalesce_once",
          retryCount: 0,
          maxRetries: 3,
          minIntervalMs: 60_000,
          revision: 1,
          idempotencyKey: "k_mob",
          permissionMode: "auto_edit",
          createdAtMs: nowUtc - 60_000,
          updatedAtMs: nowUtc - 10_000,
        },
      ];
      const { unmount: unmountMob } = render(<App initialSource={source} />);
      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
      const mobBar = screen.getByTestId("thread-wake-bar");
      expect(within(mobBar).getByTestId("thread-wake-datetime")).toHaveTextContent("2026-12-25 09:00");
      expect(within(mobBar).getByTestId("thread-wake-timezone")).toHaveTextContent("Asia/Shanghai");
      fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "手机草稿" } });
      fireEvent.click(within(mobBar).getByTestId("thread-wake-manage"));
      expect(screen.getByTestId("wake-webhook-panel")).toBeInTheDocument();
      unmountMob();
      baseDemo.close();
    } finally {
      setViewport(1440, 900);
      vi.useRealTimers();
    }
  });
});
