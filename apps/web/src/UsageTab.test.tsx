import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
