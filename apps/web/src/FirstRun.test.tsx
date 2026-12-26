import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { HANDOVER_POLL_MS } from "./state/key-handover.ts";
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
  fireEvent.click(screen.getByTestId("settings-runtime:claude"));
  expect(screen.getByTestId("runtime-copy-signin:claude")).toBeInTheDocument();
  expect(screen.getByTestId("runtime-docs:agy")).toBeInTheDocument();

  fireEvent.click(screen.getByTestId("settings-refresh-runtimes"));
  await waitFor(() => expect(kinds(calls)).toContain("refreshRuntimes"));
  fireEvent.click(screen.getByTestId("runtime-enabled:codex"));
  await waitFor(() => expect(screen.getByTestId("agent-setup-start")).toHaveTextContent("跳过"));
  expect(calls.at(-1)).toMatchObject({ kind: "changeMachine", machineId: NEW_MAC, command: { op: "machine_runtime_set", runtime: "codex", enabled: false } });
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
  const { bridge, report } = firstRunBridge({ localError: "local_service_timeout" });
  render(<App initialSource={bridge} initialSignedIn={false} />);
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  expect(await screen.findByText(/后台服务启动太久/)).toBeInTheDocument();

  report({ localError: undefined });
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  expect(await screen.findByTestId("agent-setup-page")).toBeInTheDocument();
  bridge.close();
});

it("goes on without the account's other devices after an update that cannot read the earlier sign-in", async () => {
  const { bridge, calls, report } = firstRunBridge({ signsIn: "needs_keys", localError: "local_in_use" });
  report({ earlierLocked: true, unlockError: "earlier_sign_in_declined", leaveError: "local_in_use" });
  render(<App initialSource={bridge} initialSignedIn={false} />);
  await signIn();

  // The person hears what the system will ask before it asks. Declining changes nothing.
  fireEvent.click(await screen.findByTestId("signin-unlock-earlier-btn"));
  expect(await screen.findByTestId("earlier-sign-in-dialog")).toHaveTextContent("始终允许");
  expect(kinds(calls)).not.toContain("unlockEarlierSignIn");
  fireEvent.click(screen.getByTestId("earlier-sign-in-confirm"));
  expect(await screen.findByText(/没有读到这台电脑上原来的登录/)).toBeInTheDocument();

  // This computer is in the account, and leaves it only when the person says so.
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  expect(await screen.findByTestId("signin-leave-account-dialog")).toHaveTextContent("会话都留在这台电脑上");
  expect(kinds(calls)).not.toContain("leaveAccountForLocalUse");
  fireEvent.click(screen.getByTestId("signin-leave-account-confirm"));
  // The same question does not come again. The page says that it did not work.
  expect(await screen.findByText(/没能退出原来的账号/)).toBeInTheDocument();
  expect(screen.queryByTestId("signin-leave-account-dialog")).not.toBeInTheDocument();
  report({ leaveError: undefined });
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  fireEvent.click(await screen.findByTestId("signin-leave-account-confirm"));
  fireEvent.click(await screen.findByTestId("agent-setup-start"));

  // From there the sign-in can still be finished with the earlier keys.
  report({ unlockError: undefined });
  fireEvent.click(await screen.findByText("正在等你的其他设备上线"));
  fireEvent.click(screen.getByTestId("account-handover-unlock"));
  fireEvent.click(await screen.findByTestId("earlier-sign-in-confirm"));
  await waitFor(() => expect(bridge.accountId).toBe("acc_first"));
  await waitFor(() => expect(screen.queryByTestId("account-handover-dialog")).not.toBeInTheDocument());
  bridge.close();
});

it("finishes a sign-in by itself beside the local workspace, without asking for anything", async () => {
  const { bridge, calls, report } = firstRunBridge({ signsIn: "needs_keys" });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<App initialSource={bridge} initialSignedIn={false} />);
  await signIn();
  await screen.findByTestId("agent-setup-page");
  expect(screen.queryByTestId("signin-screen")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("agent-setup-start"));

  // None of the account's devices is there: it says so, and this computer stays usable.
  fireEvent.click(await screen.findByText("正在等你的其他设备上线"));
  const dialog = screen.getByTestId("account-handover-dialog");
  expect(dialog).toHaveTextContent("只在这台电脑上");
  expect(dialog.textContent).not.toMatch(/批准|授权|数字|\d{6}/);
  expect(kinds(calls)).not.toContain("startDevicePairing");
  fireEvent.click(screen.getByLabelText("关闭"));

  report({ sponsor: true });
  await act(() => vi.advanceTimersByTimeAsync(HANDOVER_POLL_MS));
  await waitFor(() => expect(kinds(calls)).toContain("startDevicePairing"));
  expect(document.body.textContent).not.toContain("654321");

  // A device with an earlier version still asks its person, so this one says where to agree and to what.
  act(() => report({ pending: { ...bridge.pendingAccount()!, joining: true, code: "654321" } }));
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(document.body.textContent).not.toContain("654321");
  fireEvent.click(screen.getByText("正在完成登录…"));
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(screen.getByTestId("handover-code")).toHaveTextContent("654321");
  fireEvent.click(screen.getByLabelText("关闭"));

  // The device went away in the middle: the next try comes without a click.
  act(() => report({ pending: { ...bridge.pendingAccount()!, joining: false } }));
  await screen.findByText("还没连上你的账号，会自动再试");
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  await waitFor(() => expect(kinds(calls).filter(kind => kind === "startDevicePairing")).toHaveLength(2));

  // The keys came and could not be stored: another try can't help, and it says what can.
  const pending = bridge.pendingAccount()!;
  act(() => report({ pending: { ...pending, active: false, notSaved: true, joining: false } }));
  fireEvent.click(await screen.findByText("登录没有完成，请重新登录"));
  expect(screen.getByTestId("account-handover-expired")).toHaveTextContent("没能保存登录信息");
  expect(screen.getByTestId("account-handover-sign-in")).toBeEnabled();
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(kinds(calls).filter(kind => kind === "startDevicePairing")).toHaveLength(2);
  fireEvent.click(screen.getByLabelText("关闭"));
  act(() => report({ pending }));

  act(() =>
    report({
      auth: { kind: "signed_in", accountId: "acc_first", deviceId: "dev_client", email: "user@example.test" },
      pending: null,
      machine: false,
      offer: "ask",
    }),
  );
  expect(await screen.findByTestId("local-machine-modal")).toHaveTextContent("读取本机智能体的用量");
  expect(screen.queryByText("正在等你的其他设备上线")).not.toBeInTheDocument();
  bridge.close();
});

it("asks once before this computer moves to the account signed in to", async () => {
  const { bridge, calls, report } = firstRunBridge();
  report({
    auth: { kind: "signed_in", accountId: "acc_first", deviceId: "dev_client", email: "user@example.test" },
    setupDone: true,
    offer: "otherAccount",
  });
  render(<App initialSource={bridge} initialSignedIn />);
  const modal = await screen.findByTestId("local-machine-modal");
  expect(modal).toHaveTextContent("另一个账号");
  expect(kinds(calls)).not.toContain("switchLocalMachineAccount");
  fireEvent.click(screen.getByTestId("local-machine-allow-btn"));
  await waitFor(() => expect(kinds(calls)).toContain("switchLocalMachineAccount"));
  expect(kinds(calls)).not.toContain("answerLocalMachineOffer");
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
  fireEvent.click(screen.getByTestId("account-handover-sign-in"));
  expect(await screen.findByTestId("signin-email-input")).toBeInTheDocument();
  expect(screen.queryByTestId("signin-use-locally-btn")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("return-native-local-btn"));
  fireEvent.click(await screen.findByText(/请重新登录/));
  fireEvent.click(screen.getByTestId("account-handover-forget"));
  await waitFor(() => expect(screen.queryByText(/请重新登录/)).not.toBeInTheDocument());
  expect(kinds(calls)).toContain("forgetPendingAccount");
  bridge.close();
});

it("lets the person turn off reading the usage of one agent", async () => {
  const { bridge, calls } = firstRunBridge();
  render(<App initialSource={bridge} initialSignedIn={false} />);
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  fireEvent.click(await screen.findByTestId("agent-setup-start"));
  fireEvent.click(await screen.findByTestId("sidebar-settings-btn"));
  fireEvent.click(screen.getByTestId("settings-nav:usage-sources"));
  const codex = () => screen.getByTestId("settings-usage-consent-toggle:codex");
  const toggle = codex();
  expect(toggle).toHaveAttribute("aria-checked", "true");
  fireEvent.click(toggle);
  await waitFor(() => expect(codex()).toHaveAttribute("aria-checked", "false"));
  expect(calls.at(-1)).toMatchObject({
    kind: "changeMachine",
    machineId: NEW_MAC,
    command: { op: "machine_usage_consent_set", allowedRuntimes: ["claude", "agy"], ifRevision: 0 },
  });
  bridge.close();
});
