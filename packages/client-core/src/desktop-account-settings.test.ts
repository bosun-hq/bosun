import { afterEach, expect, test } from "bun:test";
import { changeDiffNotes, clearStoredDiffNotes, DesktopBridgeDataSource, loadDiffNotes, type StoredDiffNote } from "./index.ts";

const ME = "acc_desk";
const open: DesktopBridgeDataSource[] = [];
afterEach(() => open.splice(0).forEach(bridge => bridge.close()));

const entry = (id: string, text = id): StoredDiffNote => ({ threadId: "thr_a", note: { id, path: "a.ts", at: 0, lines: [], text } });

/** What the desktop app keeps between two runs. */
class Host {
  stored: unknown = null;
  /** Runs once, right before the next write. */
  before: (() => void) | null = null;
  refuse = false;

  /** A window, with the port and the token of this run. */
  window(options: { port?: number; accountSettings?: boolean; connectionState?: string; authState?: unknown } = {}) {
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: `http://127.0.0.1:${options.port ?? 45680}`, token: "t", client: "bosun-desktop", accountSettings: options.accountSettings ?? true },
      {
        state: {
          connectionState: options.connectionState ?? "connected",
          authState: options.authState ?? { accountId: ME, deviceId: "dev_desk" },
          machines: [], projects: [], threads: [], attention: [], subtasks: [],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
        },
        threadDetails: {},
      } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1],
      { fetchImpl: async (_url, init) => this.answer(JSON.parse(String(init?.body))) },
    );
    open.push(bridge);
    return bridge;
  }

  private async answer(action: Record<string, unknown>): Promise<Response> {
    await new Promise(resolve => setTimeout(resolve, Math.random() * 3));
    expect(action).toMatchObject({ accountId: ME, key: "diff_notes.v0" });
    if (this.refuse) return Response.json({ ok: false, error: "refused" }, { status: 400 });
    if (action.kind === "accountSetting") return Response.json({ ok: true, outcome: { kind: "accountSetting", value: this.stored } });
    expect(action.kind).toBe("replaceAccountSetting");
    this.before?.();
    this.before = null;
    const replaced = Bun.deepEquals(this.stored, action.previous);
    if (replaced) this.stored = action.value;
    return Response.json({ ok: true, outcome: { kind: "accountSettingReplaced", replaced } });
  }
}

test("keeps notes for the next run of the desktop app", async () => {
  const host = new Host();
  await changeDiffNotes(host.window().accountSettings!, ME, { put: [entry("a")] });
  const next = host.window({ port: 45681 }).accountSettings!;
  expect(await loadDiffNotes(next, ME)).toEqual([entry("a")]);
  await clearStoredDiffNotes(next, ME);
  expect(host.stored).toBeNull();
});

test("two windows never lose each other's notes", async () => {
  const host = new Host();
  const [one, two] = [host.window().accountSettings!, host.window().accountSettings!];
  host.before = () => (host.stored = [entry("before")]);
  await Promise.all([
    ...["a", "b", "c"].map(id => changeDiffNotes(one, ME, { put: [entry(id)] })),
    ...["d", "e", "f"].map(id => changeDiffNotes(two, ME, { put: [entry(id)] })),
  ]);
  expect((await loadDiffNotes(one, ME)).map(({ note }) => note.id).sort()).toEqual(["a", "b", "before", "c", "d", "e", "f"]);
});

test("a later write never overtakes an earlier one, and a read sees every write before it", async () => {
  const host = new Host();
  const store = host.window().accountSettings!;
  const writes = ["r", "re", "ren", "rename"].map(text => changeDiffNotes(store, ME, { put: [entry("a", text)] }));
  expect(await loadDiffNotes(store, ME)).toEqual([entry("a", "rename")]);
  await Promise.all(writes);
});

test("a refused write fails and does not hold up the next one", async () => {
  const host = new Host();
  const store = host.window().accountSettings!;
  host.refuse = true;
  await expect(changeDiffNotes(store, ME, { put: [entry("a")] })).rejects.toThrow("refused");
  host.refuse = false;
  await changeDiffNotes(store, ME, { put: [entry("b")] });
  expect(host.stored).toEqual([entry("b")]);
});

test("there is no such store in an older desktop app, in the demo, or without an account", () => {
  const host = new Host();
  expect(host.window({ accountSettings: false }).accountSettings).toBeUndefined();
  expect(host.window({ connectionState: "demo" }).accountSettings).toBeUndefined();
  expect(host.window({ authState: { kind: "local_only" } }).accountSettings).toBeUndefined();
});
