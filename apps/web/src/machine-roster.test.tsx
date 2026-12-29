import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { ModelPicker } from "./components/ModelPicker.tsx";
import { UsageTab } from "./screens/UsageTab.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";
import { machinesInUse } from "./state/machine-roster.ts";

const OLD = "dev_build_arm_02";
const width = (value: number) => Object.defineProperty(window, "innerWidth", { value, writable: true, configurable: true });
const click = (id: string) => fireEvent.click(screen.getByTestId(id));

beforeEach(() => { localStorage.clear(); width(1280); });
afterEach(cleanup);

it("hides an offline machine from the counts and choices, and shows it again", () => {
  const source = new DemoDataSource();
  render(<App initialSource={source} />);
  const count = source.machines().length;
  expect(screen.getByTestId("sidebar-machines-btn")).toHaveAccessibleName(new RegExp(`共 ${count} 台`));
  click("sidebar-machines-btn");
  // One that is online has no such row.
  expect(screen.queryByTestId("settings-machine-retire")).toBeNull();
  click(`settings-machine:${OLD}`);
  click("settings-machine-retire");
  expect(screen.getByTestId("settings-machine-retired-banner")).toHaveTextContent("历史对话与用量仍完整保留");
  expect(within(screen.getByTestId("settings-inactive-machines")).getByTestId(`settings-machine:${OLD}`)).toHaveTextContent("已停用");
  expect(machinesInUse(source).map(m => m.id)).not.toContain(OLD);
  // Its threads and its details stay.
  expect(source.machines().map(m => m.id)).toContain(OLD);
  click("chat-settings-close");
  expect(screen.getByTestId("sidebar-machines-btn")).toHaveAccessibleName(new RegExp(`共 ${count - 1} 台`));

  click("sidebar-machines-btn");
  click(`settings-machine:${OLD}`);
  click("settings-machine-restore");
  expect(screen.queryByTestId("settings-inactive-machines")).toBeNull();
  expect(machinesInUse(source).map(m => m.id)).toContain(OLD);
  source.close();
});

it("names an old machine on the usage page only when it has usage", () => {
  const source = new DemoDataSource();
  localStorage.setItem("bosun.web.retired-machines.v1", JSON.stringify({ [source.accountId ?? source.mode]: [OLD] }));
  const old = source.machines().find(machine => machine.id === OLD)!;
  const rows = () => {
    render(<PreferencesProvider><UsageTab source={source} desktop={false} /></PreferencesProvider>);
    click("usage-filter-machine");
    const shown = screen.queryByText(`${old.name}（已停用）`) !== null;
    cleanup();
    return shown;
  };
  const day = { day: "2026-12-01", runtime: "codex", input: 1, output: 1, costUsd: 0, requests: 1, unpriced: 0 };
  delete old.usage;
  expect(rows()).toBe(false);
  old.usage = { history: { at: Date.now(), from: day.day, through: day.day, days: [day] } } as unknown as NonNullable<typeof old.usage>;
  expect(rows()).toBe(true);
  source.close();
});

it("keeps what one account hid apart from another", () => {
  const source = new DemoDataSource();
  localStorage.setItem("bosun.web.retired-machines.v1", JSON.stringify({ acc_other: [OLD] }));
  expect(machinesInUse(source)).toHaveLength(source.machines().length);
  localStorage.setItem("bosun.web.retired-machines.v1", "not json");
  expect(machinesInUse(source)).toHaveLength(source.machines().length);
  source.close();
});

it("hides and restores a machine on a phone", () => {
  width(390);
  const source = new DemoDataSource();
  render(<App initialSource={source} />);
  click("tab:settings");
  click(`settings-machine:${OLD}`);
  click("mobile-machine-retire");
  expect(screen.getByTestId("mobile-machine-inactive-block")).toHaveTextContent("已停用并隐藏");
  click("settings-back-btn");
  expect(within(screen.getByTestId("inactive-machines-group")).getByTestId(`settings-machine:${OLD}`)).toHaveTextContent("已停用（可恢复）");
  click(`settings-machine:${OLD}`);
  click("mobile-machine-restore");
  expect(screen.getByTestId("mobile-machine-retire")).toBeInTheDocument();
  source.close();
});

it("changes between the task list and the map by key and from the palette", () => {
  const source = new DemoDataSource();
  render(<App initialSource={source} />);
  const chosen = () => within(screen.getByTestId("task-view-switch")).getAllByRole("radio").find(item => item.getAttribute("aria-checked") === "true")!.textContent;
  const press = () => fireEvent.keyDown(window, { key: "M", code: "KeyM", metaKey: true, shiftKey: true });
  press();
  click("sidebar-tasks-btn");
  const first = chosen();
  press();
  expect(chosen()).not.toBe(first);
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  click("palette:command:task-view");
  expect(chosen()).toBe(first);
  source.close();
});

it("offers to check an agent again whose sign-in could not be read", async () => {
  const source = new DemoDataSource();
  const machine = source.machines()[0]!;
  const lost = { ...machine, runtimes: machine.runtimes.slice(0, 1).map(rt => ({ ...rt, login: "unknown" as const, loginProbeFailed: true as const })) };
  const recheck = vi.fn().mockRejectedValueOnce(new Error("no answer")).mockResolvedValue(undefined);
  const picker = (of: typeof machine) => <ModelPicker machine={of} value={null} onSelect={() => {}} onRecheck={recheck} />;
  const view = render(picker(lost));
  expect(screen.queryByTestId("no-runtime-trigger")).toBeNull();
  await act(async () => click("model-recheck"));
  await waitFor(() => expect(screen.getByTestId("model-unread")).toHaveTextContent("检测失败，请重试"));
  await act(async () => click("model-recheck"));
  expect(recheck).toHaveBeenCalledTimes(2);
  view.rerender(picker({ ...lost, online: false }));
  expect(screen.getByTestId("model-recheck")).toBeDisabled();
  source.close();
});
