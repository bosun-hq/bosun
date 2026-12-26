import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

afterEach(cleanup);

it("takes the next message as soon as the machine took the stop", () => {
  const source = new DemoDataSource();
  const threadId = source.threads()[0]!.id;
  const snapshot = structuredClone(source.thread(threadId)!);
  snapshot.summary.running = true;
  snapshot.summary.waiting = [];
  snapshot.items = [{ id: "u", kind: "user", md: "开始", ts: 1 } as (typeof snapshot.items)[number]];
  vi.spyOn(source, "thread").mockImplementation(() => snapshot);
  const screenOf = () => (
    <PreferencesProvider>
      <ThreadScreen source={source} threadId={threadId} showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>
  );
  const { unmount } = render(screenOf());
  expect(screen.getByRole("button", { name: "中断" })).toBeInTheDocument();
  unmount();

  snapshot.items.push({ id: "n", kind: "notice", tone: "neutral", code: "interrupt_requested", title: "已停止", body: "", ts: 2 } as (typeof snapshot.items)[number]);
  render(screenOf());
  expect(screen.queryByRole("button", { name: "中断" })).toBeNull();
  expect(screen.queryByText(/正在回复|思考/)).toBeNull();
});
