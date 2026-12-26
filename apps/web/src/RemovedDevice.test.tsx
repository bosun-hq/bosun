import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { leaveRefusedAccount, MemoryDeviceKeyStore, MemoryLocalStore } from "@bosun/client-core";
import { beforeEach, expect, it } from "vitest";
import { App } from "./App.tsx";
import { firstRunBridge, NEW_MAC } from "./test/first-run-bridge.ts";

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1280, writable: true, configurable: true });
});

const thread = (id: string) => ({ id, title: id, machineId: NEW_MAC, projectId: "prj", runtime: "codex", status: "idle", updatedAtMs: 1 });

function removedApp() {
  const app = firstRunBridge();
  app.report({
    auth: { kind: "signed_in", accountId: "acc_first", deviceId: "dev_client", email: "user@example.test" },
    machine: true, setupDone: true, threads: [thread("thr_a"), thread("thr_b")],
  });
  render(<App initialSource={app.bridge} initialSignedIn />);
  expect(screen.queryByTestId("signin-screen")).not.toBeInTheDocument();
  act(() => app.report({ refusal: "revoked" }));
  return app;
}

it("leads a desktop app that was removed to the sign-in page, and deletes its copies only when asked", async () => {
  const { bridge, calls } = removedApp();
  expect(await screen.findByTestId("signin-notice")).toHaveTextContent("这台设备已被移出账号");
  expect(await screen.findByTestId("signin-left-copies")).toHaveTextContent("2 个会话副本");

  fireEvent.click(screen.getByTestId("signin-delete-copies"));
  fireEvent.click(await screen.findByTestId("signin-copies-cancel"));
  expect(calls.map(c => c.kind)).not.toContain("deleteAccountCopies");

  fireEvent.click(screen.getByTestId("signin-delete-copies"));
  fireEvent.click(await screen.findByTestId("signin-copies-confirm"));
  await waitFor(() => expect(screen.queryByTestId("signin-left-copies")).not.toBeInTheDocument());
  expect(calls.map(c => c.kind)).toContain("deleteAccountCopies");
  expect(screen.getByTestId("signin-screen")).toBeInTheDocument();
  bridge.close();
});

it("moves the computer to another account after one confirmation", async () => {
  const { bridge, calls, report } = removedApp();
  await screen.findByTestId("signin-left-copies");
  act(() => report({ switching: { from: "user@example.test", to: "new@example.test", threads: 2 } }));
  const dialog = await screen.findByTestId("signin-switch-dialog");
  expect(dialog).toHaveTextContent("2 个会话副本会被删除");
  fireEvent.click(screen.getByTestId("signin-switch-confirm"));
  await waitFor(() => expect(screen.queryByTestId("signin-switch-dialog")).not.toBeInTheDocument());
  expect(calls.at(-1)).toMatchObject({ kind: "answerAccountSwitch", accept: true });
  bridge.close();
});

it("says that using this computer without the account deletes the copies", async () => {
  const { bridge, calls } = removedApp();
  await screen.findByTestId("signin-left-copies");
  fireEvent.click(screen.getByTestId("signin-use-locally-btn"));
  expect(calls.map(c => c.kind)).not.toContain("startLocalUse");
  fireEvent.click(await screen.findByTestId("signin-leave-confirm"));
  await waitFor(() => expect(calls.map(c => c.kind)).toContain("startLocalUse"));
  bridge.close();
});

it("offers a browser that was removed the same, also after it was closed", async () => {
  const accountId = `acc_${"a".repeat(26)}`;
  const authStore = new MemoryLocalStore();
  const dataStore = new MemoryLocalStore();
  await dataStore.applyProjection({
    threads: [{ id: "thr_a", machineId: "dev_1", projectId: "prj_1", header: { title: "A" }, unread: 0, pinned: false, archived: false }],
  });
  await leaveRefusedAccount(authStore, accountId, "这台设备已从账号中移除。");
  render(<App authServices={{ authStore, keyStore: new MemoryDeviceKeyStore(), resolveAccountStore: () => dataStore, fetchImpl: async () => new Response("{}") }} />);

  expect(await screen.findByTestId("signin-left-copies")).toHaveTextContent("这个浏览器上还留着这个账号的 1 个会话副本");
  expect(await screen.findByText("这台设备已从账号中移除。")).toBeInTheDocument();
  expect(await dataStore.listThreads()).toHaveLength(1);
  fireEvent.click(screen.getByTestId("signin-delete-copies"));
  fireEvent.click(await screen.findByTestId("signin-copies-confirm"));
  await waitFor(() => expect(screen.queryByTestId("signin-left-copies")).not.toBeInTheDocument());
  expect(await dataStore.listThreads()).toEqual([]);
});
