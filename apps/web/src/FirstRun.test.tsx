import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { SPONSOR_POLL_INTERVAL_MS } from "./components/AccountApproval.tsx";
import { firstRunBridge, NEW_MAC } from "./test/first-run-bridge.ts";

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1280, writable: true, configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
});

const kinds = (calls: Record<string, unknown>[]) => calls.map(c => c.kind);

async function signIn() {
  fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "user@example.test" } });
  fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
  fireEvent.change(await screen.findByTestId("signin-otp-input"), { target: { value: "123456" } });
  const verify = screen.queryByTestId("signin-verify-otp-btn");
  if (verify) fireEvent.click(verify);
}

it("goes from the sign-in page to a first conversation on this computer without an account", async () => {
  const { bridge, calls } = firstRunBridge();
  render(<App initialSource={bridge} initialSignedIn={false} />);

  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  const page = await screen.findByTestId("agent-setup-page");
  expect(page).toHaveTextContent("Codex");
  expect(screen.getByTestId("runtime-copy-signin:claude")).toBeInTheDocument();
  expect(screen.getByTestId("runtime-docs:agy")).toBeInTheDocument();

  fireEvent.click(screen.getByTestId("agent-setup-refresh"));
  await waitFor(() => expect(kinds(calls)).toContain("refreshRuntimes"));
  fireEvent.click(screen.getByTestId("runtime-enabled:codex"));
  await waitFor(() => expect(screen.getByTestId("agent-setup-start")).toHaveTextContent("跳过"));
  expect(calls.at(-1)).toMatchObject({ kind: "setRuntimeEnabled", machineId: NEW_MAC, runtimeId: "codex", enabled: false });
  fireEvent.click(screen.getByTestId("runtime-enabled:codex"));
  await waitFor(() => expect(screen.getByTestId("agent-setup-start")).toHaveTextContent("开始使用"));

  fireEvent.click(screen.getByTestId("agent-setup-start"));
  await waitFor(() => expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("Mac mini"));
  expect(screen.queryByTestId("agent-setup-page")).not.toBeInTheDocument();
  expect(screen.getByTestId("new-thread-scratch-only")).toHaveTextContent("临时对话");
  expect(screen.getByTestId("model-trigger")).toHaveTextContent("默认模型");

  fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "看看这台电脑" } });
  fireEvent.click(screen.getByTestId("send-btn"));
  await waitFor(() => expect(kinds(calls)).toContain("createThread"));
  expect(calls.find(c => c.kind === "createThread")).toMatchObject({ machineId: NEW_MAC, workspaceMode: "scratch" });
  bridge.close();
});

it("keeps the person on the sign-in page and says why when this computer cannot start", async () => {
  const { bridge, report } = firstRunBridge({ localError: "local_in_use" });
  render(<App initialSource={bridge} initialSignedIn={false} />);
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  expect(await screen.findByText(/已经在用别的登录/)).toBeInTheDocument();

  report({ localError: undefined });
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  expect(await screen.findByTestId("agent-setup-page")).toBeInTheDocument();
  bridge.close();
});

it("lets a sign-in wait for another device beside the local workspace, then asks about this computer", async () => {
  const { bridge, calls, report } = firstRunBridge({ signsIn: "needs_approval" });
  render(<App initialSource={bridge} initialSignedIn={false} />);
  await signIn();
  await screen.findByTestId("agent-setup-page");
  expect(screen.queryByTestId("signin-screen")).not.toBeInTheDocument();
  expect(kinds(calls)).not.toContain("startDevicePairing");
  fireEvent.click(screen.getByTestId("agent-setup-start"));

  const banner = await screen.findByTestId("account-approval-banner");
  expect(banner).toHaveTextContent("在已登录的设备上点一次");
  fireEvent.click(screen.getByLabelText("先不显示"));
  expect(screen.queryByTestId("account-approval-banner")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
  fireEvent.click(screen.getByTestId("settings-nav:account"));
  fireEvent.click(screen.getByTestId("settings-account-approval"));
  expect(screen.getByTestId("account-approval-dialog")).toHaveTextContent("只留在这台电脑上");

  // Nobody is there yet. The request goes out by itself once a device is.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(screen.getByTestId("account-approval-request"));
  await screen.findByTestId("account-approval-waiting");
  report({ sponsor: true });
  await act(() => vi.advanceTimersByTimeAsync(SPONSOR_POLL_INTERVAL_MS));
  expect(await screen.findByTestId("account-approval-sas")).toHaveTextContent("654321");

  act(() => report({ toasts: [{ id: "t1", tone: "error", title: "已登录设备拒绝了此次登录请求" }] }));
  expect(screen.getByTestId("account-approval-dialog")).toHaveTextContent("拒绝了此次登录请求");
  fireEvent.click(screen.getByTestId("account-approval-request"));
  await screen.findByTestId("account-approval-sas");

  act(() =>
    report({
      auth: { kind: "signed_in", accountId: "acc_first", deviceId: "dev_client", email: "user@example.test" },
      pending: null,
      machine: false,
      offer: "ask",
    }),
  );
  expect(await screen.findByTestId("local-machine-modal")).toHaveTextContent("读取本机智能体的用量");
  expect(screen.queryByTestId("account-approval-dialog")).not.toBeInTheDocument();
  bridge.close();
});

it("asks for a new sign-in when the waiting one did not survive", async () => {
  const { bridge, report, calls } = firstRunBridge();
  report({
    auth: { kind: "local_only" },
    machine: true,
    setupDone: true,
    pending: { accountId: "acc_first", email: "user@example.test", serviceUrl: "http://127.0.0.1:41237", active: false },
  });
  render(<App initialSource={bridge} initialNativeLocal />);
  fireEvent.click(screen.getByText(/请重新登录/));
  fireEvent.click(screen.getByTestId("account-approval-sign-in"));
  expect(await screen.findByTestId("signin-email-input")).toBeInTheDocument();
  expect(screen.queryByTestId("signin-use-locally-btn")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("return-native-local-btn"));
  fireEvent.click(await screen.findByText(/请重新登录/));
  fireEvent.click(screen.getByTestId("account-approval-forget"));
  await waitFor(() => expect(screen.queryByTestId("account-approval-banner")).not.toBeInTheDocument());
  expect(kinds(calls)).toContain("forgetPendingAccount");
  bridge.close();
});

it("lets the person turn off reading the usage of one agent", async () => {
  const { bridge, calls } = firstRunBridge();
  render(<App initialSource={bridge} initialSignedIn={false} />);
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  fireEvent.click(await screen.findByTestId("agent-setup-start"));
  fireEvent.click(await screen.findByTestId("sidebar-settings-btn"));
  fireEvent.click(screen.getByTestId("settings-nav:runtimes"));
  const toggle = screen.getByTestId("usage-allowed:codex");
  expect(toggle).toHaveAttribute("aria-checked", "true");
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByTestId("usage-allowed:codex")).toHaveAttribute("aria-checked", "false"));
  expect(calls.at(-1)).toMatchObject({ kind: "setUsageConsent", machineId: NEW_MAC, runtimeIds: ["claude", "agy"], revision: 0 });
  bridge.close();
});
