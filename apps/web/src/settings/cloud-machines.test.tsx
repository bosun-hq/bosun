import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type CloudMachine, type CloudMachinesPort } from "@bosun/client-core";
import { afterEach, expect, it, vi } from "vitest";
import { CloudMachines } from "./CloudMachines.tsx";

afterEach(() => { cleanup(); vi.useRealTimers(); });

function open(machines: CloudMachine[] | undefined, change: CloudMachinesPort["change"] = vi.fn()) {
  const now = { machines };
  const port = { list: vi.fn(async () => now.machines && { agents: ["claude" as const, "codex" as const], machines: now.machines }), change };
  const source = Object.assign(new DemoDataSource(), { cloudMachines: port });
  render(<CloudMachines source={source} />);
  return { source, port, now };
}
const claude = (state: CloudMachine["state"], more: Partial<CloudMachine> = {}): CloudMachine => ({ agent: "claude", name: "云端 Claude Code", state, ...more });
const click = (id: string) => fireEvent.click(screen.getByTestId(id));

it("shows nothing to an account without the permission", async () => {
  const { port } = open(undefined);
  await waitFor(() => expect(port.list).toHaveBeenCalled());
  await Promise.resolve();
  expect(screen.queryByTestId("cloud-machines")).toBeNull();
});

it("creates a machine and follows it until it runs", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { now } = open([], vi.fn(async () => ({ agents: ["claude" as const, "codex" as const], machines: [claude("starting")] })));
  await screen.findByTestId("cloud-create:claude");
  now.machines = [claude("running", { device: "d_x" })];
  click("cloud-create:claude");
  expect(await screen.findByText("正在启动")).toBeInTheDocument();
  expect(screen.getByText(/请保持 Bosun 打开/)).toBeInTheDocument();
  expect(screen.queryByTestId("cloud-delete:claude")).toBeNull();
  await vi.advanceTimersByTimeAsync(3_100);
  expect(await screen.findByText("运行中")).toBeInTheDocument();
  expect(screen.getByTestId("cloud-stop:claude")).toBeEnabled();
});

it("says why a change failed, and offers what fits the state", async () => {
  open([claude("sleeping"), { agent: "codex", name: "云端 Codex", state: "failed", error: "limited" }], vi.fn(async () => { throw new Error("它正在处理上一个操作，请稍后再试。"); }));
  expect(await screen.findByTestId("cloud-error:codex")).toHaveTextContent("管理员");
  expect(screen.getByTestId("cloud-create:codex")).toHaveTextContent("重试");
  click("cloud-start:claude");
  expect(await screen.findByTestId("cloud-error:claude")).toHaveTextContent("正在处理");
});

it("deletes only after a question, and takes the machine out of the account", async () => {
  const change = vi.fn(async () => ({ agents: ["claude" as const, "codex" as const], machines: [] }));
  const device = new DemoDataSource().devices().find(item => item.role === "machine" && !item.revokedAt)!.device;
  const { source } = open([claude("running", { device })], change);
  const remove = vi.fn(async () => ({ state: "done" }) as never);
  Object.assign(source, { removeDevice: remove });
  fireEvent.click(await screen.findByTestId("cloud-delete:claude"));
  expect(screen.getByTestId("cloud-delete-dialog")).toHaveTextContent("无法恢复");
  expect(change).not.toHaveBeenCalled();
  click("cloud-delete-confirm");
  await waitFor(() => expect(remove).toHaveBeenCalledWith(device));
  expect(change).toHaveBeenCalledWith("delete", "claude");
});
