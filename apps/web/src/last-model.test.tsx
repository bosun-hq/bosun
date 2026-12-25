import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, runtimeCatalogs } from "@bosun/client-core";
import { App } from "./App.tsx";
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
