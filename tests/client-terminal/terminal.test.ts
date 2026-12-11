// Pure-logic tests for the terminal tab model of apps/client (no UI, no nsh imports); `bun test` runs them.
import { describe, expect, test } from "bun:test";
import {
  createTerminalRateLimiter, createTerminalTabs, DEFAULT_TERMINAL_LIMITS, machineSupportsTerminal,
  openNewTerminalTab, signInTerminalTarget, terminalAvailability,
  type TerminalErrorCode, type TerminalExit, type TerminalHandle, type TerminalLimits, type TerminalLinkState,
  type TerminalOpenRequest, type TerminalSink, type TerminalTabs, type TerminalTransport,
} from "../../apps/client/src/data/terminal";

const INSTANCE = "AAAAAAAAAAAAAAAAAAAAAA";

class FakeHandle implements TerminalHandle {
  attaches: number[] = [];
  detaches = 0;
  closes = 0;
  inputs: number[] = [];
  resizes: Array<[number, number]> = [];
  acceptInput = true;
  private output = new Set<(bytes: Uint8Array, offset: number) => void>();
  private gap = new Set<(from: number, to: number) => void>();
  private exit = new Set<(exit: TerminalExit) => void>();
  private state = new Set<(state: TerminalLinkState) => void>();
  private error = new Set<(code: TerminalErrorCode) => void>();
  constructor(readonly request: TerminalOpenRequest) {}
  attach(after: number): void { this.attaches.push(after); }
  detach(): void { this.detaches++; }
  close(): void { this.closes++; }
  input(bytes: Uint8Array): boolean { this.inputs.push(bytes.byteLength); return this.acceptInput; }
  resize(cols: number, rows: number): void { this.resizes.push([cols, rows]); }
  onOutput(cb: (bytes: Uint8Array, offset: number) => void) { this.output.add(cb); return () => this.output.delete(cb); }
  onGap(cb: (from: number, to: number) => void) { this.gap.add(cb); return () => this.gap.delete(cb); }
  onExit(cb: (exit: TerminalExit) => void) { this.exit.add(cb); return () => this.exit.delete(cb); }
  onState(cb: (state: TerminalLinkState) => void) { this.state.add(cb); return () => this.state.delete(cb); }
  onError(cb: (code: TerminalErrorCode) => void) { this.error.add(cb); return () => this.error.delete(cb); }
  emitOutput(text: string | Uint8Array, offset: number): void {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    for (const cb of [...this.output]) cb(bytes, offset);
  }
  emitGap(from: number, to: number): void { for (const cb of [...this.gap]) cb(from, to); }
  emitExit(exit: TerminalExit): void { for (const cb of [...this.exit]) cb(exit); }
  emitState(state: TerminalLinkState): void { for (const cb of [...this.state]) cb(state); }
  emitError(code: TerminalErrorCode): void { for (const cb of [...this.error]) cb(code); }
}

class FakeTransport implements TerminalTransport {
  handles: FakeHandle[] = [];
  open(request: TerminalOpenRequest): FakeHandle {
    const handle = new FakeHandle(request);
    this.handles.push(handle);
    return handle;
  }
}

class FakeSink implements TerminalSink {
  text = "";
  gaps: Array<[number, number]> = [];
  resets = 0;
  write(bytes: Uint8Array): void { this.text += new TextDecoder().decode(bytes); }
  gap(from: number, to: number): void { this.gaps.push([from, to]); }
  reset(): void { this.resets++; this.text = ""; }
}

function setup(overrides: { limits?: Partial<TerminalLimits>; online?: boolean; supported?: boolean; access?: boolean[] } = {}) {
  let time = 1_000;
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const state = { online: overrides.online ?? true, supported: overrides.supported ?? true, pending: false, instance: INSTANCE };
  const transport = new FakeTransport();
  const limits = { ...DEFAULT_TERMINAL_LIMITS, ...overrides.limits };
  const tabs: TerminalTabs = createTerminalTabs({
    onWorktreeAccess: refused => overrides.access?.push(refused),
    threadId: "thr_1",
    transport,
    machine: () => ({ id: "dev_m", online: state.online, inventorySeq: 1,
      ...(state.pending ? { terminalInventoryPending: true } : state.supported && { terminalInstance: state.instance }) }),
    limits,
    now: () => time,
    schedule: (run, ms) => {
      const timer = { at: time + ms, run, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
  });
  const advance = (ms: number): void => {
    time += ms;
    for (;;) {
      const due = timers.filter((timer) => timer.live && timer.at <= time).sort((a, b) => a.at - b.at)[0];
      if (!due) return;
      due.live = false;
      due.run();
    }
  };
  const live = (index = 0): FakeHandle => {
    const handle = transport.handles[index]!;
    handle.emitState("live");
    return handle;
  };
  return { tabs, transport, state, advance, live, timers };
}

const ids = (tabs: TerminalTabs): string[] => tabs.getSnapshot().tabs.map((tab) => tab.id);
const bytes = (length: number): Uint8Array => new Uint8Array(length).fill(97);

describe("capability", () => {
  test("a machine supports terminals only when it advertises a well-formed instance", () => {
    expect(machineSupportsTerminal({ terminalInstance: INSTANCE })).toBe(true);
    expect(machineSupportsTerminal({})).toBe(false);
    expect(machineSupportsTerminal({ terminalInstance: "short" })).toBe(false);
    expect(machineSupportsTerminal(undefined)).toBe(false);
    expect(terminalAvailability({ online: true, terminalInstance: INSTANCE }, "connected")).toBe("available");
    expect(terminalAvailability({ online: false, terminalInstance: INSTANCE }, "connected")).toBe("offline");
    expect(terminalAvailability({ online: true, terminalInstance: INSTANCE }, "reconnecting")).toBe("offline");
    expect(terminalAvailability({ online: true }, "connected")).toBe("offline");
    expect(terminalAvailability({ online: true, inventorySeq: 1 }, "connected")).toBe("unsupported");
  });

  test("add is refused on an unsupported or offline machine", () => {
    expect(setup({ supported: false }).tabs.add()).toEqual({ ok: false, reason: "unsupported" });
    expect(setup({ online: false }).tabs.add()).toEqual({ ok: false, reason: "offline" });
  });
});

describe("tabs", () => {
  test("waiting tabs reject input and expire without opening a PTY", () => {
    const { tabs, state, transport, advance } = setup();
    state.pending = true;
    const result = tabs.add();
    if (!result.ok) throw new Error(result.reason);
    expect(tabs.getSnapshot().tabs[0]?.state).toBe("reconnecting");
    expect(tabs.input(result.id, bytes(3))).toEqual({ accepted: 0, dropped: 3, reason: "not_live" });
    expect(tabs.getSnapshot().tabs[0]?.inputNotice).toBe("not_sent");
    advance(29_999);
    expect(tabs.getSnapshot().tabs[0]?.state).toBe("reconnecting");
    advance(1);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: "unavailable" });
    state.pending = false;
    advance(1_000);
    expect(transport.handles).toHaveLength(0);
  });

  test("closing a waiting tab cancels its pending open", () => {
    const { tabs, state, transport, advance } = setup();
    state.pending = true;
    const result = tabs.add();
    if (!result.ok) throw new Error(result.reason);
    expect(tabs.close(result.id)).toBe(true);
    state.pending = false;
    advance(1_000);
    expect(transport.handles).toHaveLength(0);
  });

  test("a stale first open waits for a different signed instance without replaying input", () => {
    const { tabs, state, transport, advance, live } = setup();
    // The previous signed snapshot may have arrived before the user's click.
    const result = tabs.add();
    if (!result.ok) throw new Error(result.reason);
    transport.handles[0]!.emitError("stale");
    expect(tabs.getSnapshot().tabs[0]?.state).toBe("reconnecting");
    expect(tabs.input(result.id, bytes(3))).toEqual({ accepted: 0, dropped: 3, reason: "not_live" });
    advance(250);
    expect(transport.handles).toHaveLength(1);
    state.instance = "BBBBBBBBBBBBBBBBBBBBBA";
    advance(250);
    expect(transport.handles).toHaveLength(2);
    expect(transport.handles[1]?.request.instance).toBe(state.instance);
    live(1);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "live", inputNotice: "not_sent" });
    expect(transport.handles[1]?.inputs).toEqual([]);
  });

  test("add opens a terminal with the thread binding, focuses it and shows the panel", () => {
    const { tabs, transport } = setup();
    const result = tabs.add({ cols: 100, rows: 30 });
    expect(result.ok).toBe(true);
    expect(transport.handles[0]!.request).toEqual({
      threadId: "thr_1", machineId: "dev_m", instance: INSTANCE, cols: 100, rows: 30,
    });
    const snapshot = tabs.getSnapshot();
    expect(snapshot.panelVisible).toBe(true);
    expect(snapshot.focusedId).toBe(snapshot.tabs[0]!.id);
    expect(snapshot.tabs[0]).toMatchObject({ title: "Terminal", state: "connecting" });
    expect(tabs.add({ cols: 0, rows: 30 })).toEqual({ ok: false, reason: "invalid_size" });
  });

  test("tabs are ordered, numbered, limited and focus moves on close", () => {
    const { tabs, transport } = setup({ limits: { maxTabs: 3 } });
    for (let i = 0; i < 3; i++) tabs.add();
    expect(tabs.getSnapshot().tabs.map((tab) => tab.title)).toEqual(["Terminal", "Terminal 2", "Terminal 3"]);
    expect(tabs.add()).toEqual({ ok: false, reason: "limit" });
    expect(tabs.getSnapshot().canAdd).toBe(false);
    const [a, b, c] = ids(tabs) as [string, string, string];
    expect(tabs.getSnapshot().focusedId).toBe(c);
    tabs.focus(a);
    expect(tabs.getSnapshot().focusedId).toBe(a);
    expect(tabs.focus("missing")).toBe(false);
    tabs.focus(b);
    expect(tabs.close(b)).toBe(true);
    expect(transport.handles[1]!.closes).toBe(1);
    expect(tabs.getSnapshot().focusedId).toBe(c);
    expect(tabs.close(c)).toBe(true);
    expect(tabs.getSnapshot().focusedId).toBe(a);
    expect(ids(tabs)).toEqual([a]);
    expect(tabs.close("missing")).toBe(false);
  });

  test("title events rename a tab, user renames win, control characters are stripped", () => {
    const { tabs } = setup();
    const id = (tabs.add() as { id: string }).id;
    expect(tabs.setTitle(id, "  vim \u001b[31m notes  ")).toBe(true);
    expect(tabs.getSnapshot().tabs[0]!.title).toBe("vim [31m notes");
    expect(tabs.setTitle(id, "\u0007")).toBe(false);
    tabs.setTitle(id, "build", "user");
    expect(tabs.setTitle(id, "zsh")).toBe(false);
    expect(tabs.getSnapshot().tabs[0]!.title).toBe("build");
    tabs.setTitle(id, "", "user");
    expect(tabs.getSnapshot().tabs[0]!.title).toBe("Terminal");
    tabs.setTitle(id, "x".repeat(200));
    expect(tabs.getSnapshot().tabs[0]!.title.length).toBe(64);
  });

  test("subscribers are notified of state changes with a new snapshot", () => {
    const { tabs, live } = setup();
    let calls = 0;
    tabs.subscribe(() => calls++);
    tabs.add();
    const before = tabs.getSnapshot();
    live();
    expect(calls).toBe(2);
    expect(tabs.getSnapshot()).not.toBe(before);
    expect(tabs.getSnapshot().tabs[0]!.state).toBe("live");
    expect(tabs.getSnapshot()).toBe(tabs.getSnapshot());
  });
});

describe("worktree access", () => {
  test.each(["unavailable", "terminal_unpinned"] as const)("a %s refusal is reported, and an opened terminal withdraws it", code => {
    const access: boolean[] = [];
    const { tabs, transport, live } = setup({ access });
    tabs.add();
    transport.handles[0]!.emitError(code);
    expect(access).toEqual([true]);
    tabs.add();
    live(transport.handles.length - 1);
    expect(access).toEqual([true, false]);
  });

  test("a refusal that is not about the directory is not reported", () => {
    const access: boolean[] = [];
    const { tabs, transport } = setup({ access });
    tabs.add();
    transport.handles[0]!.emitError("terminal_denied");
    expect(access).toEqual([]);
  });
});

describe("lifecycle", () => {
  test("shell exit keeps the tab with its exit code; idle and expiry close it", () => {
    const { tabs, live } = setup();
    tabs.add();
    tabs.add();
    const first = live(0);
    const second = live(1);
    first.emitExit({ code: 23, signal: null, reason: "exited" });
    second.emitExit({ code: null, signal: null, reason: "idle" });
    const [a, b] = tabs.getSnapshot().tabs;
    expect(a).toMatchObject({ state: "exited", exit: { code: 23 } });
    expect(b).toMatchObject({ state: "closed", exit: { reason: "idle" } });
    // Removing an ended tab does not send a close.
    tabs.close(a!.id);
    expect(first.closes).toBe(0);
  });

  test("hiding the panel detaches without closing; reopening reattaches from the cursor", () => {
    const { tabs, live } = setup();
    tabs.add();
    const sink = new FakeSink();
    const id = tabs.getSnapshot().tabs[0]!.id;
    tabs.attachSink(id, sink);
    const handle = live();
    handle.emitOutput("hello", 0);
    expect(sink.text).toBe("hello");
    tabs.setPanelVisible(false);
    expect(handle.detaches).toBe(1);
    expect(handle.closes).toBe(0);
    expect(tabs.getSnapshot().tabs).toHaveLength(1);
    expect(tabs.input(id, bytes(3))).toMatchObject({ accepted: 0, dropped: 3, reason: "not_live" });
    tabs.setPanelVisible(true);
    expect(handle.attaches).toEqual([5]);
    expect(tabs.getSnapshot().tabs[0]!.state).toBe("reconnecting");
    handle.emitState("live");
    expect(tabs.getSnapshot().tabs[0]!.state).toBe("live");
    // Replay overlapping what the renderer already has is trimmed.
    handle.emitOutput("lo world", 3);
    expect(sink.text).toBe("hello world");
  });

  test("a fresh renderer requests the whole scrollback", () => {
    const { tabs, live } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    const handle = live();
    // No renderer yet: the bytes are dropped, not consumed.
    handle.emitOutput("early", 0);
    const sink = new FakeSink();
    tabs.attachSink(id, sink);
    expect(handle.attaches).toEqual([0]);
    handle.emitOutput("early", 0);
    expect(sink.text).toBe("early");
    const off = tabs.attachSink(id, new FakeSink());
    expect(handle.attaches).toEqual([0, 0]);
    off();
    tabs.attachSink(id, new FakeSink());
    expect(handle.attaches).toEqual([0, 0, 0]);
  });

  test("a tab that ended while its renderer was absent can replay its final output", () => {
    const { tabs, live } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    const handle = live();
    const exit = { code: 0, signal: null, reason: "exited" } as const;
    handle.emitOutput("tail", 0);
    handle.emitExit(exit);

    const sink = new FakeSink();
    tabs.attachSink(id, sink);
    expect(handle.attaches).toEqual([0]);
    handle.emitState("live");
    expect(tabs.input(id, bytes(1)).reason).toBe("not_live");
    handle.emitOutput("tail", 0);
    handle.emitExit(exit);
    expect(sink.text).toBe("tail");
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "exited", exit });
    tabs.dispose();
  });

  test("transport loss reconnects with backoff and gives up after the attempt budget", () => {
    const { tabs, live, advance, state } = setup({ limits: { maxReconnectAttempts: 2 } });
    tabs.add();
    const handle = live();
    handle.emitState("lost");
    expect(tabs.getSnapshot().tabs[0]!.state).toBe("reconnecting");
    advance(499);
    expect(handle.attaches).toEqual([]);
    advance(1);
    expect(handle.attaches).toEqual([0]);
    handle.emitState("lost");
    advance(1_000);
    expect(handle.attaches).toEqual([0, 0]);
    handle.emitState("lost");
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: "unavailable" });

    // A machine that is offline does not consume attempts.
    const other = setup({ limits: { maxReconnectAttempts: 2 } });
    other.tabs.add();
    const second = other.live();
    other.state.online = false;
    second.emitState("lost");
    other.advance(60_000);
    expect(second.attaches).toEqual([]);
    other.state.online = true;
    other.advance(10_000);
    expect(second.attaches).toEqual([0]);
    expect(state.online).toBe(true);
  });

  test("terminal-local errors", () => {
    const denied = setup();
    denied.tabs.add();
    denied.transport.handles[0]!.emitError("denied");
    expect(denied.tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: "denied" });

    const busy = setup();
    busy.tabs.add();
    busy.transport.handles[0]!.emitError("busy");
    expect(busy.tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: "busy" });

    const stale = setup();
    stale.tabs.add();
    stale.live().emitError("stale");
    expect(stale.tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: "stale" });

    const cursor = setup();
    cursor.tabs.add();
    const sink = new FakeSink();
    cursor.tabs.attachSink(cursor.tabs.getSnapshot().tabs[0]!.id, sink);
    const handle = cursor.live();
    handle.emitOutput("abc", 0);
    handle.emitError("invalid_cursor");
    expect(sink.resets).toBe(1);
    expect(handle.attaches).toEqual([0]);
    expect(cursor.tabs.getSnapshot().tabs[0]!.state).toBe("live");
  });

  test.each(["terminal_denied", "terminal_disabled", "terminal_unpinned", "unknown_project", "project_removed"] as const)(
    "a %s refusal is shown at once and never retried", code => {
      for (const reached of ["on the first open", "on a live terminal"]) {
        const { tabs, transport, advance } = setup();
        tabs.add();
        const handle = transport.handles[0]!;
        if (reached === "on a live terminal") handle.emitState("live");
        handle.emitError(code);
        advance(60_000);
        expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: code });
        expect(handle.attaches).toEqual([]);
        expect(transport.handles).toHaveLength(1);
      }
    });

  test("an unavailable writer is still retried", () => {
    const { tabs, transport, advance } = setup();
    tabs.add();
    transport.handles[0]!.emitError("unavailable");
    advance(1_000);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "reconnecting" });
    expect(transport.handles[0]!.attaches).toEqual([0]);
  });

  test("dispose detaches terminals without closing them", () => {
    const { tabs, live } = setup();
    tabs.add();
    const handle = live();
    tabs.dispose();
    expect(handle.detaches).toBe(1);
    expect(handle.closes).toBe(0);
    expect(tabs.add()).toEqual({ ok: false, reason: "disposed" });
  });
});

describe("output", () => {
  test("duplicates are discarded, gaps reset the renderer, unexplained gaps reattach", () => {
    const { tabs, live } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    const sink = new FakeSink();
    tabs.attachSink(id, sink);
    const handle = live();
    handle.emitOutput("abcd", 0);
    handle.emitOutput("abcd", 0);
    expect(sink.text).toBe("abcd");
    handle.emitGap(4, 10);
    expect(sink.gaps).toEqual([[4, 10]]);
    handle.emitOutput("xyz", 10);
    expect(sink.text).toBe("abcdxyz");
    handle.emitOutput("late", 50);
    expect(handle.attaches).toEqual([13]);
    handle.emitOutput("late", 60);
    expect(handle.attaches).toEqual([13]);
    expect(sink.text).toBe("abcdxyz");
  });

  test("the model keeps no terminal bytes in its snapshot", () => {
    const { tabs, live } = setup();
    tabs.add();
    tabs.attachSink(tabs.getSnapshot().tabs[0]!.id, new FakeSink());
    live().emitOutput("super-secret-token", 0);
    expect(JSON.stringify(tabs.getSnapshot())).not.toContain("super-secret");
  });
});

describe("input and limits", () => {
  test("input is chunked to the draft size and sent when live", () => {
    const { tabs, live } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    expect(tabs.input(id, bytes(1))).toMatchObject({ accepted: 0, reason: "not_live" });
    const handle = live();
    expect(tabs.input(id, bytes(20_000))).toEqual({ accepted: 20_000, dropped: 0 });
    expect(handle.inputs).toEqual([8192, 8192, 3616]);
    expect(tabs.input("missing", bytes(1)).reason).toBe("unknown_tab");
  });

  test("backlogged input waits for tokens and an unqueueable paste sends no prefix", () => {
    const { tabs, live, advance } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    const handle = live();
    expect(tabs.input(id, bytes(64 * 1024))).toMatchObject({ accepted: 65_536, dropped: 0 });
    expect(handle.inputs).toHaveLength(8);
    // The burst is spent: the next chunk queues until tokens refill.
    expect(tabs.input(id, bytes(8192))).toEqual({ accepted: 8192, dropped: 0 });
    expect(handle.inputs).toHaveLength(8);
    // One renderer data event can contain a complete bracketed paste.
    const paste = new TextEncoder().encode("\x1b[200~" + "x".repeat(60 * 1024) + "\x1b[201~");
    expect(tabs.input(id, paste)).toEqual({ accepted: 0, dropped: paste.byteLength, reason: "queue_full" });
    advance(125);
    expect(handle.inputs).toHaveLength(9);
    advance(2_000);
    expect(handle.inputs.reduce((sum, length) => sum + length, 0)).toBe(65_536 + 8192);
    expect(tabs.input(id, bytes(80 * 1024))).toEqual({ accepted: 0, dropped: 80 * 1024, reason: "queue_full" });
    expect(tabs.input(id, paste)).toEqual({ accepted: paste.byteLength, dropped: 0 });
    advance(2_000);
    expect(handle.inputs.reduce((sum, length) => sum + length, 0)).toBe(65_536 + 8192 + paste.byteLength);
  });

  test("queued input is discarded when the link is lost and never resent", () => {
    const { tabs, live, advance } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    const handle = live();
    tabs.input(id, bytes(64 * 1024));
    tabs.input(id, bytes(16_384));
    const sent = handle.inputs.length;
    handle.emitState("lost");
    advance(60_000);
    handle.emitState("live");
    advance(60_000);
    expect(handle.inputs).toHaveLength(sent);
  });

  test("a refused frame drops the tab's pending input", () => {
    const { tabs, live } = setup();
    tabs.add();
    const id = tabs.getSnapshot().tabs[0]!.id;
    const handle = live();
    handle.acceptInput = false;
    tabs.input(id, bytes(30_000));
    expect(handle.inputs).toEqual([8192]);
  });

  test("resize is validated, coalesced and sent after the link is live", () => {
    const { tabs, live } = setup();
    tabs.add({ cols: 80, rows: 24 });
    const id = tabs.getSnapshot().tabs[0]!.id;
    expect(tabs.resize(id, 501, 24)).toBe(false);
    expect(tabs.resize(id, 100, 40)).toBe(true);
    const handle = live();
    expect(handle.resizes).toEqual([[100, 40]]);
    tabs.resize(id, 120, 40);
    expect(handle.resizes).toEqual([[100, 40], [120, 40]]);
  });

  test("the shared limiter enforces frame and byte budgets", () => {
    let time = 0;
    const limiter = createTerminalRateLimiter(DEFAULT_TERMINAL_LIMITS, () => time);
    for (let i = 0; i < 64; i++) expect(limiter.tryTake(1, 1)).toBe(true);
    expect(limiter.tryTake(1, 1)).toBe(false);
    expect(limiter.waitMs(1, 1)).toBe(16);
    time += 1000;
    expect(limiter.tryTake(1, 65_535)).toBe(true);
    expect(limiter.tryTake(1, 65_536)).toBe(false);
  });
});

describe("the sign-in sheet's terminal shortcut", () => {
  const machine = { id: "dev_m", online: true, inventorySeq: 1, terminalInstance: INSTANCE,
    terminalPolicy: { mode: "account" as const, revision: 1, localOverride: null } };
  const projects = ["prj_a", "prj_b"].map(id => ({ id, machineId: "dev_m", name: `name of ${id}`, remote: null, branch: null,
    runtimes: [], lastUsedAt: null }));
  const thread = (id: string, projectId: string | undefined, updatedAt: number, extra: Record<string, unknown> = {},
    location: Record<string, unknown> = {}) => ({
    id, title: id, updatedAt, badge: null, messageCount: 0, subtasks: [],
    location: { machineId: "dev_m", runtime: "Codex" as const, project: "", ...(projectId && { projectId }),
      path: "", model: "", branch: "", mode: "", ...location },
    ...extra,
  }) as never;
  const target = (threads: never[], overrides: Partial<Parameters<typeof signInTerminalTarget>[0]> = {},
    context: Partial<Parameters<typeof signInTerminalTarget>[1]> = {}) => signInTerminalTarget(
    { ...machine, ...overrides }, { threads, projects, connection: "connected", writable: () => true, ...context });

  test("opens in the most recently used thread of the only project that qualifies", () => {
    const threads = [thread("thr_old", "prj_a", 1), thread("thr_new", "prj_a", 5), thread("thr_scratch", "prj_a", 9, {}, { scratch: true }),
      thread("thr_none", undefined, 9), thread("thr_other", "prj_b", 9, {}, { machineId: "dev_other" }),
      thread("thr_unregistered", "prj_gone", 9), thread("thr_archived", "prj_b", 9, { archived: true })];
    expect(target(threads)).toEqual({ kind: "thread", thread: "thr_new" });
  });

  test("asks which project when several qualify, most recent first", () => {
    expect(target([thread("thr_a", "prj_a", 2), thread("thr_b", "prj_b", 3), thread("thr_a2", "prj_a", 1)])).toEqual({
      kind: "pick", candidates: [
        { thread: "thr_b", projectId: "prj_b", project: "name of prj_b" },
        { thread: "thr_a", projectId: "prj_a", project: "name of prj_a" },
      ],
    });
  });

  test("is offered only under §5.12's rules", () => {
    const threads = [thread("thr_a", "prj_a", 1)];
    expect(target(threads)).toBeDefined();
    expect(target(threads, { terminalInstance: undefined })).toBeUndefined();
    expect(target(threads, { online: false })).toBeUndefined();
    expect(target(threads, {}, { connection: "reconnecting" })).toBeUndefined();
    expect(target(threads, { terminalPolicy: undefined })).toBeUndefined();
    expect(target(threads, { terminalPolicy: { mode: "disabled", revision: 1, localOverride: null } })).toBeUndefined();
    expect(target(threads, { terminalPolicy: { mode: "account", revision: 1, localOverride: "disabled" } })).toBeUndefined();
    expect(target(threads, { terminalPolicy: { mode: "disabled", revision: 1, localOverride: "account" } })).toBeDefined();
    expect(target(threads, {}, { writable: () => false })).toBeUndefined();
    expect(target(threads, {}, { projects: [] })).toBeUndefined();
    expect(target([])).toBeUndefined();
  });

  test.each([
    ["already shown when the panel appears", false],
    ["shown by the panel itself as it appears", true],
  ])("opens exactly one new terminal and sends it no input (%s)", (_, panelOpensOne) => {
    const t = setup();
    openNewTerminalTab(t.tabs, () => { if (panelOpensOne) t.tabs.add(); });
    expect(t.transport.handles).toHaveLength(1);
    expect(t.transport.handles[0]!.request).toMatchObject({ threadId: "thr_1", machineId: "dev_m", instance: INSTANCE });
    t.live();
    t.advance(60_000);
    expect(t.transport.handles[0]!.inputs).toEqual([]);
  });

  test("adds none when a panel opened the first terminal while the thread was brought on screen", () => {
    const t = setup();
    // The thread had none; its panel mounted with the thread and opened one before the shortcut looked.
    t.tabs.add();
    openNewTerminalTab(t.tabs, () => {}, 0);
    expect(t.transport.handles).toHaveLength(1);
  });

  test("adds a tab beside the terminals a thread already has, after attaching them again", () => {
    const t = setup();
    t.tabs.add();
    const first = t.live();
    t.tabs.setPanelVisible(false);
    openNewTerminalTab(t.tabs, () => {});
    expect(t.transport.handles).toHaveLength(2);
    expect(first.attaches).toEqual([0]);
    expect(t.tabs.getSnapshot().focusedId).toBe(ids(t.tabs)[1]!);
    expect(t.transport.handles.flatMap(handle => handle.inputs)).toEqual([]);
  });
});
