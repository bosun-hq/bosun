import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type BosunDataSource, type CloudMachine, type CloudMachinesPort } from "@bosun/client-core";
import { afterEach, expect, it, vi } from "vitest";
import { PreferencesProvider } from "../state/preferences.tsx";
import { DesktopSettingsPage } from "../components/DesktopSettingsPage.tsx";
import { SandboxPanel, useSandboxes } from "./CloudMachines.tsx";

afterEach(() => { cleanup(); vi.useRealTimers(); });

function CloudMachines({ source }: { source: BosunDataSource }) {
  const sandboxes = useSandboxes(source);
  return sandboxes ? <SandboxPanel source={source} sandboxes={sandboxes} /> : null;
}

function open(machines: CloudMachine[] | undefined, change: CloudMachinesPort["change"] = vi.fn()) {
  const now = { machines };
  const port = { list: vi.fn(async () => now.machines && { agents: ["claude" as const, "codex" as const], machines: now.machines }), change };
  const source = Object.assign(new DemoDataSource(), { cloudMachines: port });
  render(<CloudMachines source={source} />);
  return { source, port, now };
}
const claude = (state: CloudMachine["state"], more: Partial<CloudMachine> = {}): CloudMachine => ({ agent: "claude", name: "Claude Code Sandbox", state, ...more });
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
  open([claude("sleeping"), { agent: "codex", name: "Codex Sandbox", state: "failed", error: "limited" }], vi.fn(async () => { throw new Error("它正在处理上一个操作，请稍后再试。"); }));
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

it("keeps the sandboxes under a tab of their own, apart from the devices", async () => {
  const source = new DemoDataSource();
  const [device, other] = source.machines();
  const list = vi.fn(async () => ({ agents: ["claude" as const], machines: [claude("running", { device: device!.id })] }));
  Object.assign(source, { cloudMachines: { list, change: vi.fn() } });
  render(<PreferencesProvider><DesktopSettingsPage source={source} accountKey="a" initialSection="machines" onClose={vi.fn()} onOpenUsage={vi.fn()} onSwitchToSignIn={vi.fn()} /></PreferencesProvider>);
  fireEvent.click(await screen.findByTestId("settings-tab:sandbox"));
  expect(screen.getByTestId("cloud-machines")).toHaveTextContent("Berth");
  expect(screen.queryByTestId(`settings-machine:${device!.id}`)).toBeNull();
  expect(screen.getByTestId(`settings-machine:${other!.id}`)).toBeInTheDocument();
  click("cloud-open:claude");
  expect(screen.getByTestId("settings-machine-name")).toHaveTextContent(device!.name);
  expect(screen.getByTestId("settings-tab:sandbox")).toHaveAttribute("aria-selected", "true");
  click("settings-sandbox-back");
  click("settings-tab:machines");
  expect(screen.queryByTestId("cloud-machines")).toBeNull();
  expect(screen.getByTestId("settings-machine-name")).not.toHaveTextContent(device!.name);
});
