import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildModelChoice, DemoDataSource, runtimeCatalogs, type ModelChoice, type RuntimeId } from "@bosun/client-core";
import { ModelPicker } from "./ModelPicker.tsx";

afterEach(cleanup);

type Model = { id: string; label: string; default?: boolean; efforts?: string[]; defaultEffort?: string; noEfforts?: boolean };
const ALL = ["low", "medium", "high", "xhigh", "max"];
const NAMES = { agy: "Antigravity", claude: "Claude Code", codex: "Codex" } as const;

function machineWith(id: keyof typeof NAMES, models: Model[], online = true) {
  const demo = new DemoDataSource();
  const base = demo.machines().find(m => m.online && m.runtimes.some(r => r.id === id))!;
  demo.close();
  return { ...base, online, runtimes: base.runtimes.map(r => (r.id === id ? { ...r, models } : r)) } as unknown as typeof base;
}

function open(width: number, id: keyof typeof NAMES, models: Model[], value: Partial<ModelChoice>, more: { online?: boolean; onRecheck?: () => Promise<void> } = {}) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  const onSelect = vi.fn();
  const picker = (list: Model[], now: Partial<ModelChoice>) => (
    <ModelPicker machine={machineWith(id, list, more.online ?? true)} value={{ runtimeId: id as RuntimeId, runtime: NAMES[id], ...now }} inThread onSelect={onSelect} onRecheck={more.onRecheck} />
  );
  const view = render(picker(models, value));
  fireEvent.click(screen.getByTestId("model-trigger"));
  return { onSelect, update: (list: Model[], now: Partial<ModelChoice>) => view.rerender(picker(list, now)) };
}
const slider = () => screen.queryByRole("slider", { name: "思考强度" });

const NEON: Model = { id: "neon", label: "Neon", default: true, efforts: ALL.slice(0, 4), defaultEffort: "high" };
const CARBON: Model = { id: "carbon", label: "Carbon", efforts: ALL.slice(0, 3) };

describe.each([390, 1280])("the levels of an Antigravity model at %ipx", width => {
  it("are asked for again while they are unread, and never said to be missing", async () => {
    let answer = () => {};
    const onRecheck = vi.fn(() => new Promise<void>(resolve => { answer = resolve; }));
    const { update } = open(width, "agy", [NEON, { id: "carbon", label: "Carbon" }], { model: "carbon" }, { onRecheck });
    expect(screen.getByTestId("model-effort-unread")).toHaveTextContent("还不知道 Carbon 有哪些思考强度");
    expect(screen.queryByTestId("model-no-effort")).toBeNull();
    fireEvent.click(screen.getByTestId("model-effort-retry"));
    expect(screen.getByTestId("model-effort-unread")).toHaveTextContent("正在读取");
    answer();
    await waitFor(() => expect(screen.getByTestId("model-effort-unread")).toHaveTextContent("还没有读到"));
    update([NEON, CARBON], { model: "carbon" });
    expect(slider()).toHaveAttribute("aria-valuetext", "默认");
  });

  it("are the model's own", () => {
    const { onSelect } = open(width, "agy", [NEON, CARBON], { model: "carbon" });
    expect(screen.getAllByTestId(/^model-effort:/).map(level => level.textContent)).toEqual(["低", "中", "高"]);
    fireEvent.keyDown(slider()!, { key: "End" });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ model: "carbon", effort: "high" }));
  });

  it("are said to be missing only when Antigravity said so", () => {
    open(width, "agy", [NEON, { id: "conductor", label: "Conductor", noEfforts: true }], { model: "conductor" });
    expect(screen.getByTestId("model-no-effort")).toHaveTextContent("Conductor 没有思考强度可调");
  });

  it("of an Orchestrator belong to two other models, which Antigravity keeps to itself", () => {
    open(width, "agy", [NEON, { id: "gemini-pro-orchestrator", label: "Orchestrator", noEfforts: true }], { model: "gemini-pro-orchestrator" });
    expect(screen.getByTestId("model-orchestrator")).toHaveTextContent("请在那台机器的 agy 里用 /model 设置");
    expect(slider()).toBeNull();
  });
});

it("cannot read levels from a machine that is offline", () => {
  open(1280, "agy", [NEON, { id: "carbon", label: "Carbon" }], { model: "carbon" }, { online: false, onRecheck: async () => {} });
  expect(screen.getByTestId("model-effort-unread")).toHaveTextContent("机器离线");
  expect(screen.getByTestId("model-effort-retry")).toBeDisabled();
});

describe("switching the model", () => {
  const models = [{ id: "opus", label: "Opus", default: true, efforts: ALL }, { id: "sonnet", label: "Sonnet", efforts: ALL }];

  it("picks no level that nobody picked", () => {
    const { onSelect } = open(1280, "claude", models, { model: "opus" });
    expect(slider()).toHaveAttribute("aria-valuetext", "默认");
    expect(screen.queryByTestId("model-effort:low")).not.toHaveClass("bosun-think__name--on");
    fireEvent.click(screen.getByTestId("model-option:sonnet"));
    expect(onSelect.mock.calls[0]![0]).toEqual({ runtimeId: "claude", runtime: "Claude Code", model: "sonnet" });
    // The same as for a new session.
    const catalog = runtimeCatalogs(machineWith("claude", models)).find(c => c.runtimeId === "claude")!;
    expect(buildModelChoice(catalog, "sonnet")).toEqual(onSelect.mock.calls[0]![0]);
  });

  it("keeps a level that was picked, where the next model has it", () => {
    const { onSelect } = open(1280, "claude", models, { model: "opus", effort: "xhigh" });
    fireEvent.click(screen.getByTestId("model-option:sonnet"));
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ model: "sonnet", effort: "xhigh" });
    expect(screen.queryByTestId("model-effort-dropped")).toBeNull();
  });

  it("does not take a model's own default for a picked level", () => {
    const haiku = { id: "haiku", label: "Haiku", default: true, noEfforts: true };
    const { onSelect, update } = open(1280, "agy", [haiku, NEON, CARBON].map((m, i) => ({ ...m, default: i === 0 })), { model: "haiku" });
    const list = [haiku, { ...NEON, default: false }, CARBON];
    fireEvent.click(screen.getByTestId("model-option:neon"));
    const neon = onSelect.mock.calls[0]![0];
    expect(neon).toEqual({ runtimeId: "agy", runtime: "Antigravity", model: "neon" });
    update(list, neon);
    // Its default is in sight, and said to be one.
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
    expect(screen.getByText("没有选过，这是模型的默认强度")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("model-option:carbon"));
    const carbon = onSelect.mock.calls[1]![0];
    expect(carbon).toEqual({ runtimeId: "agy", runtime: "Antigravity", model: "carbon" });
    update(list, carbon);
    expect(slider()).toHaveAttribute("aria-valuetext", "默认");
    expect(screen.queryByTestId("model-effort-dropped")).toBeNull();
  });

  it("takes the default along once it was picked", () => {
    const { onSelect, update } = open(1280, "agy", [NEON, CARBON], { model: "neon" });
    slider()!.focus();
    fireEvent.keyDown(slider()!, { key: "ArrowRight" });
    update([NEON, CARBON], onSelect.mock.calls[0]![0]);
    fireEvent.keyDown(slider()!, { key: "ArrowLeft" });
    expect(onSelect.mock.calls[1]![0]).toMatchObject({ model: "neon", effort: "high" });
    update([NEON, CARBON], onSelect.mock.calls[1]![0]);
    expect(screen.queryByText("没有选过，这是模型的默认强度")).toBeNull();
    fireEvent.click(screen.getByTestId("model-option:carbon"));
    expect(onSelect.mock.calls[2]![0]).toMatchObject({ model: "carbon", effort: "high" });
  });

  it("tells when the next model lacks the picked level", () => {
    const { onSelect, update } = open(1280, "agy", [NEON, CARBON], { model: "neon", effort: "xhigh" });
    fireEvent.click(screen.getByTestId("model-option:carbon"));
    expect(onSelect.mock.calls[0]![0]).not.toHaveProperty("effort");
    update([NEON, CARBON], { model: "carbon" });
    expect(screen.getByTestId("model-effort-dropped")).toHaveTextContent("Carbon 没有「极高」，已改用它的默认强度");
  });

  it("starts Codex at medium as before", () => {
    const codex = [{ id: "a", label: "A", default: true, efforts: ALL, defaultEffort: "high" }];
    const catalog = runtimeCatalogs(machineWith("codex", codex)).find(c => c.runtimeId === "codex")!;
    expect(buildModelChoice(catalog, "a").effort).toBe("medium");
  });
});

describe.each([390, 1280])("another runtime of a session at %ipx", width => {
  const codex: Model[] = [{ id: "sol", label: "Sol", default: true, efforts: ALL.slice(0, 4), defaultEffort: "medium" }, { id: "luna", label: "Luna", efforts: ALL.slice(0, 3) }];
  const LITE: Model = { id: "lite", label: "Lite", noEfforts: true };
  const both = () => {
    const machine = machineWith("codex", codex);
    return { ...machine, runtimes: machine.runtimes.map(r => (r.id === "agy" ? { ...r, login: "logged_in", healthy: true, models: [NEON, CARBON, LITE] } : r)) } as typeof machine;
  };
  const SOL = { runtimeId: "codex", runtime: "Codex", model: "sol", effort: "medium" } as ModelChoice;
  const start = (more: { running?: boolean; inThread?: boolean; onSelect?: (choice: ModelChoice) => void | Promise<void> } = {}) => {
    localStorage.clear();
    Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
    const onSelect = vi.fn(more.onSelect ?? (async () => {}));
    const machine = both();
    const picker = (value: ModelChoice, running = more.running ?? false) =>
      <ModelPicker machine={machine} value={value} inThread={more.inThread ?? true} running={running} onSelect={onSelect} />;
    const view = render(picker(SOL));
    fireEvent.click(screen.getByTestId("model-trigger"));
    return { onSelect, update: (value: ModelChoice, running?: boolean) => view.rerender(picker(value, running)) };
  };
  const tab = (id: string) => fireEvent.click(screen.getByTestId(`model-runtime:${id}`));
  const pick = (id: string) => fireEvent.click(screen.getByTestId(`model-option:${id}`));
  const checked = () => screen.queryByRole("option", { selected: true })?.textContent ?? "";

  it("takes a model and its level in one go, and hands both on when it is confirmed", async () => {
    const { onSelect, update } = start();
    tab("agy");
    pick("carbon");
    expect(screen.getByTestId("model-list")).toBeInTheDocument();
    expect(checked()).toContain("Carbon");
    expect(screen.getAllByTestId(/^model-effort:/).map(level => level.textContent)).toEqual(["低", "中", "高"]);
    fireEvent.keyDown(slider()!, { key: "End" });
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
    // Nothing is changed before that, and the trigger says so.
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId("model-trigger")).toHaveTextContent("Sol");
    fireEvent.click(screen.getByTestId("model-switch-confirm"));
    const wanted = { runtimeId: "agy", runtime: "Antigravity", model: "carbon", effort: "high" } as ModelChoice;
    expect(onSelect.mock.calls).toEqual([[wanted]]);
    update(wanted);
    await waitFor(() => expect(screen.queryByTestId("model-switch-confirm")).toBeNull());
    fireEvent.click(screen.getByTestId("model-trigger"));
    expect(checked()).toContain("Carbon");
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
    // Back to Codex with what it ran with.
    tab("codex");
    expect(checked()).toContain("Sol");
    expect(slider()).toHaveAttribute("aria-valuetext", "中");
    fireEvent.click(screen.getByTestId("model-switch-confirm"));
    expect(onSelect).toHaveBeenLastCalledWith(SOL);
  });

  it("offers no level for a model that has none, and never asks to pick a model first", () => {
    start();
    tab("agy");
    expect(checked()).toContain("Neon");
    expect(slider()).not.toBeNull();
    pick("lite");
    expect(slider()).toBeNull();
    expect(screen.getByTestId("model-no-effort")).toHaveTextContent("Lite 没有思考强度可调");
    pick("neon");
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
  });

  it("keeps an unconfirmed pick in sight after it was closed, until it is cancelled", () => {
    const { onSelect } = start();
    tab("agy");
    pick("carbon");
    if (width < 600) fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    else fireEvent.mouseDown(document.body);
    expect(screen.getByTestId("model-trigger")).toHaveTextContent("Sol 中待确认");
    fireEvent.click(screen.getByTestId("model-trigger"));
    expect(checked()).toContain("Carbon");
    fireEvent.click(screen.getByTestId("model-switch-cancel"));
    expect(checked()).toContain("Sol");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("waits for the end of a running turn, and says so", () => {
    const { onSelect, update } = start({ running: true });
    tab("agy");
    pick("carbon");
    expect(screen.getByTestId("model-switch")).toHaveTextContent("这一轮结束后才能换到 Antigravity");
    expect(screen.getByTestId("model-switch-confirm")).toBeDisabled();
    update(SOL, false);
    fireEvent.click(screen.getByTestId("model-switch-confirm"));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("tells why the machine refused, and keeps the pick", async () => {
    start({ onSelect: () => Promise.reject(Object.assign(new Error("no"), { code: "busy" })) });
    tab("agy");
    pick("carbon");
    fireEvent.click(screen.getByTestId("model-switch-confirm"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("还没有处理完，结束后再换到 Antigravity"));
    expect(checked()).toContain("Carbon");
    expect(screen.getByTestId("model-switch-confirm")).toBeEnabled();
  });

  it("applies the last of several quick picks, also when the first one fails or its report comes late", async () => {
    const answers: { resolve: () => void; reject: (cause: Error) => void }[] = [];
    const { onSelect, update } = start({ onSelect: () => new Promise<void>((resolve, reject) => answers.push({ resolve, reject })) });
    pick("luna");
    pick("sol");
    pick("luna");
    fireEvent.keyDown(slider()!, { key: "End" });
    expect(onSelect).toHaveBeenCalledTimes(1);
    answers[0]!.reject(new Error("lost"));
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(2));
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ model: "luna", effort: "high" }));
    // An older state of the thread arrives in between.
    update({ ...SOL, effort: "low" });
    expect(checked()).toContain("Luna");
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
    answers[1]!.resolve();
    update({ ...SOL, model: "luna", effort: "high" });
    await waitFor(() => expect(checked()).toContain("Luna"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a pick for another runtime while an earlier change is still being saved", async () => {
    let saved = () => {};
    const { onSelect } = start({ onSelect: () => new Promise<void>(resolve => { saved = resolve; }) });
    pick("luna");
    tab("agy");
    pick("neon");
    pick("carbon");
    expect(checked()).toContain("Carbon");
    saved();
    await waitFor(() => expect(screen.getByTestId("model-switch-confirm")).toBeEnabled());
    expect(checked()).toContain("Carbon");
    fireEvent.click(screen.getByTestId("model-switch-confirm"));
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ runtimeId: "agy", model: "carbon" }));
    expect(screen.getByTestId("model-switch-confirm")).toHaveTextContent("切换中…");
    expect(screen.getByTestId("model-option:neon")).toBeDisabled();
  });

  it("is taken at once in a new session, with a level picked right after it", async () => {
    const answers: (() => void)[] = [];
    const { onSelect, update } = start({ inThread: false, onSelect: () => new Promise<void>(resolve => answers.push(resolve)) });
    tab("agy");
    pick("carbon");
    fireEvent.keyDown(slider()!, { key: "End" });
    // The new runtime is reported before the answer to the change.
    update({ runtimeId: "agy", runtime: "Antigravity", model: "carbon" });
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
    answers[0]!();
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(2));
    expect(onSelect).toHaveBeenLastCalledWith({ runtimeId: "agy", runtime: "Antigravity", model: "carbon", effort: "high" });
  });
});

it("names a model that left the list instead of asking for one", () => {
  open(1280, "agy", [NEON, CARBON], { model: "gone" });
  expect(screen.getByTestId("model-no-effort")).toHaveTextContent("gone 不在这台机器的模型列表里");
  expect(screen.queryByRole("option", { selected: true })).toBeNull();
});
