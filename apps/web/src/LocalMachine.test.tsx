import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  DemoDataSource,
  type DataEvent,
  type LocalMachineInfo,
  type LocalMachineOffer,
  type Machine,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { expect, it } from "vitest";
import { App } from "./App.tsx";

const base = new DemoDataSource().machines()[0]!;
const own: Machine = {
  ...base,
  id: "dev_this_mac",
  name: "Studio Mac",
  isLocal: true,
  online: true,
  runtimes: [{ id: "codex", version: "0.177.0", login: "logged_in", accountCount: 1, limits: [] }],
};

function setup(start: { offer?: LocalMachineOffer | null; local?: LocalMachineInfo | null }) {
  Object.defineProperty(window, "innerWidth", { value: 1280, writable: true, configurable: true });
  const demo = new DemoDataSource();
  const listeners = new Set<(ev: DataEvent) => void>();
  const state = { offer: null, local: null, machines: [] as Machine[], ...start };
  const calls: { allow: boolean; resolve: () => void; reject: (err: Error) => void }[] = [];
  const change = (next: Partial<typeof state>) =>
    act(() => {
      Object.assign(state, next);
      for (const fn of listeners) fn({ type: "machines" });
    });
  const source = Object.assign(Object.create(Object.getPrototypeOf(demo)), demo, {
    machines: () => state.machines,
    localMachineOffer: () => state.offer,
    localMachine: () => state.local,
    answerLocalMachineOffer: (allow: boolean) =>
      new Promise<void>((resolve, reject) => calls.push({ allow, resolve, reject })),
    updateLocalMachine: () => new Promise<void>((resolve, reject) => calls.push({ allow: true, resolve, reject })),
    subscribe: (fn: (ev: DataEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
  render(<App initialSource={source} />);
  return { calls, change, source };
}

const openMachines = () => {
  fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
  fireEvent.click(screen.getByTestId("settings-nav:machines"));
};
const stepStates = () => within(screen.getByTestId("local-machine-steps")).getAllByRole("listitem").map(li => li.dataset.state);
const MAC: LocalMachineInfo = { name: "Studio Mac", platform: "macos" };

it("connects this computer from one card that follows the reported steps and then shows it online", async () => {
  const { calls, change } = setup({ offer: "available", local: MAC });
  openMachines();
  const card = screen.getByTestId("settings-local-machine-card");
  expect(card).toHaveTextContent("Studio Mac");
  expect(card).toHaveTextContent("macOS");
  expect(card).toHaveTextContent("还没有接入");
  expect(screen.queryByTestId("settings-machines-empty-guide")).toBeNull();
  expect(screen.getAllByRole("button", { name: /连接.*机器/ })).toHaveLength(1);

  fireEvent.click(screen.getByTestId("settings-local-machine-btn"));
  expect(screen.queryByTestId("settings-local-machine-btn")).toBeNull();
  // Nothing is reported yet, so nothing claims to run.
  expect(stepStates()).toEqual(["waiting", "waiting", "waiting", "waiting"]);
  change({ local: { ...MAC, step: "pairing" } });
  expect(stepStates()).toEqual(["done", "done", "current", "waiting"]);

  change({ offer: null, local: MAC, machines: [own] });
  await act(async () => calls[0]!.resolve());
  expect(screen.queryByTestId("local-machine-steps")).toBeNull();
  expect(screen.queryByTestId("settings-local-machine-card")).toBeNull();
  expect(screen.getByTestId("settings-machine-name")).toHaveTextContent("Studio Mac");
  expect(screen.getByTestId("settings-machine-status")).toHaveTextContent("本机 · 在线");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says in plain words why it failed and lets the person retry", async () => {
  const { calls } = setup({ offer: "available", local: MAC });
  openMachines();
  fireEvent.click(screen.getByTestId("settings-local-machine-btn"));
  await act(async () => calls[0]!.reject(new ProtocolError("local_app_refused", "x")));
  expect(screen.getByRole("alert")).toHaveTextContent("后台服务没有接受这个应用。");
  expect(screen.getByTestId("settings-local-machine-btn")).toHaveTextContent("重试");

  fireEvent.click(screen.getByTestId("settings-local-machine-btn"));
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => calls[1]!.reject(new Error("Relay error: Broken pipe (os error 32)")));
  expect(screen.getByRole("alert")).toHaveTextContent("没能接入这台电脑。");
  expect(screen.getByRole("alert")).not.toHaveTextContent("Broken pipe");
});

it("keeps the first question open with its error after the offer changed", async () => {
  const { calls, change } = setup({ offer: "ask", local: MAC });
  fireEvent.click(screen.getByTestId("local-machine-allow-btn"));
  change({ local: { ...MAC, step: "installing" } });
  expect(stepStates()[0]).toBe("current");
  change({ offer: "available", local: MAC });
  await act(async () => calls[0]!.reject(new ProtocolError("local_service_failed", "x")));
  const modal = screen.getByTestId("local-machine-modal");
  expect(modal).toHaveTextContent("后台服务没能启动。");
  fireEvent.click(within(modal).getByTestId("local-machine-allow-btn"));
  change({ offer: null });
  await act(async () => calls[1]!.resolve());
  await waitFor(() => expect(screen.queryByTestId("local-machine-modal")).toBeNull());
});

it("closes the question when the app joined by itself after an answer that failed", async () => {
  const { calls, change } = setup({ offer: "ask", local: MAC });
  fireEvent.click(screen.getByTestId("local-machine-allow-btn"));
  change({ offer: "available" });
  await act(async () => calls[0]!.reject(new ProtocolError("account_unreachable", "x")));
  expect(within(screen.getByTestId("local-machine-modal")).getByRole("alert")).toBeInTheDocument();
  change({ offer: null, machines: [own] });
  await waitFor(() => expect(screen.queryByTestId("local-machine-modal")).toBeNull());
});

it("offers to start a connected computer whose service stopped, without showing it twice", () => {
  const { change } = setup({ offer: "available", local: MAC });
  change({ machines: [{ ...own, online: false }] });
  openMachines();
  expect(screen.getAllByTestId("settings-local-machine-card")).toHaveLength(1);
  expect(screen.queryByTestId("settings-machine-name")).toBeNull();
  expect(screen.getByTestId("settings-local-machine-card")).toHaveTextContent("后台服务没有运行");
  expect(screen.getByTestId("settings-local-machine-btn")).toHaveTextContent("启动");
});

it("shows one empty state in a client that is not on a machine", () => {
  setup({});
  openMachines();
  expect(screen.getByTestId("settings-machines-empty-guide")).toBeInTheDocument();
  expect(screen.queryByTestId("settings-local-machine-card")).toBeNull();
});

it("says on every page that the background service gives no answer, and offers a start when it did not come back", async () => {
  const { calls, change } = setup({ local: MAC, machines: [own] } as Parameters<typeof setup>[0]);
  expect(screen.queryByTestId("local-machine-fault")).toBeNull();
  change({ local: { ...MAC, fault: "silent" } });
  expect(screen.getByTestId("local-machine-fault")).toHaveTextContent("后台服务没有反应");
  change({ local: { ...MAC, fault: "restarting" } });
  openMachines();
  const notice = screen.getByTestId("local-machine-fault");
  expect(notice).toHaveTextContent("正在重新启动");
  expect(within(notice).queryByRole("button")).toBeNull();

  change({ local: { ...MAC, fault: "failed" } });
  fireEvent.click(within(notice).getByRole("button", { name: "重新启动" }));
  expect(calls).toHaveLength(1);
  expect(within(notice).getByRole("button")).toBeDisabled();
  await act(async () => calls[0]!.reject(new ProtocolError("local_service_failed", "x")));
  expect(notice).toHaveTextContent("后台服务没能启动。");
  expect(within(notice).getByRole("button")).toBeEnabled();
  change({ local: MAC });
  expect(screen.queryByTestId("local-machine-fault")).toBeNull();

  change({ local: { ...MAC, fault: "misplaced" } });
  expect(screen.getByTestId("local-machine-fault")).toHaveTextContent("应用程序");
});

it("names what the update of the background service waits for, and asks before it interrupts that", async () => {
  const { calls, change, source } = setup({ local: MAC, machines: [own] } as Parameters<typeof setup>[0]);
  const thread = source.threads()[0]!;
  change({ local: { ...MAC, fault: "updateWaits", waitsFor: { threads: [thread.id], terminals: true } } });
  const notice = screen.getByTestId("local-machine-fault");
  expect(notice).toHaveTextContent(`等会话“${thread.title}”和打开的终端结束后会自动更新`);
  expect(notice).toHaveTextContent("更新前，新设备登录时需要这台电脑开着 Bosun");

  fireEvent.click(within(notice).getByTestId("local-machine-update"));
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent(`会中断会话“${thread.title}”和打开的终端`);
  expect(dialog).toHaveTextContent("更新之前，新设备登录时需要这台电脑开着 Bosun");
  expect(calls).toHaveLength(0);
  fireEvent.click(within(dialog).getByTestId("local-machine-update-confirm"));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(screen.getByTestId("local-machine-update")).toBeDisabled();
  await act(async () => calls[0]!.reject(new ProtocolError("local_service_failed", "x")));
  expect(notice).toHaveTextContent("后台服务没能启动。");

  // A thread that this app has not got yet, and a daemon that did not tell.
  change({ local: { ...MAC, fault: "updateWaits", waitsFor: { threads: ["thr_new"], terminals: false } } });
  change({ local: { ...MAC, fault: "updateWaits", waitsFor: { threads: [], terminals: false } } });
  expect(screen.getByTestId("local-machine-update")).toBeEnabled();
});

it("drops the error about the connection once the app is connected again", async () => {
  const { calls, change, source } = setup({ offer: "available", local: MAC });
  openMachines();
  source.connection = () => "offline";
  fireEvent.click(screen.getByTestId("settings-local-machine-btn"));
  await act(async () => calls[0]!.reject(new ProtocolError("account_unreachable", "x")));
  expect(screen.getByTestId("settings-local-machine-card")).toHaveTextContent("连不上 Bosun 服务器。");
  source.connection = () => "connected";
  change({});
  expect(screen.getByTestId("settings-local-machine-card")).not.toHaveTextContent("连不上");
});
