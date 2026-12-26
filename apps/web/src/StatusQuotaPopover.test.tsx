import React from "react";
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  DemoDataSource,
  DesktopBridgeDataSource,
  quotaErrorText,
  type BosunDataSource,
  type ConnectionState,
  type DataEvent,
  type Machine,
  type MachineId,
  type StatusAccount,
  type ThreadId,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { App } from "./App.tsx";
import { DesktopStatusBar } from "./components/DesktopChrome.tsx";
import { UsageTab } from "./screens/UsageTab.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 13, 10, 0);

function setViewport(width: number, height = 900) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function makeStubSource(opts: {
  machines: Machine[];
  connection?: ConnectionState;
  refreshUsage?: (machineId?: MachineId) => Promise<void>;
  refreshRuntimes?: (machineId: MachineId) => Promise<void>;
}): BosunDataSource & {
  setMachines: (next: Machine[]) => void;
  setConnection: (next: ConnectionState) => void;
} {
  let machines = opts.machines;
  let connection: ConnectionState = opts.connection ?? "connected";
  const listeners = new Set<(event: DataEvent) => void>();
  const emit = (e: DataEvent) => {
    for (const l of listeners) l(e);
  };
  return {
    mode: "live",
    accountId: "acc_test_quota",
    deviceId: "dev_web_test",
    connection: () => connection,
    machines: () => machines,
    threads: () => [],
    thread: () => undefined,
    attentionItems: () => [],
    subtasks: () => [],
    usage: () => ({
      range: "30d",
      sessions: 0,
      activeRuntimes: [],
      totalCostUsd: 0,
      totalTokens: 0,
      tokenSplit: { cacheRead: 0, cacheWrite: 0, output: 0, uncachedInput: 0, cacheSavingsUsd: 0 },
      buckets: [],
      models: [],
      limits: [],
    }),
    devices: () => [],
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sendMessage: async () => {},
    steer: async () => {},
    queueMessage: async () => {},
    editQueued: async () => {},
    removeQueued: async () => {},
    interrupt: async () => {},
    approve: async () => ({ decision: "approve_once", by: "test", at: NOW, signaturePreview: "sig" }),
    answerQuestion: async () => {},
    reviewPlan: async () => {},
    provideSecret: async () => {},
    declineSecret: async () => {},
    replyToSubtask: async () => {},
    approveSubtask: async () => {},
    cancelSubtask: async () => {},
    retrySubtask: async () => {},
    createThread: async () => "thr_new",
    setThreadModel: async () => {},
    setThreadPermissionMode: async () => {},
    setWorkspaceCleanup: async () => {},
    refreshUsage: opts.refreshUsage ?? (async () => {}),
    ...(opts.refreshRuntimes ? { refreshRuntimes: opts.refreshRuntimes } : {}),
    setMachines: next => {
      machines = next;
      emit({ type: "machines" });
    },
    setConnection: next => {
      connection = next;
      emit({ type: "connection", state: next });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.documentElement.removeAttribute("data-theme");
});

describe("Desktop StatusBar runtime usage popover (verbatim origin/main parity)", () => {
  it("says that a machine keeps its numbers back, and lets the person allow them", async () => {
    const consent = { decided: false, allowedRuntimes: [] as string[], revision: 0 };
    const machine = {
      id: "m_mac", name: "MacBook Pro", os: "macOS", online: true, lastSeen: "刚刚", lastSeenAt: NOW, projects: [],
      runtimes: [{ id: "codex", version: "0.177.4", login: "logged_in", healthy: true, accountCount: 1, limits: [] }],
      usageConsent: consent,
    } as unknown as Machine;
    const source = makeStubSource({ machines: [machine] });
    source.allowUsage = vi.fn(async () => {
      source.setMachines([{ ...machine, usageConsent: { decided: true, allowedRuntimes: ["codex"], revision: 1 } }]);
    });
    const bar = () => (
      <DesktopStatusBar source={source} mainWidth={1100} now={() => NOW} onJumpToAttention={() => {}} onOpenUsage={() => {}} onOpenTasks={() => {}} onOpenMachineSettings={() => {}} />
    );
    const { rerender } = render(bar());
    expect(screen.getByTestId("quota:Codex")).toHaveTextContent("待允许");
    fireEvent.click(screen.getByTestId("status-quota"));
    const note = screen.getByTestId("usage-consent:m_mac");
    expect(note).toHaveTextContent("还没有允许读取 Codex");
    expect(screen.queryByTestId("quota-retry:Codex")).toBeNull();
    await act(async () => { fireEvent.click(within(note).getByRole("button", { name: "允许" })); });
    expect(source.allowUsage).toHaveBeenCalledWith("m_mac", ["codex"]);
    rerender(bar());
    expect(screen.queryByTestId("usage-consent:m_mac")).toBeNull();
  });

  it("marks numbers from before a failed reading, says that the refresh failed, and names a missing sign-in", async () => {
    const observedAt = NOW - 5 * MIN;
    const agy = {
      id: "agy", version: "1.6.4", login: "logged_in", healthy: true, accountCount: 1, limits: [],
      quotaGroups: [{ key: "gemini", label: "Gemini 模型", windows: [{ window: "weekly", remaining: 0.97, resetAt: NOW + DAY, observedAt, limited: false }] }],
      quotaError: { reason: "network", at: NOW - MIN },
    };
    const machine = {
      id: "m_mac", name: "MacBook Pro", os: "macOS", online: true, lastSeen: "刚刚", lastSeenAt: NOW, projects: [], runtimes: [agy],
    } as unknown as Machine;
    const source = makeStubSource({ machines: [machine], refreshUsage: async () => { throw new ProtocolError("unavailable", "no quota"); } });
    const bar = () => (
      <DesktopStatusBar source={source} mainWidth={1100} now={() => NOW} onJumpToAttention={() => {}} onOpenUsage={() => {}} onOpenTasks={() => {}} onOpenMachineSettings={() => {}} />
    );
    const { rerender } = render(bar());
    fireEvent.click(screen.getByTestId("status-quota"));
    const details = screen.getByTestId("quota-details");
    expect(details).toHaveTextContent("97%");
    expect(details).toHaveTextContent(/缓存数据，更新于 .+ · 刷新失败：网络连接失败/);
    fireEvent.click(screen.getByTestId("quota-popover-refresh"));
    expect(await screen.findByTestId("quota-refresh-error")).toHaveTextContent(quotaErrorText("unavailable"));

    source.setMachines([{ ...machine, runtimes: [{ ...agy, login: "logged_out", quotaGroups: undefined, quotaError: undefined }] } as unknown as Machine]);
    rerender(bar());
    expect(details).toHaveTextContent("Antigravity 未登录，请在这台机器上重新登录");
    expect(details).not.toHaveTextContent("97%");
  });

  it("renders multi-window limits, structured quotaGroups, notStarted, urgent ordering, exact labels and strip readings", () => {
    const source = makeStubSource({
      machines: [
        {
          id: "m_mac",
          name: "MacBook Pro",
          os: "macOS",
          online: true,
          lastSeen: "刚刚",
          lastSeenAt: NOW - MIN,
          projects: [],
          runtimes: [
            {
              id: "claude",
              version: "2.1.48",
              login: "logged_in",
              healthy: true,
              accountCount: 1,
              limits: [
                // Out of order on purpose to verify popover sorts five_hour before weekly;
                // five_hour has fresher observedAt so the compact strip picks five_hour ("2h35m").
                { window: "weekly", remaining: 0.74, resetAt: NOW + 4 * DAY, observedAt: NOW - 2 * MIN, limited: false },
                { window: "five_hour", remaining: 0.68, resetAt: NOW + 2 * HOUR + 35 * MIN, observedAt: NOW - MIN, limited: false },
              ],
            },
            {
              id: "codex",
              version: "0.178.0",
              login: "logged_in",
              healthy: true,
              accountCount: 1,
              limits: [
                { window: "primary", remaining: 0.12, resetAt: NOW + HOUR + 42 * MIN, observedAt: NOW - MIN, limited: false },
                { window: "secondary", remaining: 0.54, resetAt: NOW + 6 * DAY + 3 * HOUR, observedAt: NOW - MIN, limited: false },
              ],
            },
            {
              id: "agy",
              version: "1.6.4",
              login: "logged_in",
              healthy: true,
              accountCount: 1,
              limits: [],
              quotaGroups: [
                {
                  key: "gemini",
                  label: "Gemini 模型",
                  windows: [
                    { window: "weekly", remaining: 0.22, resetAt: NOW + 19 * HOUR + 14 * MIN, observedAt: NOW - MIN, limited: false },
                    { window: "five_hour", remaining: 1, resetAt: NOW + 5 * HOUR, observedAt: NOW - MIN, limited: false, notStarted: true },
                  ],
                },
                {
                  key: "3p",
                  label: "Claude & GPT 模型",
                  windows: [
                    { window: "five_hour", remaining: 0.97, resetAt: NOW + 3 * HOUR + 24 * MIN, observedAt: NOW - MIN, limited: false },
                    { window: "weekly", remaining: 0.68, resetAt: NOW + 6 * DAY + 15 * HOUR, observedAt: NOW - MIN, limited: false },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    render(
      <DesktopStatusBar
        source={source}
        mainWidth={1160}
        now={() => NOW}
        onJumpToAttention={() => {}}
        onOpenUsage={() => {}}
        onOpenTasks={() => {}}
        onOpenMachineSettings={() => {}}
      />,
    );

    // Strip shows real readings with actual reset countdowns (not hardcoded "5h").
    expect(screen.getByTestId("quota:Codex")).toBeInTheDocument();
    expect(screen.getByTestId("quota:Claude Code")).toBeInTheDocument();
    expect(screen.getByTestId("quota:Antigravity")).toBeInTheDocument();
    expect(screen.getByTestId("quota-reset:Codex")).toHaveTextContent("1h42m");
    expect(screen.getByTestId("quota-reset:Claude Code")).toHaveTextContent("2h35m");
    expect(screen.getByTestId("quota-reset:Antigravity")).toHaveTextContent("19h14m");

    // Open popover
    fireEvent.click(screen.getByTestId("status-quota"));
    const details = screen.getByTestId("quota-details");
    expect(within(details).getByText("运行时用量")).toBeInTheDocument();
    expect(within(details).getByText("剩余额度")).toBeInTheDocument();
    expect(screen.getByTestId("quota-machine")).toHaveTextContent("MacBook Pro");
    expect(within(details).getByText("仅显示主力运行时")).toBeInTheDocument();
    expect(screen.getByTestId("quota-usage")).toHaveTextContent("打开用量页 →");

    // Urgent Codex (12% <= 15%) renders first ahead of Claude and Antigravity.
    const blocks = within(screen.getByTestId("quota-scroll"))
      .getAllByTestId(/^quota-block:/)
      .map(el => el.getAttribute("data-testid"));
    expect(blocks).toEqual(["quota-block:Codex", "quota-block:Claude Code", "quota-block:Antigravity"]);

    // Verify primary before secondary on Codex
    const codexBlock = screen.getByTestId("quota-block:Codex");
    const codexRows = within(codexBlock)
      .getAllByTestId(/^quota-window-row:/)
      .map(el => el.getAttribute("data-testid"));
    expect(codexRows).toEqual([
      "quota-window-row:Codex:m_mac:default:primary",
      "quota-window-row:Codex:m_mac:default:secondary",
    ]);
    expect(within(codexBlock).getByText("主窗口")).toBeInTheDocument();
    expect(within(codexBlock).getByText("副窗口")).toBeInTheDocument();
    expect(screen.getByTestId("quota-window-reset:Codex:m_mac:default:primary")).toHaveTextContent("1h42m 重置");
    expect(screen.getByTestId("quota-window-reset:Codex:m_mac:default:secondary")).toHaveTextContent("6d3h 重置");

    // Verify five_hour before weekly on Claude
    const claudeBlock = screen.getByTestId("quota-block:Claude Code");
    const claudeRows = within(claudeBlock)
      .getAllByTestId(/^quota-window-row:/)
      .map(el => el.getAttribute("data-testid"));
    expect(claudeRows).toEqual([
      "quota-window-row:Claude Code:m_mac:default:five_hour",
      "quota-window-row:Claude Code:m_mac:default:weekly",
    ]);
    expect(within(claudeBlock).getByText("5小时")).toBeInTheDocument();
    expect(within(claudeBlock).getByText("每周")).toBeInTheDocument();

    // Verify structured Antigravity quotaGroups + notStarted ("未开始")
    const agyBlock = screen.getByTestId("quota-block:Antigravity");
    expect(within(agyBlock).getByText("Gemini 模型")).toBeInTheDocument();
    expect(within(agyBlock).getByText("Claude & GPT 模型")).toBeInTheDocument();
    expect(screen.getByTestId("quota-window-reset:Antigravity:m_mac:gemini:five_hour")).toHaveTextContent("未开始");
    expect(screen.getByTestId("quota-window-reset:Antigravity:m_mac:gemini:weekly")).toHaveTextContent("19h14m 重置");
    expect(screen.getByTestId("quota-window-reset:Antigravity:m_mac:3p:five_hour")).toHaveTextContent("3h24m 重置");
    expect(screen.getByTestId("quota-window-reset:Antigravity:m_mac:3p:weekly")).toHaveTextContent("6d15h 重置");

    // Verify semantic CSS variables (no raw hex color strings) on progress bar fills
    const codexBar = screen.getByTestId("quota-bar-fill:Codex:m_mac:default:primary");
    expect(codexBar.style.background).toBe("var(--warning)");
    const claudeBar = screen.getByTestId("quota-bar-fill:Claude Code:m_mac:default:five_hour");
    expect(claudeBar.style.background).toBe("var(--series-claude)");
  });

  it("renders DesktopBridgeDataSource honestly with '当前' unknown fallback, empty reset time, and stale fallback (never invented +1h)", () => {
    const emptyUsage = { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] };
    const freshBridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_ui_1", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [
            {
              id: "dev_mac",
              name: "MacBook Pro",
              platform: "macOS",
              online: true,
              isLocal: true,
              lastSeenMs: NOW - 2 * MIN,
              runtimes: [
                {
                  id: "claude",
                  displayName: "Claude Code",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  remainingFraction: 0.64,
                  limited: false,
                },
              ],
            },
          ],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: emptyUsage,
        },
        threadDetails: {},
      },
    );

    const { unmount } = render(
      <DesktopStatusBar
        source={freshBridge}
        mainWidth={1160}
        now={() => NOW}
        onJumpToAttention={() => {}}
        onOpenUsage={() => {}}
        onOpenTasks={() => {}}
        onOpenMachineSettings={() => {}}
      />,
    );

    // Strip must NOT manufacture a fake "5h" or "1h" reset label!
    expect(screen.queryByTestId("quota-reset:Claude Code")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("status-quota"));
    const unknownRow = screen.getByTestId("quota-window-row:Claude Code:dev_mac:default:unknown");
    expect(within(unknownRow).getByText("当前")).toBeInTheDocument();
    expect(within(unknownRow).getByText("64%")).toBeInTheDocument();
    expect(screen.getByTestId("quota-window-reset:Claude Code:dev_mac:default:unknown")).toHaveTextContent("");
    expect(screen.queryByText("5小时")).not.toBeInTheDocument();
    expect(screen.queryByText(/1h 重置/)).not.toBeInTheDocument();
    unmount();

    // Stale (>15m) scalar DesktopBridge falls back honestly to "机器还没有返回额度" + "重试"
    const staleBridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_ui_2", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [
            {
              id: "dev_mac",
              name: "MacBook Pro",
              platform: "macOS",
              online: true,
              isLocal: true,
              lastSeenMs: NOW - 45 * MIN,
              runtimes: [
                {
                  id: "claude",
                  displayName: "Claude Code",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  remainingFraction: 0.64,
                  limited: false,
                },
              ],
            },
          ],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: emptyUsage,
        },
        threadDetails: {},
      },
    );

    render(
      <DesktopStatusBar
        source={staleBridge}
        mainWidth={1160}
        now={() => NOW}
        onJumpToAttention={() => {}}
        onOpenUsage={() => {}}
        onOpenTasks={() => {}}
        onOpenMachineSettings={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("status-quota"));
    expect(screen.getByText("机器还没有返回额度")).toBeInTheDocument();
    expect(screen.getByTestId("quota-retry:Claude Code")).toBeInTheDocument();
  });

  it("handles refresh, rate-limit error + countdown, retry, recheck_login, Escape, outside click, and disconnected state", async () => {
    let shouldFail = true;
    const refreshUsage = vi.fn(async () => {
      if (shouldFail) throw new ProtocolError("rate_limited", "rate limited");
    });
    const refreshRuntimes = vi.fn(async () => {});

    const source = makeStubSource({
      machines: [
        {
          id: "m_live",
          name: "Workstation",
          os: "Linux",
          online: true,
          lastSeen: "刚刚",
          lastSeenAt: NOW - MIN,
          projects: [],
          runtimes: [
            { id: "claude", version: "2.1.48", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
            { id: "codex", version: "0.178.0", login: "unknown", loginProbeFailed: true, healthy: true, accountCount: null, limits: [] },
          ],
        },
      ],
      refreshUsage,
      refreshRuntimes,
    });

    const Wrapper = () => {
      const [, setRev] = React.useState(0);
      React.useEffect(() => source.subscribe(() => setRev(v => v + 1)), []);
      return (
        <div>
          <button type="button" data-testid="outside-btn">outside</button>
          <DesktopStatusBar
            source={source}
            mainWidth={1160}
            now={() => NOW}
            onJumpToAttention={() => {}}
            onOpenUsage={() => {}}
            onOpenTasks={() => {}}
            onOpenMachineSettings={() => {}}
          />
        </div>
      );
    };

    render(<Wrapper />);

    // Open popover -> shows missing fallback for Claude and recheck_login for Codex
    fireEvent.click(screen.getByTestId("status-quota"));
    expect(screen.getByText("机器还没有返回额度")).toBeInTheDocument();
    expect(screen.getByText("暂时无法确认登录状态")).toBeInTheDocument();

    // Trigger refresh -> fails with rate_limited -> displays error + countdown
    fireEvent.click(screen.getByTestId("quota-popover-refresh"));
    await waitFor(() => {
      expect(screen.getByText(/上游请求受限，请稍后再试/)).toBeInTheDocument();
    });
    expect(refreshUsage).toHaveBeenCalledTimes(1);

    // Recheck login on Codex calls refreshRuntimes + refreshUsage
    shouldFail = false;
    fireEvent.click(screen.getByTestId("quota-retry:Codex"));
    await waitFor(() => {
      expect(refreshRuntimes).toHaveBeenCalledWith("m_live");
    });

    // Disconnect relay (while relay is down, machine presence is unknown) -> disables refresh & shows offline message
    act(() => {
      source.setConnection("offline");
      source.setMachines(source.machines().map(m => ({ ...m, presenceUnknown: true })));
    });
    expect(screen.getByTestId("quota-popover-refresh")).toBeDisabled();
    expect(screen.getByText("未连接中继，恢复连接后自动获取额度")).toBeInTheDocument();

    // Reconnect and close via Escape (starts closing animation, then unmounts after 130ms)
    act(() => {
      source.setMachines(source.machines().map(m => ({ ...m, presenceUnknown: false })));
      source.setConnection("connected");
    });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("quota-details")).not.toBeInTheDocument();
    });

    // Reopen and close via outside mousedown
    fireEvent.click(screen.getByTestId("status-quota"));
    expect(screen.getByTestId("quota-details")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByTestId("outside-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("quota-details")).not.toBeInTheDocument();
    });
  });

  it("supports multi-machine headings, limited/stale/unknown rows, scheduledContinues navigation, narrow slot clamping, and light/dark themes", () => {
    const openedThreads: ThreadId[] = [];
    const fallbackAccounts: StatusAccount[] = [
      {
        account: "acc_limit_1",
        runtime: "Claude Code",
        label: "当前账号",
        machines: ["m1"],
        billing: "window",
        windows: [{ window: "five_hour", used: null, resetAt: NOW + 90 * MIN, observedAt: NOW - 2 * HOUR, lengthMin: 300 }],
        limited: { window: "five_hour", resetAt: NOW + 90 * MIN },
        updatedAt: NOW - 2 * HOUR,
        scheduledContinues: [{ threadId: "thr_resume_99", title: "恢复端到端回归", resumeAt: NOW + 90 * MIN }],
      },
    ];

    const source = makeStubSource({
      machines: [
        {
          id: "m1",
          name: "MacBook Pro",
          os: "macOS",
          online: true,
          lastSeen: "刚刚",
          lastSeenAt: NOW - MIN,
          projects: [],
          runtimes: [
            { id: "claude", version: "2.1.48", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
            {
              id: "codex",
              version: "0.178.0",
              login: "logged_in",
              healthy: true,
              accountCount: 1,
              limits: [{ window: "five_hour", remaining: 0.45, resetAt: NOW + 2 * HOUR, observedAt: NOW - MIN, limited: false }],
            },
          ],
        },
        {
          id: "m2",
          name: "gpu-box-01",
          os: "Linux",
          online: true,
          lastSeen: "刚刚",
          lastSeenAt: NOW - MIN,
          projects: [],
          runtimes: [
            {
              id: "codex",
              version: "0.178.0",
              login: "logged_in",
              healthy: true,
              accountCount: 1,
              limits: [{ window: "five_hour", remaining: 0.85, resetAt: NOW + 4 * HOUR, observedAt: NOW - MIN, limited: false }],
            },
          ],
        },
      ],
    });

    for (const theme of ["light", "dark"] as const) {
      document.documentElement.setAttribute("data-theme", theme);
      const { unmount } = render(
        <DesktopStatusBar
          source={source}
          mainWidth={680}
          now={() => NOW}
          fallbackAccounts={fallbackAccounts}
          onJumpToAttention={() => {}}
          onOpenUsage={() => {}}
          onOpenTasks={() => {}}
          onOpenMachineSettings={() => {}}
          onOpenThread={id => openedThreads.push(id)}
        />,
      );

      // Narrow width 680px -> density="numbers" and +1 overflow pill prevents overlap
      expect(screen.getByTestId("desktop-statusbar")).toHaveAttribute("data-density", "numbers");
      expect(screen.getByTestId("status-quota-more")).toHaveTextContent("+1");

      fireEvent.click(screen.getByTestId("status-quota"));
      // Multi-machine hides shared quota-machine and shows machine headings on groups
      expect(screen.queryByTestId("quota-machine")).not.toBeInTheDocument();
      const codexBlock = screen.getByTestId("quota-block:Codex");
      expect(within(codexBlock).getByText("MacBook Pro")).toBeInTheDocument();
      expect(within(codexBlock).getByText("gpu-box-01")).toBeInTheDocument();

      // Unknown remaining renders "--", staleNote renders "更新于 ...", limited renders "已达上限"
      expect(screen.getByTestId("quota-unknown:account:acc_limit_1:five_hour")).toHaveTextContent("--");
      expect(screen.getByTestId("quota-stale:acc_limit_1")).toHaveTextContent(/^更新于 /);
      expect(within(screen.getByTestId("quota-block:Claude Code")).getByText(/已达上限/)).toBeInTheDocument();

      // Clicking scheduledContinue navigates immediately (navigating=true -> synchronous unmount, no lingering exit!)
      fireEvent.click(screen.getByRole("button", { name: /自动继续 · 恢复端到端回归/ }));
      expect(openedThreads).toContain("thr_resume_99");
      expect(screen.queryByTestId("quota-details")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("clicking '打开用量页 →' in App immediately closes popover and opens Usage on the limits tab", () => {
    setViewport(1440, 900);
    const demo = new DemoDataSource(() => NOW);
    render(<App initialSource={demo} />);

    fireEvent.click(screen.getByTestId("status-quota"));
    expect(screen.getByTestId("quota-details")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("quota-usage"));
    // Immediate dismissal (navigating=true: zero exit popover left over the Usage page)
    expect(screen.queryByTestId("quota-details")).not.toBeInTheDocument();

    // Usage page opens directly on the "额度" (`limits`) tab, matching origin/main `s.showUsageLimits()`!
    const limitsTab = screen.getByTestId("usage-tab:limits");
    expect(limitsTab).toHaveAttribute("aria-selected", "true");
  });

  it("catches rejected refreshUsage errors in App desktop UsageBar and standalone/mobile UsageTab without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // 1. Desktop App UsageBar manual refresh (`App.tsx` controller + `UsageBarActions`)
      setViewport(1440, 900);
      const demoDesktop = new DemoDataSource(() => NOW);
      const desktopRefresh = vi.fn(async () => {
        throw new ProtocolError("disconnected", "未连接中继");
      });
      const desktopSource: BosunDataSource = Object.assign(
        Object.create(Object.getPrototypeOf(demoDesktop)),
        demoDesktop,
        { refreshUsage: desktopRefresh },
      );

      const { unmount: unmountDesktop } = render(<App initialSource={desktopSource} />);
      fireEvent.click(screen.getByTestId("status-quota"));
      fireEvent.click(screen.getByTestId("quota-usage"));
      const desktopRefreshBtn = screen.getByTestId("usage-refresh");
      fireEvent.click(desktopRefreshBtn);
      await waitFor(() => {
        expect(desktopRefresh).toHaveBeenCalledTimes(1);
        expect(desktopRefreshBtn).not.toBeDisabled();
      });
      expect(within(screen.getByTestId("usage-capability-notes")).getByRole("alert")).toHaveTextContent(quotaErrorText("disconnected"));
      unmountDesktop();
      demoDesktop.close();

      // 2. Standalone / mobile UsageTab manual refresh (`UsageTab.tsx` `handleRefresh`)
      setViewport(390, 844);
      const demoMobile = new DemoDataSource(() => NOW);
      const mobileRefresh = vi.fn(async () => {
        throw new Error("desktop bridge refresh failed (503)");
      });
      const mobileSource: BosunDataSource = Object.assign(
        Object.create(Object.getPrototypeOf(demoMobile)),
        demoMobile,
        { refreshUsage: mobileRefresh },
      );

      const { unmount: unmountMobile } = render(
        <PreferencesProvider>
          <UsageTab source={mobileSource} />
        </PreferencesProvider>,
      );
      const mobileRefreshBtn = screen.getByRole("button", { name: "刷新用量" });
      fireEvent.click(mobileRefreshBtn);
      await waitFor(() => {
        expect(mobileRefresh).toHaveBeenCalledTimes(1);
        expect(mobileRefreshBtn).not.toBeDisabled();
      });
      unmountMobile();
      demoMobile.close();

      // Flush microtask queue so any stray unhandled rejection would fire before assertion
      await new Promise(r => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
