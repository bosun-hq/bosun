import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type UsageFilter } from "@bosun/client-core";
import { describe, expect, it } from "vitest";
import { UsageTab } from "./screens/UsageTab.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const show = (source: DemoDataSource, desktop: boolean) =>
  render(<PreferencesProvider><UsageTab source={source} desktop={desktop} /></PreferencesProvider>);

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
});
