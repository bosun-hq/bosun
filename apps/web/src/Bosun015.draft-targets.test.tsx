// Run in apps/web/src with the demo source. No real accounts or model requests.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type Machine } from "@bosun/client-core";
import { App } from "./App.tsx";
import { clearDrafts } from "./state/drafts.ts";

const mac = "dev_macbook_pro";
const project = "project-row:remote:github.com/bosun-hq/bosun";
const other = "thread-row:thr_kv_cache";
const text = "only for this draft";
const click = (id: string) => { fireEvent.click(screen.getByTestId(id)); };
const input = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
const type = (value = text) => fireEvent.change(input(), { target: { value } });
const attach = () => {
  fireEvent.paste(input(), { clipboardData: {
    files: [new File(["fixture"], "private-draft.txt", { type: "text/plain" })], getData: () => "",
  } });
  expect(screen.getByTestId("attachment-chip:private-draft.txt")).toBeInTheDocument();
};
const start = () => click("new-thread-btn");
const onApp = () => render(<App initialSource={demo} />);
const intercept = () => vi.spyOn(demo, "createThread").mockImplementation(() => new Promise<string>(() => {}));
const fromMac = () => {
  onApp();
  click(project);
  start();
  expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("bosun");
  expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("MacBook Pro");
};
const scratch = () => {
  click("new-thread-project-btn");
  click("project:none");
  expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("临时对话");
};
const readOnly = () => {
  click("mode-trigger");
  click("mode-option:read_only");
  expect(screen.getByTestId("mode-trigger")).toHaveTextContent("只读");
};

let demo: DemoDataSource;
beforeEach(() => {
  window.innerWidth = 1440;
  localStorage.clear();
  sessionStorage.clear();
  demo = new DemoDataSource();
});
afterEach(() => {
  cleanup();
  clearDrafts();
  vi.restoreAllMocks();
  demo.close();
});

it.each(["text", "file", "both"])("does not carry a Mac project draft into a different machine and project: %s", async kind => {
  const create = intercept();
  fromMac();
  if (kind !== "file") type();
  if (kind !== "text") attach();
  click(other);
  expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_kv_cache");
  start();
  expect(create).not.toHaveBeenCalled();
  await act(async () => click("send-btn"));
  const sentElsewhere = create.mock.calls.map(([x]) => [kind, x.machineId, x.projectId, x.text, x.attachments?.length])
    .filter(([, machine, repo]) => machine !== mac || repo !== "prj_bosun");
  expect(sentElsewhere).toEqual([]);
});

it.each(["settings", "reopen", "reload"])("retains scratch and explicit read-only choice across %s", async kind => {
  const create = intercept();
  fromMac();
  scratch();
  readOnly();
  type();
  if (kind === "settings") {
    click("sidebar-settings-btn");
    click("chat-settings-close");
  } else if (kind === "reopen") {
    click(project);
    start();
  } else {
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    cleanup();
    onApp();
    if (!screen.queryByTestId("new-thread-screen")) start();
  }
  await waitFor(() => expect(input()).toHaveValue(text));
  await act(async () => click("send-btn"));
  const calls = create.mock.calls.map(([x]) => [kind, x.machineId, x.workspaceMode, x.projectId, x.permissionMode, x.text]);
  if (!calls.length) expect(screen.getByTestId("send-btn")).toBeDisabled();
  else expect(calls).toEqual([[kind, mac, "scratch", undefined, "read_only", text]]);
});

it("keeps each existing conversation's draft and attachments separate", () => {
  onApp();
  click(other);
  type();
  attach();
  click(project);
  expect(input()).toHaveValue("");
  expect(screen.queryByTestId("attachment-chip:private-draft.txt")).toBeNull();
  click(other);
  expect(input()).toHaveValue(text);
  expect(screen.getByTestId("attachment-chip:private-draft.txt")).toBeInTheDocument();
});

it("keeps the project main chat draft separate from another project", () => {
  onApp();
  click("project-row:project:inference-engine");
  type();
  click(project);
  expect(input()).toHaveValue("");
  click("project-row:project:inference-engine");
  expect(input()).toHaveValue(text);
});

it("does not remember a refused change of runtime for the next draft", async () => {
  const change = vi.spyOn(demo, "setThreadModel").mockRejectedValue(new Error("refused"));
  const create = intercept();
  localStorage.setItem("bosun.web.last-model.v1", JSON.stringify({runtimeId:"codex",model:"gpt-5.4"}));
  onApp();
  click(other);
  click("model-trigger");
  click("model-runtime:claude");
  click("model-option:claude-sonnet-4-6");
  await act(async () => click("model-switch-confirm"));
  expect(change).toHaveBeenCalledTimes(1);
  expect(demo.thread("thr_kv_cache")!.summary.location.runtimeId).toBe("codex");
  if (screen.queryByTestId("model-switch-cancel")) click("model-switch-cancel");
  start();
  type();
  await act(async () => click("send-btn"));
  expect(create.mock.calls.map(([x]) => [x.runtimeId, x.model])).toEqual([["codex","gpt-5.4"]]);
});

function oneScratchMac(withHistory = false) {
  const base = demo.machines().find(m => m.id === mac)!;
  const now: Machine = { ...base, projects: [], disabledRuntimes: ["claude"] };
  const roster = withHistory ? [{ ...base, id: "dev_previous", online: false, projects: [] }, now] : [now];
  vi.spyOn(demo, "machines").mockReturnValue(roster);
  vi.spyOn(demo, "threads").mockReturnValue([]);
  onApp();
  start();
  expect(screen.getByTestId("model-trigger")).toHaveTextContent("GPT");
}
it.each(["baseline", "settings", "history", "approval", "globalReadOnly"])(
  "retains an explicit permission in a temporary conversation without any repository: %s", async kind => {
    const create = intercept();
    if (kind === "globalReadOnly") localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({defaultMode:"read_only"}));
    oneScratchMac(kind === "history");
    const mode = kind === "approval" ? "approval_required" : "read_only";
    click("mode-trigger");
    click("mode-option:" + mode);
    expect(screen.getByTestId("mode-trigger")).toHaveTextContent(kind === "approval" ? "需确认" : "只读");
    type();
    if (kind !== "baseline") {
      click("sidebar-settings-btn");
      click("chat-settings-close");
    }
    expect(input()).toHaveValue(text);
    expect(create).not.toHaveBeenCalled();
    await act(async () => click("send-btn"));
    expect(create.mock.calls.map(([x]) => [kind, x.machineId, x.workspaceMode, x.runtimeId, x.permissionMode])).toEqual(
      [[kind, mac, "scratch", "codex", mode]]);
  },
);

it("keeps a project-free, read-only target without leaving the new thread page", async () => {
  const create = intercept();
  fromMac();
  scratch();
  readOnly();
  type();
  await act(async () => click("send-btn"));
  expect(create.mock.calls[0]![0]).toMatchObject({ machineId: mac, workspaceMode: "scratch", permissionMode: "read_only" });
  expect(create.mock.calls[0]![0].projectId).toBeUndefined();
});

it("does not replace the attempted destination after model change was refused in an existing conversation", async () => {
  vi.spyOn(demo, "setThreadModel").mockRejectedValue(new Error("refused"));
  const send = vi.spyOn(demo, "sendMessage").mockResolvedValue(undefined);
  onApp();
  click(other);
  click("model-trigger");
  click("model-runtime:claude");
  click("model-option:claude-sonnet-4-6");
  await act(async () => click("model-switch-confirm"));
  if (screen.queryByTestId("model-switch-cancel")) click("model-switch-cancel");
  expect(screen.getByTestId("model-trigger")).toHaveTextContent("GPT-5.4");
  type();
  await act(async () => click("send-btn"));
  expect(send).toHaveBeenCalledWith("thr_kv_cache", text, [], undefined, expect.any(Function));
  expect(demo.thread("thr_kv_cache")!.summary.location.runtimeId).toBe("codex");
});

it("does not silently replace an explicitly selected machine when returning from settings", async () => {
  const create = intercept();
  const base = demo.machines().find(m => m.id === mac)!;
  const otherMac = { ...base, id: "dev_secondary", name: "Second Mac", projects: [] };
  vi.spyOn(demo, "machines").mockReturnValue([{ ...base, projects: [] }, otherMac]);
  vi.spyOn(demo, "threads").mockReturnValue([]);
  onApp();
  start();
  click("new-thread-machine-btn");
  fireEvent.click(screen.getByRole("button", { name: /Second Mac/ }));
  expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("Second Mac");
  type();
  click("sidebar-settings-btn");
  click("chat-settings-close");
  expect(input()).toHaveValue(text);
  expect(create).not.toHaveBeenCalled();
  await act(async () => click("send-btn"));
  expect(create.mock.calls.map(([x]) => x.machineId)).toEqual(["dev_secondary"]);
});

it("does not restore a failed Mac request into a newer draft on another machine", async () => {
  let fail!: (reason: Error) => void;
  const pending = new Promise<string>((_, reject) => { fail = reject; });
  const create = vi.spyOn(demo, "createThread").mockReturnValueOnce(pending);
  fromMac();
  type("first request");
  attach();
  await act(async () => click("send-btn"));
  expect(create).toHaveBeenCalledTimes(1);
  click(other);
  start();
  expect(input()).toHaveValue("");
  expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent("gpu-box-01");
  type("second draft");
  await act(async () => { fail(new Error("offline")); });
  expect([input().value, Boolean(screen.queryByTestId("attachment-chip:private-draft.txt"))]).toEqual(["second draft", false]);
});

it("does not lose the newer draft when sending fails after reopening the same existing thread", async () => {
  let fail!: (reason: Error) => void;
  const pending = new Promise<void>((_, reject) => { fail = reject; });
  const send = vi.spyOn(demo, "sendMessage").mockReturnValueOnce(pending);
  onApp();
  click(other);
  type("first request");
  await act(async () => click("send-btn"));
  expect(send).toHaveBeenCalledTimes(1);
  click(project);
  click(other);
  expect(input()).toHaveValue("");
  type("second draft");
  await act(async () => { fail(new Error("offline")); });
  expect(input().value).toContain("second draft");
});

it("keeps both texts on a late failure without leaving the existing conversation", async () => {
  let fail!: (reason: Error) => void;
  const pending = new Promise<void>((_, reject) => { fail = reject; });
  const send = vi.spyOn(demo, "sendMessage").mockReturnValueOnce(pending);
  onApp();
  click(other);
  type("first request");
  await act(async () => click("send-btn"));
  expect(send).toHaveBeenCalledTimes(1);
  type("second draft");
  await act(async () => { fail(new Error("offline")); });
  expect(input().value).toContain("first request");
  expect(input().value).toContain("second draft");
});

it("does not navigate away from a different chat when creation succeeds late", async () => {
  let done!: (id: string) => void;
  const pending = new Promise<string>(resolve => { done = resolve; });
  const create = vi.spyOn(demo, "createThread").mockReturnValueOnce(pending);
  fromMac();
  type("first request");
  await act(async () => click("send-btn"));
  expect(create).toHaveBeenCalledTimes(1);
  const initial = create.mock.calls[0]![0];
  click(other);
  expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_kv_cache");
  type("second draft");
  await act(async () => {
    const id = await DemoDataSource.prototype.createThread.call(demo, { ...initial, text: "", title: "Delayed result" });
    done(id);
  });
  expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_kv_cache");
  expect(input()).toHaveValue("second draft");
});
