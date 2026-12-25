import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, quotaErrorText, type UsageFilter, type UsageViewTab } from "@bosun/client-core";
import { describe, expect, it } from "vitest";
import { UsageBarActions, UsageTab, useUsageRefresh, type UsageController } from "./screens/UsageTab.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const show = (source: DemoDataSource, desktop: boolean, tab: UsageViewTab = "cost") =>
  render(<PreferencesProvider>{desktop ? <Desktop source={source} tab={tab} /> : <UsageTab source={source} />}</PreferencesProvider>);

/** On desktop, the app's bar holds the buttons. */
function Desktop({ source, tab }: { source: DemoDataSource; tab: UsageViewTab }) {
  const controller: UsageController = {
    ...useUsageRefresh(source), tab, setTab: () => {}, range: "30d", setRange: () => {},
    machineId: null, setMachineId: () => {}, runtime: null, setRuntime: () => {}, onClose: () => {},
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
      output: "输出US$0.90", uncached: "未缓存输入US$1.17", cacheRead: "缓存读取US$1.16", cacheWrite: "缓存写入—", other: "未分类US$0.27",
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
