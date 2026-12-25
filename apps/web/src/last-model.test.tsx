import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, runtimeCatalogs } from "@bosun/client-core";
import { App } from "./App.tsx";
import { ModelPicker } from "./components/ModelPicker.tsx";

afterEach(cleanup);
import { rememberModel, startingModel } from "./state/last-model.ts";

describe("the model of a new Thread", () => {
  beforeEach(() => window.localStorage.clear());

  it("is the one used last, also after a reload", async () => {
    Object.defineProperty(window, "innerWidth", { value: 390, writable: true, configurable: true });
    const demo = new DemoDataSource();
    const app = render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    const before = screen.getByTestId("model-trigger").textContent;
    fireEvent.click(screen.getByTestId("model-trigger"));
    fireEvent.click(within(screen.getByTestId("model-sheet-runtimes")).getByRole("tab", { name: "Codex" }));
    fireEvent.click(within(screen.getByTestId("model-sheet")).getAllByTestId(/^model-option:/).at(-1)!);
    const picked = screen.getByTestId("model-trigger").textContent;
    expect(picked).not.toBe(before);
    app.unmount();

    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(screen.getByTestId("model-trigger").textContent).toBe(picked);
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "Goes to Codex" } });
    fireEvent.click(screen.getByTestId("send-btn"));
    await waitFor(() => expect(demo.threads().find(t => t.title.includes("Goes to Codex"))?.location.runtimeId).toBe("codex"));
    demo.close();
  });

  it("falls back to what the machine has", () => {
    const demo = new DemoDataSource();
    const catalogs = demo.machines().map(m => runtimeCatalogs(m)).find(c => c.length > 1)!;
    const second = catalogs[1]!;
    rememberModel({ runtimeId: second.runtimeId, runtime: second.runtime, model: "gone-model", effort: "high" });
    expect(startingModel(catalogs)).toMatchObject({ runtimeId: second.runtimeId, model: second.defaultModel ?? second.models[0]!.id });
    expect(startingModel([catalogs[0]!])?.runtimeId).toBe(catalogs[0]!.runtimeId);
    window.localStorage.setItem("bosun.web.last-model.v1", "{broken");
    expect(startingModel(catalogs)?.runtimeId).toBe(catalogs[0]!.runtimeId);
    demo.close();
  });
});

describe("the model menu of a session", () => {
  const open = (width: number, model?: string) => {
    Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
    const demo = new DemoDataSource();
    const machine = demo.machines().find(m => m.online)!;
    const onSelect = vi.fn();
    render(<ModelPicker machine={machine} value={{ runtimeId: "claude", runtime: "Claude Code", ...(model ? { model } : {}) }} inThread onSelect={onSelect} />);
    fireEvent.click(screen.getByTestId("model-trigger"));
    demo.close();
    return { onSelect, catalog: runtimeCatalogs(machine).find(c => c.runtimeId === "claude")! };
  };

  it("shows the default model and its thinking levels when the session names no model", () => {
    const { onSelect, catalog } = open(1200);
    expect(screen.getByTestId(`model-option:${catalog.defaultModel}`)).toHaveAttribute("aria-selected", "true");
    const level = screen.getByRole("slider", { name: "思考强度" });
    expect(level).toHaveAttribute("aria-valuetext", "中");
    fireEvent.keyDown(level, { key: "End" });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ model: catalog.defaultModel, effort: "high" }));
  });

  it("chooses once when a drag ends, and not when the touch becomes a scroll", () => {
    const { onSelect } = open(390);
    const level = screen.getByRole("slider", { name: "思考强度" });
    const rail = level.firstElementChild as HTMLElement;
    rail.getBoundingClientRect = () => ({ left: 0, width: 300 }) as DOMRect;
    const touch = { pointerId: 1, pointerType: "touch", button: 0 };
    fireEvent.pointerDown(level, { ...touch, clientX: 200 });
    fireEvent.pointerMove(level, { ...touch, clientX: 290 });
    expect(level).toHaveAttribute("aria-valuetext", "高");
    fireEvent.pointerCancel(level, touch);
    expect(level).toHaveAttribute("aria-valuetext", "中");
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.pointerDown(level, { ...touch, clientX: 200 });
    fireEvent.pointerMove(level, { ...touch, clientX: 290 });
    fireEvent.pointerMove(level, { ...touch, clientX: 100 });
    fireEvent.pointerUp(level, { ...touch, clientX: 100 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ effort: "low" }));
  });

  it("sends the last level chosen while an earlier one is still being saved", async () => {
    let saved = () => {};
    const { onSelect } = open(1200);
    onSelect.mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve; }));
    const level = screen.getByRole("slider", { name: "思考强度" });
    fireEvent.keyDown(level, { key: "End" });
    fireEvent.keyDown(level, { key: "Home" });
    expect(level).toHaveAttribute("aria-valuetext", "低");
    expect(onSelect).toHaveBeenCalledTimes(1);
    saved();
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(2));
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "low" }));
  });

  it("stays open after a model is picked, so that its level can be set", () => {
    const { catalog } = open(1200);
    fireEvent.click(screen.getByTestId(`model-option:${catalog.models[1]!.id}`));
    expect(screen.getByTestId("model-picker")).toBeInTheDocument();
  });

  it("answers the keys it names", () => {
    const { onSelect, catalog } = open(1200);
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ model: catalog.defaultModel, effort: "high" }));
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId(`model-option:${catalog.models[1]!.id}`));
    fireEvent.keyDown(document.body, { key: "™", code: "Digit2", altKey: true });
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ model: catalog.models[1]!.id }));
  });
});
