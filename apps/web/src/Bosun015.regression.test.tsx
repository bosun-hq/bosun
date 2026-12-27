// Copy to apps/web/src/. Only a simulated machine list and an in-memory draft are used.
import { DemoDataSource, type Machine, type ThreadSummary, type DataEvent } from "@bosun/client-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { machinesInUse } from "./state/machine-roster.ts";
import { MachineOfflineNotice } from "./components/MachineOfflineNotice.tsx";
import { App } from "./App.tsx";

const old = "dev_old_b6ou", live = "dev_new_wsll";
const host = "same-mac.local";
const click = (id: string) => { fireEvent.click(screen.getByTestId(id)); };
const openSettings = () => { click("sidebar-settings-btn"); click("settings-nav:runtimes"); };
const tab = (suffix: string) => screen.getByRole("tab", { name: new RegExp(suffix) });
const typeDraft = () => fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "test draft" } });
let source: DemoDataSource;
beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1280, writable: true, configurable: true });
  localStorage.clear();
  source = new DemoDataSource();
});
afterEach(() => { cleanup(); source.close(); vi.restoreAllMocks(); });

function mount(claudeEnabled = false, single = false, initial: {
  older?: Partial<Machine>; current?: Partial<Machine>; delayHistory?: boolean;
} = {}) {
  const mac = source.machines().find(m => m.id === "dev_macbook_pro")!;
  const common = { ...mac, name: host, isLocal: false, projects: [], presenceUnknown: false,
    runtimes: mac.runtimes.filter(rt => ["claude", "codex", "agy"].includes(rt.id)) };
  const disconnected: Machine = { ...common, id: old, online: false, disabledRuntimes: [], ...initial.older };
  const connected: Machine = { ...common, id: live, online: true, disabledRuntimes: claudeEnabled ? [] : ["claude"], ...initial.current };
  const roster = (current: Machine) => single ? [current] : [disconnected, current];
  let machines = roster(connected);
  const seed = source.threads().find(t => !t.parentThreadId && !t.role && !t.homeThreadId && !t.archived)!;
  const scratch = (id: string, machineId: string, title: string): ThreadSummary => ({
    ...seed, id, title, pinned: false,
    location: { ...seed.location, machineId, machineName: host, project: "临时会话", workspaceMode: "scratch" },
  });
  const threads = [scratch("t0", live, "Current"), scratch("t1", old, "Earlier A"), scratch("t2", old, "Earlier B")];
  const listeners = new Set<(event: DataEvent) => void>();
  vi.spyOn(source, "subscribe").mockImplementation(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; });
  vi.spyOn(source, "machines").mockImplementation(() => machines);
  let shown = single || initial.delayHistory ? threads.slice(0, 1) : threads;
  vi.spyOn(source, "threads").mockImplementation(() => shown);
  const restoreHistory = () => act(() => {
    shown = threads;
    for (const notify of listeners) notify({ type: "threads" });
  });
  const refreshRuntimes = vi.fn(async (_machineId: string) => {});
  Object.assign(source, { refreshRuntimes });
  const set = vi.spyOn(source, "setRuntimeEnabled").mockResolvedValue(undefined);
  // Capture the requested destination before any backend, daemon or model could be invoked.
  const create = vi.spyOn(source, "createThread").mockImplementation(() => new Promise<string>(() => {}));
  const change = (patch: Partial<Machine>) => act(() => {
    machines = roster({ ...connected, ...patch });
    for (const notify of listeners) notify({ type: "machines" });
  });
  render(<App initialSource={source} />);
  return { refreshRuntimes, set, create, change, connected, restoreHistory };
}

it("opens runtime settings on the reachable Mac even when the offline one is listed first", () => {
  mount();
  openSettings();
  expect(tab("wsll")).toHaveAttribute("aria-selected", "true");
});

it("respects an explicit offline selection and checks runtime status only on the selected online Mac", async () => {
  const { refreshRuntimes, set } = mount();
  openSettings();
  fireEvent.click(tab("wsll"));
  fireEvent.click(tab("b6ou"));
  expect(screen.getByTestId("settings-refresh-runtimes")).toBeDisabled();
  expect(screen.getByTestId("settings-runtime:claude")).toHaveTextContent("机器离线");
  expect(refreshRuntimes).not.toHaveBeenCalled();
  fireEvent.click(tab("wsll"));
  expect(screen.getByTestId("settings-runtimes-page")).toHaveTextContent("2 个已就绪");
  expect(screen.getByTestId("runtime-enabled:claude")).not.toBeChecked();
  await act(async () => click("settings-refresh-runtimes"));
  expect(refreshRuntimes.mock.calls).toEqual([[live]]);
  await act(async () => click("runtime-enabled:claude"));
  expect(set.mock.calls).toEqual([[live, "claude", true]]);
});

it("keeps three scratch threads in two machine-id groups", () => {
  mount();
  const current = within(screen.getByTestId("thread-group:scratch:" + live));
  const history = within(screen.getByTestId("thread-group:scratch:" + old));
  expect(current.getByText("Current")).toBeInTheDocument();
  expect(current.queryAllByText(/^Earlier/)).toHaveLength(0);
  expect(history.getAllByText(/^Earlier/)).toHaveLength(2);
  expect(history.queryByText("Current")).toBeNull();
});

it("disambiguates the sidebar group headings with the same suffixes as settings", () => {
  mount();
  const heading = (id: string) => screen.getByTestId("group:scratch:" + id).textContent;
  expect([heading(old), heading(live)]).toEqual([expect.stringContaining("(b6ou)"), expect.stringContaining("(wsll)")]);
});

function pick(runtime: string, model: string, write = true) {
  click("new-thread-btn");
  click("model-trigger");
  click("model-runtime:" + runtime);
  click("model-option:" + model);
  if (screen.queryByTestId("model-sheet")) click("model-trigger");
  if (write) typeDraft();
}
it.each([["codex", "gpt-5.4"], ["agy", "gemini-2.5-pro"], ["claude", "claude-sonnet-4-6"]] as const)(
  "targets the new machine and the exact runtime and model picked for %s", async (runtimeId, model) => {
    const { create } = mount(runtimeId === "claude");
    pick(runtimeId, model);
    click("send-btn");
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toMatchObject({ machineId: live, runtimeId, model, workspaceMode: "scratch" });
  },
);

it.each([
  ["claude", "claude-sonnet-4-6", false],
  ["codex", "gpt-5.4", false],
  ["agy", "gemini-2.5-pro", false],
  ["claude", "claude-sonnet-4-6", true],
] as const)("blocks the draft if %s (%s) is disabled during editing, single machine = %s", async (id, model, single) => {
  const { change, create } = mount(true, single);
  pick(id, model);
  const before = screen.getByTestId("model-trigger").textContent;
  expect(before).toContain({ claude: "Sonnet", agy: "Gemini", codex: "GPT" }[id]);
  expect(screen.getByTestId("send-btn")).toBeEnabled();
  change({ disabledRuntimes: [id] });
  expect(screen.getByTestId("composer-input")).toHaveValue("test draft");
  expect(create).not.toHaveBeenCalled();
  await act(async () => click("send-btn"));
  expect(create.mock.calls.map(([input]) => [input.machineId, input.runtimeId, input.model, input.text])).toEqual([]);
});

it.each(["logged_out", "offline"] as const)("blocks a Claude draft after %s", async kind => {
  const { change, create, connected } = mount(true);
  pick("claude", "claude-sonnet-4-6");
  expect(screen.getByTestId("send-btn")).toBeEnabled();
  if (kind === "offline") change({ online: false });
  else change({ runtimes: connected.runtimes.map(rt => rt.id === "claude" ? { ...rt, login: "logged_out" as const } : rt) });
  expect(screen.getByTestId("composer-input")).toHaveValue("test draft");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
  await act(async () => click("send-btn"));
  expect(create).not.toHaveBeenCalled();
});

// Model the two available agents in the observed configuration, with Claude already off.
it.each([["codex", "gpt-5.4"], ["agy", "gemini-2.5-pro"]] as const)(
  "does not pass the %s draft to the only remaining runtime when Claude is already off", async (id, model) => {
    const { change, create } = mount(false);
    pick(id, model);
    expect(screen.getByTestId("model-trigger")).toHaveTextContent(id === "codex" ? /GPT/ : /Gemini/);
    expect(screen.getByTestId("send-btn")).toBeEnabled();
    change({ disabledRuntimes: ["claude", id] });
    expect(screen.getByTestId("composer-input")).toHaveValue("test draft");
    expect(create).not.toHaveBeenCalled();
    await act(async () => click("send-btn"));
    expect(create.mock.calls.map(([input]) => [input.machineId, input.runtimeId, input.model, input.text])).toEqual([]);
  },
);

// Re-enrollment and delayed history. These are synthetic log-source identifiers.
const logs = (includeClaude = true): NonNullable<Machine["usage"]> => ({
  v: 1, accounts: [],
  sources: { codex: "logsrc_" + "a".repeat(26), ...(includeClaude ? { claude: "logsrc_" + "b".repeat(26) } : {}) },
});
const paired = () => mount(true, false, { older: { usage: logs() }, current: { usage: logs() } });
const activeIDs = () => machinesInUse(source).map(m => m.id);
const countButton = () => screen.getByTestId("sidebar-machines-btn");
const expectHistory = () => {
  expect(screen.getAllByText(/^Earlier [AB]$/)).toHaveLength(2);
  expect(source.threads().filter(t => t.title.startsWith("Earlier")).map(t => t.location.machineId)).toEqual([old, old]);
};

it("counts only the new Mac after a complete match and preserves old thread ownership", () => {
  paired();
  expect(activeIDs()).toEqual([live]);
  expect(countButton()).toHaveAccessibleName(/1 台在线，共 1 台/);
  expectHistory();
  openSettings();
  expect(screen.queryByTestId("runtime-machine")).toBeNull();
  expect(screen.getByTestId("settings-refresh-runtimes")).toBeEnabled();
});

it("does not present a superseded enrollment as a second offline machine beside historical threads", () => {
  paired();
  expect(activeIDs()).toEqual([live]);
  expectHistory();
  const headers = screen.getAllByTestId(/^group:scratch:/).map(h => h.textContent);
  expect(headers.filter(label => label?.includes(host) && label.includes("离线"))).toEqual([]);
});

it.each(["disabled", "offline", "unknown"] as const)(
  "keeps a previously confirmed replacement out of the active count when current status = %s", kind => {
    const { change } = paired();
    expect(countButton()).toHaveAccessibleName(/共 1 台/);
    if (kind === "disabled") change({ disabledRuntimes: ["claude"], usage: logs(false) });
    if (kind === "offline") change({ online: false });
    if (kind === "unknown") change({ online: false, presenceUnknown: true });
    expectHistory();
    expect(countButton()).toHaveAccessibleName(/共 1 台/);
  },
);

it("uses one machine after a full match, temporary disconnect, and reconnection", () => {
  const { change } = paired();
  change({ online: false });
  change({ online: true, usage: logs() });
  expect(activeIDs()).toEqual([live]);
  expectHistory();
});

it("does not retire a second, genuinely online machine even if names and sources coincide", () => {
  mount(true, false, { older: { online: true, usage: logs() }, current: { usage: logs() } });
  expect(activeIDs()).toEqual([old, live]);
  expect(countButton()).toHaveAccessibleName(/2 台在线，共 2 台/);
});

it("does not equate a first partial source match with proof of replacement", () => {
  mount(false, false, { older: { usage: logs() }, current: { usage: logs(false) } });
  expect(activeIDs()).toEqual([old, live]);
});

it("shows the two older threads arriving later without moving their writers or duplicating the current thread", () => {
  const { restoreHistory } = mount(false, false, { delayHistory: true });
  expect(screen.queryByText("Earlier A")).toBeNull();
  restoreHistory();
  expectHistory();
  expect(screen.getAllByText("Current")).toHaveLength(1);
});

it("opens the reachable Mac from the sidebar machine counter", () => {
  mount();
  click("sidebar-machines-btn");
  expect(screen.getByTestId("settings-machine-name")).toHaveTextContent("wsll");
});

it("prefers the reachable Mac if the first reported Mac still has unknown presence", () => {
  mount(false, false, { older: { online: true, presenceUnknown: true } });
  openSettings();
  expect(tab("wsll")).toHaveAttribute("aria-selected", "true");
});

it("does not reintroduce a manually retired machine while offline, and restores it on request", () => {
  mount();
  click("sidebar-machines-btn");
  click("settings-machine:" + old);
  click("settings-machine-retire");
  expect(activeIDs()).toEqual([live]);
  click("chat-settings-close");
  expectHistory();
  click("sidebar-machines-btn");
  click("settings-machine:" + old);
  click("settings-machine-restore");
  expect(activeIDs()).toEqual([old, live]);
});

// Other submission paths and changes to the machine inventory.
it.each(["enter", "todo", "attachment", "phone", "removed", "blocked", "modelGone"] as const)(
  "requires a new choice after the selected destination becomes unavailable (%s)", async kind => {
    if (kind === "phone") window.innerWidth = 390;
    const { change, create, connected } = mount(false);
    pick("codex", "gpt-5.4", kind !== "attachment");
    const input = screen.getByTestId("composer-input");
    if (kind === "attachment") {
      fireEvent.paste(input, { clipboardData: {
        files: [new File(["test"], "draft.txt", { type: "text/plain" })], getData: () => "",
      } });
      expect(screen.getByTestId("attachment-chip:draft.txt")).toBeInTheDocument();
    }
    expect(screen.getByTestId("model-trigger")).toHaveTextContent("GPT-5.4");
    expect(screen.getByTestId("send-btn")).toBeEnabled();
    if (kind === "todo") expect(screen.getByTestId("save-todo-thread")).toBeEnabled();
    if (kind === "removed") change({ runtimes: connected.runtimes.filter(rt => rt.id !== "codex") });
    else if (kind === "blocked") change({ blockedRuntimes: ["codex"] });
    else if (kind === "modelGone") change({ runtimes: connected.runtimes.map(rt => rt.id === "codex"
      ? { ...rt, models: [{ id: "only-other", label: "Other", default: true }] } : rt) });
    else change({ disabledRuntimes: ["claude", "codex"] });
    expect(create).not.toHaveBeenCalled();
    if (kind === "attachment") expect(screen.getByTestId("attachment-chip:draft.txt")).toBeInTheDocument();
    else expect(input).toHaveValue("test draft");
    await act(async () => {
      if (kind === "enter") fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      else if (kind === "todo") screen.queryByTestId("save-todo-thread")?.click();
      else click("send-btn");
    });
    expect(create.mock.calls.map(([x]) => [kind, x.machineId, x.runtimeId, x.model, x.text, x.attachments?.length])).toEqual([]);
  },
);

it("lets a restored runtime receive its own draft after a temporary loss", async () => {
  const { change, create } = mount(false);
  pick("codex", "gpt-5.4");
  change({ disabledRuntimes: ["claude", "codex"] });
  change({ disabledRuntimes: ["claude"] });
  expect(create).not.toHaveBeenCalled();
  await act(async () => click("send-btn"));
  expect(create.mock.calls[0]![0]).toMatchObject({ machineId: live, runtimeId: "codex", model: "gpt-5.4", text: "test draft" });
});

it("clears a stale sidebar filter when the matching replacement is confirmed later", async () => {
  const { change } = mount(true, false, { older: { usage: logs() } });
  click("sidebar-filter-options");
  click("sidebar-machine-choice:" + old);
  expect(screen.queryByText("Current")).toBeNull();
  expectHistory();
  change({ usage: logs() });
  expect(activeIDs()).toEqual([live]);
  await waitFor(() => expect(screen.queryByTestId("sidebar-active-machine-chip")?.textContent ?? "").toBe(""));
  expect(screen.getByText("Current")).toBeInTheDocument();
  expectHistory();
});

it("does not advertise a superseded writer as a machine that will return and process new messages", () => {
  paired();
  expect(activeIDs()).toEqual([live]);
  const original = source.threads().find(t => t.id === "t1")!;
  vi.spyOn(source, "thread").mockReturnValue({ summary: original, items: [], queued: [] });
  const notice = render(<MachineOfflineNotice source={source} threadId={original.id} onMove={() => {}} />);
  expect(notice.container.textContent).not.toContain("上线后处理");
});

it("does not claim verified online presence before the first roster has arrived", () => {
  mount(false, false, { older: { online: true, presenceUnknown: true } });
  expect(countButton()).toHaveAccessibleName(/1 台在线，共 2 台/);
});

it("never lets the draft default to an unconfirmed machine while another is reachable", async () => {
  const { create } = mount(false, false, { older: { online: true, presenceUnknown: true } });
  pick("codex", "gpt-5.4");
  await act(async () => click("send-btn"));
  expect(create.mock.calls.map(([x]) => x.machineId)).toEqual([live]);
});

it("keeps only the reachable machine in the filter after a complete match", () => {
  paired();
  click("sidebar-filter-options");
  expect(screen.queryByTestId("sidebar-machine-choice:" + old)).toBeNull();
  expect(screen.getByTestId("sidebar-machine-choice:" + live)).toBeInTheDocument();
});
