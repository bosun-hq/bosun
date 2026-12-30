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
