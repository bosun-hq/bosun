import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DemoDataSource, type BosunDataSource } from "@bosun/client-core";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

afterEach(cleanup);

const source: BosunDataSource = new DemoDataSource();
const threadId = source.threads()[0]!.id;
const show = () =>
  render(
    <PreferencesProvider>
      <ThreadScreen source={source} threadId={threadId} showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>,
  );

describe("threads that ended on another device", () => {
  it("shows the history of a removed machine without a composer", () => {
    const snapshot = structuredClone(source.thread(threadId)!);
    snapshot.summary.location.machineRemoved = true;
    vi.spyOn(source, "thread").mockReturnValue(snapshot);
    const { container } = show();
    expect(screen.getByRole("note")).toHaveTextContent("机器已被移除");
    expect(container.querySelector("textarea")).toBeNull();
  });

  it("says that a thread was deleted for good", () => {
    vi.spyOn(source, "thread").mockReturnValue(undefined);
    source.isThreadDeleted = () => true;
    show();
    expect(screen.getByText("这个会话已被永久删除。")).toBeInTheDocument();
  });
});
