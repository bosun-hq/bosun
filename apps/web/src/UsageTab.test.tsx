import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, quotaErrorText, type UsageFilter, type UsageViewTab } from "@bosun/client-core";
import { describe, expect, it, vi } from "vitest";
import { UsageBarActions, UsageTab, useUsageRefresh, type UsageController } from "./screens/UsageTab.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";
import { labelSlots } from "./usage/scale.ts";

const show = (source: DemoDataSource, desktop: boolean, tab: UsageViewTab = "cost") =>
  render(<PreferencesProvider>{desktop ? <Desktop source={source} tab={tab} /> : <UsageTab source={source} />}</PreferencesProvider>);

/** On desktop, the app's bar holds the buttons. */
function Desktop({ source, tab }: { source: DemoDataSource; tab: UsageViewTab }) {
  const controller: UsageController = {
    ...useUsageRefresh(source), tab, setTab: () => {}, range: "30d", setRange: () => {},
    machineId: null, setMachineId: () => {}, runtime: null, setRuntime: () => {}, account: null, setAccount: () => {}, onClose: () => {},
  };
  return <>
    <UsageBarActions controller={controller} stacked={false} supportedRanges={["30d"]} />
    <UsageTab source={source} desktop controller={controller} />
  </>;
}

function undecided(): { source: DemoDataSource; id: string } {
  const source = new DemoDataSource();
  const machine = source.machines().find(m => m.online)!;
  machine.usageConsent = { decided: false, allowedRuntimes: [], revision: 0 };
  return { source, id: machine.id };
}

describe.each([["desktop", true], ["phone", false]] as const)("usage page on %s", (_name, desktop) => {
  it("offers to allow the numbers a machine keeps back", async () => {
    const { source, id } = undecided();
    show(source, desktop);
    expect(screen.getByTestId(`usage-consent:${id}`)).toHaveTextContent("还没有允许读取");
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() => expect(screen.queryByTestId(`usage-consent:${id}`)).toBeNull());
    expect(source.machines().find(m => m.id === id)?.usageConsent).toMatchObject({ decided: true, revision: 1 });
  });

  it("does not claim that an offline machine was never allowed", () => {
    const { source, id } = undecided();
    source.machines().find(m => m.id === id)!.online = false;
    show(source, desktop);
    expect(screen.getByTestId(`usage-consent:${id}`)).toHaveTextContent("离线，上线后才能确认是否允许读取");
  });

  it("keeps the offer and says why when the machine refuses", async () => {
    const { source } = undecided();
    source.allowUsage = async () => Promise.reject(new Error("规则刚刚改过"));
    show(source, desktop);
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("规则刚刚改过");
    expect(screen.getByRole("button", { name: "允许" })).toBeEnabled();
  });

  it("shows no zeros when nothing was reported", () => {
    const source = new DemoDataSource();
    const usage = source.usage.bind(source);
    source.usage = (filter: UsageFilter) => ({
      ...usage(filter), totalCostUsd: 0, totalTokens: 0, buckets: [], models: [],
      capabilities: {
        ranges: ["7d"], machineFilter: true, historyAvailable: false, costAvailable: false,
        tokenSplitAvailable: false, cacheWriteAvailable: false, cacheSavingsAvailable: false, notes: ["“mac”还没有上报历史用量。"],
      },
    });
    show(source, desktop);
    expect(screen.getByTestId("usage-headline-total")).toHaveTextContent("—");
    expect(screen.getByTestId("usage-history-empty")).toBeInTheDocument();
    expect(screen.getByTestId("usage-capability-notes")).toHaveTextContent("还没有上报历史用量");
    expect(screen.queryByText("US$0.00")).toBeNull();
  });

  it("shows no zero cost for an agent whose usage has no price", () => {
    const source = new DemoDataSource();
    const usage = source.usage.bind(source);
    source.usage = (filter: UsageFilter) => {
      const data = usage(filter);
      return {
        ...data, activeRuntimes: ["Codex", "Claude Code"],
        buckets: [
          { key: "2026-12-24", label: "12/24", byRuntimeCost: {}, byRuntimeTokens: { Codex: 10 } },
          { key: "2026-12-25", label: "12/25", byRuntimeCost: { "Claude Code": 3 }, byRuntimeTokens: { Codex: 10, "Claude Code": 5 } },
        ],
      };
    };
    show(source, desktop);
    expect(screen.getByLabelText("Codex 12/24 —")).toBeInTheDocument();
    expect(screen.getByLabelText("Claude Code 12/24 US$0.00")).toBeInTheDocument();
    expect(screen.getByLabelText("Claude Code 12/25 US$3.00")).toBeInTheDocument();
    if (desktop) {
      fireEvent.click(screen.getByTestId("usage-detail:day"));
      expect(screen.getByTestId("usage-detail:row:2026-12-24")).toHaveTextContent("—");
      expect(screen.getByTestId("usage-detail:row:2026-12-25")).toHaveTextContent("US$3.00");
    }
    expect(screen.queryByText("US$0.00")).toBeNull();
  });

  it("sorts the models by the shown number, and by what the user picks", () => {
    const source = new DemoDataSource();
    const usage = source.usage.bind(source);
    const row = { runtime: "Codex" as const, shareCost: 0, shareTokens: 0 };
    source.usage = (filter: UsageFilter) => ({
      ...usage(filter),
      models: [
        { ...row, model: "b", costUsd: 1, tokens: 30 }, { ...row, model: "open", costUsd: null, tokens: 99 },
        { ...row, model: "a", costUsd: 1, tokens: 30 }, { ...row, model: "c", costUsd: 5, tokens: 10 },
      ],
    });
    const { unmount } = show(source, desktop);
    const order = () => screen.getAllByTestId(desktop ? /^usage-detail:row:/ : /^usage-model:/).map(el => el.dataset.testid!.split(":").at(-1));
    const sort = (by: string, label: string) => {
      if (desktop) return fireEvent.click(screen.getByTestId(`usage-sort:${by}`));
      fireEvent.click(screen.getByTestId("usage-sort"));
      fireEvent.click(within(screen.getByRole("dialog")).getByText(label));
    };
    expect(order()).toEqual(["c", "a", "b", "open"]);
    sort("tokens", "token");
    expect(order()).toEqual(["open", "a", "b", "c"]);
    sort("label", "名称");
    expect(order()).toEqual(["a", "b", "c", "open"]);
    if (desktop) {
      // A second click turns the order, and a model without a price stays last.
      sort("cost", "费用");
      sort("cost", "费用");
      expect(order()).toEqual(["a", "b", "c", "open"]);
      fireEvent.click(screen.getByTestId("usage-detail:day"));
      const newest = order();
      sort("label", "天");
      expect(order()).toEqual([...newest].reverse());
      unmount();
      show(source, true, "tokens");
    } else {
      sort("cost", "费用");
      expect(order()).toEqual(["c", "a", "b", "open"]);
      unmount();
      show(source, false);
      fireEvent.click(within(screen.getByTestId("usage-view-segments")).getByText("token"));
    }
    expect(order()).toEqual(["open", "a", "b", "c"]);
  });

  it("shows what each type of token cost, and no zero where that is unknown", () => {
    const source = new DemoDataSource();
    const usage = source.usage.bind(source);
    source.usage = (filter: UsageFilter) => ({
      ...usage(filter), totalCostUsd: 3.5,
      tokenSplit: { uncachedInput: 10, cacheRead: 20, cacheWrite: 5, output: 7, cacheSavingsUsd: 0 },
      tokenCosts: { uncachedInput: 1.165, cacheRead: 1.165, cacheWrite: null, output: 0.9, other: 0.27 },
    });
    show(source, desktop);
    const texts = Object.fromEntries(screen.getAllByTestId(/^token-type:/).map(el => [el.dataset.testid!.slice(11), el.textContent]));
    expect(texts).toEqual({
      output: "输出US$0.907 token", uncached: "未缓存输入US$1.1710 token", cacheRead: "缓存读取US$1.1620 token", cacheWrite: "缓存写入—5 token", other: "未分类US$0.27",
    });
  });

  it("says that a refresh failed, until newer numbers arrive", async () => {
    const source = new DemoDataSource();
    let fails = true;
    source.refreshUsage = async () => { if (fails) throw Object.assign(new Error("no"), { code: "unavailable" }); };
    show(source, desktop);
    const refresh = screen.getByRole("button", { name: /^刷新/ });
    fireEvent.click(refresh);
    expect(await screen.findByRole("alert")).toHaveTextContent(quotaErrorText("unavailable"));
    await waitFor(() => expect(refresh).toBeEnabled());
    fails = false;
    fireEvent.click(refresh);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("marks limits from before a failed reading as cached, and says why on the limits tab only", () => {
    const source = new DemoDataSource();
    const usage = source.usage.bind(source);
    source.usage = (filter: UsageFilter) => ({
      ...usage(filter),
      limits: [{ id: "a", machineId: "m", runtimeId: "agy", runtime: "Antigravity", windowLabel: "周额度", machineName: "mac", kind: "percent", remainingPct: 97, limited: false, cached: true }],
      limitNotes: ["Antigravity 额度刷新失败：网络连接失败。"],
    });
    const { unmount } = show(source, desktop);
    expect(screen.queryByText(/额度刷新失败/)).toBeNull();
    if (desktop) {
      unmount();
      show(source, true, "limits");
    } else fireEvent.click(screen.getByText("限制"));
    expect(screen.getByText(/额度刷新失败：网络连接失败/)).toBeInTheDocument();
    expect(screen.getByText(/· 缓存/)).toBeInTheDocument();
  });
});

describe("limits that are missing", () => {
  const gaps = (state: "no_figures" | "login_unknown") => {
    const source = new DemoDataSource();
    const usage = source.usage.bind(source);
    source.usage = (filter: UsageFilter) => ({ ...usage(filter), limits: [], limitGaps: [{ machineId: "m", machineName: "mac", runtime: "Codex", state }] });
    return source;
  };

  it("asks once when the page opens, and again on request", async () => {
    const source = gaps("no_figures");
    const refresh = vi.spyOn(source, "refreshUsage").mockResolvedValue();
    show(source, true, "limits");
    await waitFor(() => expect(screen.getByRole("button", { name: "重试" })).toBeEnabled());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("quota-gap:Codex:m")).toHaveTextContent("mac暂未获取到额度数据");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });

  it("lets a machine check the sign-in again, and says when that fails", async () => {
    const source = gaps("login_unknown");
    const refreshRuntimes = vi.fn(async () => { throw new Error("offline"); });
    Object.assign(source, { refreshRuntimes });
    show(source, true, "limits");
    const row = screen.getByTestId("quota-gap:Codex:m");
    expect(row).toHaveTextContent("未能确认登录状态");
    fireEvent.click(within(row).getByRole("button", { name: "重新检测" }));
    await waitFor(() => expect(row).toHaveTextContent("检测失败，请重试"));
    expect(refreshRuntimes).toHaveBeenCalledWith("m");
  });
});

it("shows a bar for each account of a window beside their mean", () => {
  const source = new DemoDataSource();
  const usage = source.usage.bind(source);
  const limit = { machineId: "m", runtimeId: "codex", runtime: "Codex", windowLabel: "周额度", kind: "percent" } as const;
  source.usage = (filter: UsageFilter) => ({ ...usage(filter), limits: [
    { ...limit, id: "a", account: "a", accountLabel: "账号 1", machineName: "mac、box", remainingPct: 0, limited: true },
    { ...limit, id: "b", account: "b", accountLabel: "账号 2", machineName: "nas", remainingPct: 80, notStarted: true },
  ] });
  show(source, true, "limits");
  expect(screen.getByTestId("quota-runtime:Codex")).toHaveTextContent("Codex3 台机器共用 2 个账号周额度40% 剩余有账号已达上限");
  expect(screen.getByTestId("limit-row:b")).toHaveTextContent("账号 2 · nas剩余 80% · 未开始");
});

it("groups the details by machine", () => {
  show(new DemoDataSource(), true);
  fireEvent.click(screen.getByTestId("usage-detail:machine"));
  expect(screen.getAllByTestId(/^usage-detail:row:/).length).toBeGreaterThan(1);
});

it("reads out a day of the calendar", () => {
  show(new DemoDataSource(), true, "tokens");
  fireEvent.mouseEnter(screen.getAllByTestId(/^heat-day:/).at(-1)!);
  expect(screen.getByTestId("heat-readout")).toHaveTextContent(/^\d{4}-\d{2}-\d{2} · [\d,]+ token/);
});

it("says once where older usage can be imported", () => {
  localStorage.clear();
  const source = new DemoDataSource();
  const machine = source.machines().find(m => m.online)!;
  Object.assign(machine, { usageImport: "failed", usageConsent: { decided: true, allowedRuntimes: ["codex"], revision: 1 } });
  Object.assign(source, { machineTools: source.machineTools ?? {} });
  const settings = vi.fn();
  const page = <PreferencesProvider><UsageTab source={source} desktop onOpenUsageSettings={settings} /></PreferencesProvider>;
  const { unmount } = render(page);
  fireEvent.click(screen.getByTestId("usage-import-intro-settings"));
  expect(settings).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("usage-import-intro")).toBeNull();
  unmount();
  render(page);
  expect(screen.queryByTestId("usage-import-intro")).toBeNull();
});

it.each(["idle", "running", "complete"])("does not ask to import what the machine reads by itself (%s)", usageImport => {
  localStorage.clear();
  const source = new DemoDataSource();
  Object.assign(source.machines().find(m => m.online)!, { usageImport, usageConsent: { decided: true, allowedRuntimes: ["codex"], revision: 1 } });
  render(<PreferencesProvider><UsageTab source={source} desktop onOpenUsageSettings={() => {}} /></PreferencesProvider>);
  expect(screen.queryByTestId("usage-import-intro")).toBeNull();
});

it("labels the axis at equal distances, with the last day", () => {
  expect(labelSlots(30, 5)).toEqual([0, 8, 16, 24, 29]);
  expect(labelSlots(30, 10)).toEqual([0, 4, 8, 12, 16, 20, 24, 29]);
  expect(labelSlots(3, 5)).toEqual([0, 1, 2]);
});

it("speaks of missing prices only where costs are shown", () => {
  const source = new DemoDataSource();
  const usage = source.usage.bind(source);
  source.usage = filter => ({ ...usage(filter), capabilities: { ...usage(filter).capabilities!, costNotes: ["有 3 次请求没有价格，没有算进费用。"] } });
  const { unmount } = show(source, true, "tokens");
  expect(screen.queryByText(/没有价格/)).toBeNull();
  unmount();
  show(source, true, "cost");
  expect(screen.getByText(/没有价格/)).toBeInTheDocument();
});
