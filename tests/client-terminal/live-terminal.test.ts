import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildDiscovery, buildTerminalMessage, createAccount, createDevice, DeviceList,
  deviceSigner, DirectSendQueue, genesisEntry, joinRequest, Keyring, newThread, openDiscovery, openTerminalMessage,
} from "@bosun/identity";
import {
  b64u, fromB64u, TERMINAL_FRAME_BYTES, TERMINAL_FRAME_MS, terminalEnvelopeId, terminalHandle,
  type DeviceDirect, type TerminalReply, type TerminalRequest,
} from "@bosun/protocol";
import { LiveTerminalTransport, type TerminalAvailability } from "../../apps/client/src/data/live-terminal";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory";
import { createTerminalRateLimiter, createTerminalTabs } from "../../apps/client/src/data/terminal";

const utf8 = new TextEncoder();
const bytes = (text: string) => b64u(utf8.encode(text));
const now = 10_000;

function immediateFirstRetry(callback: () => void, ms: number): () => void {
  if (ms === 500) {
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) callback(); });
    return () => { cancelled = true; };
  }
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

test("a restarted writer's presence cannot re-enable its previous terminal instance", () => {
  const { keys } = createAccount();
  const client = createDevice("client");
  const writer = createDevice("machine");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(client, keys.account), 1)], { account: keys.account });
  list.append(addEntry(list, deviceSigner(client), joinRequest(writer, keys.account), 2));
  const account = accountKey({ list, author: client, at: 3 });
  list.append(account.entry);
  const keyring = new Keyring(keys.account);
  const material = { ...account.material, account: keys.account, commit: account.entry.commit };
  keyring.add(material);
  const directory = new MachineDirectory();
  directory.sync({ machines: [writer.device], key: material.key });
  directory.welcome([writer.device]);
  const project = "prj_example";
  const oldInstance = terminalHandle();
  const newInstance = terminalHandle();
  const advertise = (instance: string, seq: number) => directory.apply(openDiscovery(
    buildDiscovery({ account: keys.account, author: writer, accountKey: material, seq, inventory: {
      name: "Restart fixture", at: now + seq, projects: [{ id: project, name: "Fixture" }], terminalInstance: instance,
    },
    }), { list, accountKeys: keyring },
  ));

  advertise(oldInstance, 1);
  expect(directory.terminalProject(writer.device, project)).toBe(oldInstance);
  directory.presence(writer.device, false);
  directory.presence(writer.device, true);

  // Relay admission and signed inventory arrive on separate paths. The OS can
  // be reachable here while the only known PTY instance belonged to its dead daemon.
  expect(directory.isOnline(writer.device)).toBe(true);
  expect(directory.machines()[0]?.terminalInstance).toBeUndefined();
  expect(directory.terminalProject(writer.device, project)).toBeUndefined();
  advertise(oldInstance, 1);
  expect(directory.terminalProject(writer.device, project)).toBeUndefined();
  advertise(newInstance, 2);
  expect(directory.terminalProject(writer.device, project)).toBe(newInstance);
  expect(directory.machines()[0]?.terminalInstance).toBe(newInstance);
});

function delayedRelay(rtt: number) {
  let time = Date.now();
  const timers = new Set<{ at: number; run: () => void }>();
  const schedule = (run: () => void, ms: number) => {
    const timer = { run, at: time + ms };
    timers.add(timer);
    return () => { timers.delete(timer); };
  };
  async function advance(ms: number) {
    const end = time + ms;
    for (;;) {
      const next = [...timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.delete(next);
      time = next.at;
      next.run();
      await Promise.resolve();
    }
    time = end;
  }
  const target = {
    thread: "fixture", machine: createDevice("machine").device, project: "prj_example",
    epoch: 3, instance: terminalHandle(),
  };
  const received: TerminalRequest[] = [];
  const attempts: Array<{ id: string; body: TerminalRequest }> = [];
  const submitted = new Set<string>();
  let maxPending = 0;
  let attached = "";
  let seq = 0;
  let withhold = false;
  let full = false;
  let replyToOpen = true;
  const running = new Set<string>();
  let availability: TerminalAvailability = "current";
  const ingress = createTerminalRateLimiter(undefined, () => time);
  const relay = new DirectSendQueue({
    ready: () => true,
    write: text => {
      const { cmd, body } = JSON.parse(text) as { cmd: { id: string }; body: TerminalRequest };
      attempts.push({ id: cmd.id, body });
      if (withhold) return true;
      schedule(() => {
        expect(ingress.tryTake(1, body.op === "terminal_input" ? fromB64u(body.data).length : 0)).toBe(true);
        received.push(body);
        if (body.op === "terminal_open") {
          if ("cols" in body) running.add(body.terminal);
          attached = terminalHandle();
          seq = 0;
          if (replyToOpen) {
            void transport.receive({ cmd: { id: terminalEnvelopeId(), from: target.machine }, sender: target.machine,
              body: { ...target, terminal: body.terminal, op: "terminal_output", replyTo: cmd.id,
                attachment: attached, start: 0, end: 0 } });
          }
        } else {
          expect(body.attachment).toBe(attached);
          expect(body.seq).toBe(seq++);
          if (body.op === "terminal_close") running.delete(body.terminal);
        }
      }, rtt / 2 + (attempts.length % 2 === 0 ? 0 : Math.min(20, rtt / 2)));
      schedule(() => relay.receive({ v: 0, t: "forwarded", id: cmd.id }), rtt);
      return true;
    },
    onFailure: id => transport.unavailable(id),
  });
  const transport = new LiveTerminalTransport({
    resolve: () => target, current: () => availability,
    send(to, id, body, admitted) {
      if (full) return false;
      const data = body.op === "terminal_input" || body.op === "terminal_resize";
      const sent = relay.send(JSON.stringify({ v: 0, t: "device_direct", cmd: { to, id }, body }), body.expiresAt, () => {
        submitted.delete(id);
        admitted?.();
      });
      if (data && sent) {
        submitted.add(id);
        maxPending = Math.max(maxPending, submitted.size);
      }
      return sent;
    },
    cancel(_to, ids) {
      for (const id of ids) submitted.delete(id);
      relay.cancel(ids);
    },
    open: async raw => raw as never,
  }, () => time, 5_000, schedule);
  const options = { threadId: target.thread, machineId: target.machine, instance: target.instance, cols: 80, rows: 24 };
  return {
    transport, options, advance, received, attempts, relay, schedule, now: () => time, running,
    maxPending: () => maxPending,
    withhold(value: boolean) { withhold = value; },
    replyToOpen(value: boolean) { replyToOpen = value; },
    full(value: boolean) { full = value; },
    availability(value: typeof availability) { availability = value; transport.recheck(); },
    stop() { transport.stop(); relay.clear(); },
  };
}

test("the first tab can wait six seconds for inventory and recover a lost open reply", async () => {
  const f = delayedRelay(150);
  let pending = true;
  const tabs = createTerminalTabs({
    threadId: f.options.threadId, transport: f.transport, schedule: f.schedule, now: f.now,
    machine: () => ({ id: f.options.machineId, online: true, ...(pending
      ? { terminalInventoryPending: true } : { terminalInstance: f.options.instance }) }),
  });
  try {
    const tab = tabs.add();
    if (!tab.ok) throw new Error(tab.reason);
    await f.advance(5_999);
    expect(f.received).toHaveLength(0);
    pending = false;
    f.replyToOpen(false);
    await f.advance(151);
    const [create] = f.received;
    expect(create).toMatchObject({ op: "terminal_open", cols: 80 });
    expect(f.running.size).toBe(1);
    f.replyToOpen(true);
    await f.advance(TERMINAL_FRAME_MS + 700);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ id: tab.id, state: "live" });
    expect(f.received[1]).toMatchObject({ op: "terminal_open", after: 0, terminal: create!.terminal });
    expect(f.received.filter(frame => frame.op === "terminal_open" && "cols" in frame)).toHaveLength(1);
  } finally { tabs.dispose(); f.stop(); }
});

test("the first-open deadline closes a PTY whose create reply was lost", async () => {
  const f = delayedRelay(150);
  const tabs = createTerminalTabs({
    threadId: f.options.threadId, transport: f.transport, schedule: f.schedule, now: f.now,
    machine: () => ({ id: f.options.machineId, online: true, terminalInstance: f.options.instance }),
  });
  try {
    f.replyToOpen(false);
    const tab = tabs.add();
    if (!tab.ok) throw new Error(tab.reason);
    await Promise.resolve();
    await f.advance(29_999);
    const [create] = f.received;
    expect(create).toMatchObject({ op: "terminal_open", cols: 80 });
    expect(f.running.has(create!.terminal)).toBe(true);
    expect(tabs.getSnapshot().tabs[0]?.state).toBe("reconnecting");
    await f.advance(1);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ id: tab.id, state: "closed", error: "unavailable" });
    f.replyToOpen(true);
    await f.advance(TERMINAL_FRAME_MS + 1_000);
    expect(f.received.filter(frame => frame.op === "terminal_close")).toMatchObject([{ terminal: create!.terminal }]);
    expect(f.running.size).toBe(0);
    expect(tabs.getSnapshot().tabs[0]?.state).toBe("closed");
  } finally { tabs.dispose(); f.stop(); }
});

test.each([50, 150, 300])("60 seconds of typing, resize storms and a large paste at %d ms RTT", async (rtt) => {
  const f = delayedRelay(rtt);
  const handle = f.transport.open(f.options);
  const states: string[] = [];
  const dropped: boolean[] = [];
  handle.onState(state => states.push(state));
  handle.onInputLost?.(() => dropped.push(true));
  try {
    await Promise.resolve();
    await f.advance(rtt);
    const keys = ["a", "中", "🙂", "\x1b[A", "é", "\x1bOP"];
    const expected: string[] = [];
    for (let i = 0; i < 1_800; i++) {
      const text = keys[i % keys.length]!;
      expected.push(text);
      expect(handle.input(utf8.encode(text))).toBe(true);
      for (let delta = 0; delta < 3; delta++) handle.resize(20 + (i + delta) % 300, 24);
      await f.advance(1000 / 30);
    }
    const paste = "\x1b[200~" + "🙂é".repeat(34_132) + "\x1b[201~";
    expect(utf8.encode(paste)).toHaveLength(204_804);
    expect(handle.input(utf8.encode(paste))).toBe(true);
    expected.push(paste);
    await f.advance(20_000);
    const input = f.received.filter(body => body.op === "terminal_input")
      .map(body => fromB64u(body.data));
    const text = new TextDecoder("utf-8", { fatal: true });
    for (const frame of input) expect(frame.length).toBeLessThanOrEqual(TERMINAL_FRAME_BYTES);
    expect(input.map(frame => text.decode(frame)).join("")).toBe(expected.join(""));
    for (const frame of input.map(frame => text.decode(frame))) {
      expect(frame).not.toMatch(/\x1b(?:\[|O)?$/);
    }
    expect(f.maxPending()).toBe(1);
    const sizes = f.received.filter(body => body.op === "terminal_resize");
    expect(sizes.length).toBeLessThan(1_800);
    expect(sizes.at(-1)).toMatchObject({ cols: 21, rows: 24 });
    expect(states).toContain("probing");
    expect(states).not.toContain("lost");
    expect(dropped).toEqual([]);
    handle.close();
    await f.advance(rtt * 2);
    expect(f.received.at(-1)?.op).toBe("terminal_close");
  } finally { f.stop(); }
});

test("local backpressure and overflow are visible; reconnect cancels old input", async () => {
  const f = delayedRelay(300);
  const tabs = createTerminalTabs({
    threadId: f.options.threadId, transport: f.transport, connection: () => "connected",
    machine: () => ({ id: f.options.machineId, online: true, terminalInstance: f.options.instance }),
    schedule: immediateFirstRetry,
  });
  try {
    const tab = tabs.add();
    if (!tab.ok) throw new Error("Expected terminal tab");
    await Promise.resolve();
    await f.advance(300);
    const overflow = new Uint8Array(256 * 1024 + 1);
    expect(tabs.input(tab.id, overflow)).toMatchObject({ accepted: 0, reason: "queue_full" });
    expect(tabs.getSnapshot().tabs[0]?.inputNotice).toBe("queue_full");
    f.full(true);
    expect(tabs.input(tab.id, utf8.encode("queued"))).toMatchObject({ accepted: 6 }); // Nothing has reached the direct queue yet.
    expect(tabs.input(tab.id, overflow)).toMatchObject({ accepted: 0, reason: "queue_full" });
    expect(tabs.getSnapshot().tabs[0]?.inputNotice).toBe("clear_input");
    expect(tabs.input(tab.id, utf8.encode("\x03")).accepted).toBe(1);
    expect(tabs.input(tab.id, utf8.encode("tail\n")).accepted).toBe(0);
    await f.advance(300);
    expect(f.received.every(body => body.op !== "terminal_input")).toBe(true);
    f.full(false);
    await f.advance(1000);
    expect(tabs.getSnapshot().tabs[0]?.inputNotice).toBeUndefined();
    expect(f.received.filter(body => body.op === "terminal_input").map(body => body.data)).toEqual([bytes("\x03")]);

    f.withhold(true);
    tabs.input(tab.id, utf8.encode("uncertain"));
    tabs.input(tab.id, utf8.encode("buffered"));
    const old = f.attempts.at(-1)!;
    expect(old.body.op).toBe("terminal_input");
    f.transport.disconnect();
    expect(tabs.getSnapshot().tabs[0]?.inputNotice).toBe("clear_input");
    expect(tabs.input(tab.id, utf8.encode("while lost"))).toMatchObject({ accepted: 0, reason: "not_live" });
    await Promise.resolve();
    f.withhold(false);
    expect(f.relay.receive({ v: 0, t: "error", code: "busy", id: old.id, retryAfterMs: 100 })).toBe(true);
    await f.advance(600);
    expect(tabs.getSnapshot().tabs[0]?.state).toBe("live");
    expect(tabs.input(tab.id, utf8.encode("\x03")).accepted).toBe(1);
    await f.advance(600);
    const next = utf8.encode("fresh");
    expect(tabs.input(tab.id, next)).toMatchObject({ accepted: next.length });
    await f.advance(600);
    expect(f.received.filter(body => body.op === "terminal_input").map(body => body.data))
      .toEqual([bytes("\x03"), bytes("\x03"), bytes("fresh")]);
  } finally { tabs.dispose(); f.stop(); }
});

test("writer loss warns about relay-admitted input and never replays it into a new terminal", async () => {
  const f = delayedRelay(150);
  const tabs = createTerminalTabs({
    threadId: f.options.threadId, transport: f.transport, connection: () => "connected",
    machine: () => ({ id: f.options.machineId, online: true, terminalInstance: f.options.instance }),
  });
  try {
    const first = tabs.add();
    if (!first.ok) throw new Error("Expected a terminal tab");
    await Promise.resolve();
    await f.advance(150);
    f.withhold(true);
    expect(tabs.input(first.id, utf8.encode("before loss"))).toMatchObject({ accepted: 11 });
    const input = f.attempts.at(-1)!;
    expect(input.body.op).toBe("terminal_input");
    // The live relay accepted the frame. The writer can die before using it.
    expect(f.relay.receive({ v: 0, t: "forwarded", id: input.id })).toBe(true);
    f.transport.disconnect();
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "reconnecting", inputNotice: "clear_input" });

    f.withhold(false);
    const fresh = tabs.add();
    if (!fresh.ok) throw new Error("Expected a fresh terminal tab");
    await Promise.resolve();
    await f.advance(150);
    expect(tabs.input(fresh.id, utf8.encode("fresh"))).toMatchObject({ accepted: 5 });
    await f.advance(300);
    expect(f.received.filter(body => body.op === "terminal_input").map(body => body.data)).toEqual([bytes("fresh")]);
  } finally { tabs.dispose(); f.stop(); }
});

test("a reattached shell requires an admitted standalone interrupt before more typing", async () => {
  const f = delayedRelay(150);
  const tabs = createTerminalTabs({
    threadId: f.options.threadId, transport: f.transport, connection: () => "connected",
    machine: () => ({ id: f.options.machineId, online: true, terminalInstance: f.options.instance }),
    now: f.now, schedule: f.schedule,
  });
  try {
    const tab = tabs.add();
    if (!tab.ok) throw new Error(tab.reason);
    await Promise.resolve();
    await f.advance(150);
    const view = () => tabs.getSnapshot().tabs[0];
    const send = (text: string) => tabs.input(tab.id, utf8.encode(text));
    const reattach = async () => {
      f.transport.disconnect();
      await f.advance(800);
      expect(view()?.state).toBe("live");
    };
    await reattach();
    expect(view()?.inputNotice).toBeUndefined();
    expect(send("prefix").accepted).toBe(6);
    await f.advance(200);
    await reattach();
    expect(view()?.inputNotice).toBe("clear_input");
    expect(send("tail\n").accepted).toBe(0);
    expect(send("paste\x03\n").accepted).toBe(0);

    f.withhold(true);
    expect(send("\x03").accepted).toBe(1);
    expect(send("still blocked\n").accepted).toBe(0);
    const lostInterrupt = f.attempts.at(-1)!;
    expect(lostInterrupt.body).toMatchObject({ op: "terminal_input", data: bytes("\x03") });
    f.transport.disconnect();
    expect(f.relay.receive({ v: 0, t: "forwarded", id: lostInterrupt.id })).toBe(true);
    f.withhold(false);
    await f.advance(800);
    expect(view()?.state).toBe("live");
    expect(view()?.inputNotice).toBe("clear_input");
    expect(send("tail\n").accepted).toBe(0);
    expect(send("\x03").accepted).toBe(1);
    await f.advance(100);
    expect(view()?.inputNotice).toBe("clear_input");
    expect(send("tail\n").accepted).toBe(0);
    await f.advance(50);
    expect(view()?.inputNotice).toBeUndefined();
    expect(send("complete\n").accepted).toBe(9);
    await f.advance(200);
    expect(f.received.filter(frame => frame.op === "terminal_input").map(frame => frame.data))
      .toEqual([bytes("prefix"), bytes("\x03"), bytes("complete\n")]);
  } finally { tabs.dispose(); f.stop(); }
});

test("hiding with an input still in flight gates the same shell", async () => {
  const f = delayedRelay(150);
  const tabs = createTerminalTabs({
    threadId: f.options.threadId, transport: f.transport, connection: () => "connected",
    machine: () => ({ id: f.options.machineId, online: true, terminalInstance: f.options.instance }),
    now: f.now, schedule: f.schedule,
  });
  try {
    const tab = tabs.add();
    if (!tab.ok) throw new Error(tab.reason);
    await Promise.resolve();
    await f.advance(150);
    expect(tabs.input(tab.id, utf8.encode("prefix")).accepted).toBe(6);
    tabs.setPanelVisible(false);
    tabs.setPanelVisible(true);
    await f.advance(450);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "live", inputNotice: "clear_input" });
    expect(tabs.input(tab.id, utf8.encode("tail\n")).accepted).toBe(0);
    expect(f.received.filter(frame => frame.op === "terminal_input").map(frame => frame.data)).toEqual([bytes("prefix")]);
  } finally { tabs.dispose(); f.stop(); }
});

test.each([
  ["syncing", "timeout"], ["syncing", "stale"], ["identity_busy", "timeout"], ["identity_busy", "stale"],
] as const)("discards input when %s ends in %s", async (pause, failure) => {
  const f = delayedRelay(150);
  const handle = f.transport.open(f.options);
  const notice: string[] = [];
  handle.onState(state => { if (state === "lost") notice.push(state); });
  handle.onError(code => notice.push(code));
  handle.onInputLost?.(() => notice.push("unconfirmed"));
  handle.onInputGateChange?.(gated => { if (gated) notice.push("gated"); });
  try {
    await Promise.resolve();
    await f.advance(150);
    f.availability(pause);
    expect(handle.input(utf8.encode("during sync"))).toBe(true);
    expect(f.received.some(body => body.op === "terminal_input")).toBe(false);
    expect(notice).toEqual([]);
    if (failure === "stale") f.availability("stale");
    else await f.advance(TERMINAL_FRAME_MS);
    expect(notice).toEqual(["gated", "unconfirmed", failure === "stale" ? "stale" : "lost"]);
    f.availability("current");
    await f.advance(500);
    expect(f.received.some(body => body.op === "terminal_input")).toBe(false);
  } finally { f.stop(); }
});

test("a stale binding discards terminal output held during an identity pause", async () => {
  const f = fixture();
  const output: Uint8Array[] = [];
  const errors: string[] = [];
  const handle = f.transport.open(f.options);
  handle.onOutput(data => output.push(data));
  handle.onError(code => errors.push(code));
  try {
    const { id, body } = await nextSend(f, 0);
    const binding = { ...f.target, terminal: body.terminal, op: "terminal_output", attachment: terminalHandle(), expiresAt: now + 1000 } as const;
    await f.receive({ ...binding, replyTo: id, start: 0, end: 0 });
    f.state.current = "identity_busy";
    await f.receive({ ...binding, offset: 0, data: bytes("verified output") });
    expect(output).toEqual([]);
    f.state.current = "stale";
    f.transport.recheck();
    expect(errors).toEqual(["stale"]);
    f.state.current = "current";
    f.transport.recheck();
    expect(output).toEqual([]);
  } finally { f.transport.stop(); }
});

test("buffers a verified attach reply and its first output while identity is busy", async () => {
  let at = now;
  const f = fixture(undefined, () => at);
  const output: string[] = [];
  const handle = f.transport.open(f.options);
  handle.onOutput(data => output.push(new TextDecoder().decode(data)));
  try {
    const { id, body } = await nextSend(f, 0);
    const binding = { ...f.target, terminal: body.terminal, op: "terminal_output", expiresAt: now + TERMINAL_FRAME_MS } as const;
    await f.receive({ ...binding, replyTo: id, attachment: terminalHandle(), start: 0, end: 0 });
    handle.attach(0);
    const attach = await nextSend(f, 1);
    const attachment = terminalHandle();
    at += TERMINAL_FRAME_MS - 100;
    f.state.current = "identity_busy";
    await f.receive({ ...binding, replyTo: attach.id, attachment, start: 0, end: 0 });
    await f.receive({ ...binding, attachment, offset: 0, data: bytes("first") });
    expect(output).toEqual([]);
    at += 200; // The reply was verified before its timeout. The pause is still within budget.
    f.state.current = "current";
    await f.receive({ ...binding, expiresAt: at + 1000, attachment, offset: 5, data: bytes("second") });
    expect(output).toEqual(["first", "second"]);
  } finally { f.transport.stop(); }
});

test("busy delays admission and retries the same input before sending buffered bytes", async () => {
  const f = delayedRelay(150);
  const handle = f.transport.open(f.options);
  try {
    await Promise.resolve();
    await f.advance(150);
    f.withhold(true);
    expect(handle.input(utf8.encode("first"))).toBe(true);
    expect(handle.input(utf8.encode("second"))).toBe(true);
    const first = f.attempts.at(-1)!;
    expect(first.body.op).toBe("terminal_input");
    f.withhold(false);
    expect(f.relay.receive({ v: 0, t: "error", code: "busy", id: first.id, retryAfterMs: 100 })).toBe(true);
    await f.advance(600);
    expect(f.received.filter(body => body.op === "terminal_input")).toHaveLength(0);
    await nextRetry();
    expect(f.attempts.at(-1)).toEqual(first);
    await f.advance(600);
    expect(f.received.filter(body => body.op === "terminal_input").map(body => body.data)).toEqual([bytes("first"), bytes("second")]);
  } finally { f.stop(); }

  async function nextRetry() {
    const deadline = AbortSignal.timeout(2_000);
    while (f.attempts.length < 3) {
      deadline.throwIfAborted();
      await Bun.sleep(5);
    }
  }
});

function fixture(probeMs?: number, clock = () => now) {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(client, keys.account), 1)], { account: keys.account });
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
  const target = {
    thread: newThread(keys.account, machine.device).thread, machine: machine.device, project: "prj_example",
    epoch: 3, instance: terminalHandle(),
  };
  const sent: Array<{ id: string; body: TerminalRequest; raw: DeviceDirect }> = [];
  const state: { current: TerminalAvailability; write: boolean } = { current: "current", write: true };
  const logs: string[] = [];
  const transport = new LiveTerminalTransport({
    log: line => logs.push(line),
    resolve: () => target,
    current: () => state.current,
    send: (to, id, body, admitted) => {
      const raw = JSON.parse(buildTerminalMessage(list, client, to, body, id)) as DeviceDirect;
      expect(openTerminalMessage(raw, list, machine, clock()).body).toEqual(body);
      sent.push({ id, body, raw });
      if (state.write && admitted) queueMicrotask(admitted);
      return state.write;
    },
    open: async raw => openTerminalMessage(raw, list, client, clock()),
  }, clock, probeMs);
  const options = {
    threadId: target.thread, machineId: target.machine, instance: target.instance, cols: 80, rows: 24,
  };
  const sign = (body: TerminalReply) => JSON.parse(buildTerminalMessage(list, machine, client.device, body)) as DeviceDirect;
  const receive = (body: TerminalReply) => transport.receive(sign(body));
  const otherThread = newThread(keys.account, machine.device).thread;
  return { target, otherThread, transport, state, sent, options, sign, receive, logs };
}

async function nextSend(f: ReturnType<typeof fixture>, index: number) {
  const deadline = Date.now() + 2_000;
  while (!f.sent[index] && Date.now() < deadline) await Bun.sleep(5);
  const result = f.sent[index];
  if (!result) throw new Error("Expected signed terminal send");
  return result;
}

test("logs an authenticated rejection without its request ID", async () => {
  const f = fixture();
  const handle = f.transport.open(f.options);
  try {
    const { id, body } = await nextSend(f, 0);
    await f.receive({
      ...f.target, terminal: body.terminal, op: "terminal_output",
      replyTo: terminalEnvelopeId(), error: "stale", expiresAt: now + 2_500,
    });
    expect(f.logs).toEqual([]);
    await f.receive({
      ...f.target, terminal: body.terminal, op: "terminal_output",
      replyTo: id, error: "stale", expiresAt: now + 2_500,
    });
    expect(f.logs).toEqual(["terminal link lost cause=writer_rejected kind=create error=stale"]);
  } finally { handle.detach(); }
});

test("matches a signed open and exact writer binding before routing output to either tab", async () => {
  const f = fixture();
  const outputA: string[] = [];
  const outputB: string[] = [];
  const a = f.transport.open(f.options);
  const b = f.transport.open(f.options);
  a.onOutput(data => outputA.push(new TextDecoder().decode(data)));
  b.onOutput(data => outputB.push(new TextDecoder().decode(data)));
  try {
    await Bun.sleep(0);
    const [openA, openB] = f.sent;
    expect(openA!.body).toMatchObject({ ...f.target, op: "terminal_open", cols: 80, rows: 24 });
    expect(openA!.body.terminal).not.toBe(openB!.body.terminal);
    const attachment = terminalHandle();
    const start = { ...f.target, terminal: openA!.body.terminal, expiresAt: now + 2500 };
    const reply = { ...start, op: "terminal_output", replyTo: openA!.id, attachment, start: 0, end: 0 } as const;
    const stream = { ...start, op: "terminal_output", attachment, offset: 0, data: bytes("first tab") } as const;
    await f.receive(stream);
    await f.receive({ ...reply, replyTo: terminalEnvelopeId() });
    await f.receive({ ...reply, terminal: openB!.body.terminal });
    for (const override of [
      { epoch: 4 }, { project: "prj_other" }, { instance: terminalHandle() }, { thread: f.otherThread },
      { expiresAt: now }, { expiresAt: now + 10001 },
    ]) {
      await f.receive({ ...reply, ...override });
    }
    const forged = f.sign(reply);
    forged.cmd.sig = f.sign(reply).cmd.sig;
    await f.transport.receive(forged);
    expect(a.input(utf8.encode("blocked"))).toBe(false);
    expect(outputA).toEqual([]);
    expect(outputB).toEqual([]);
    await f.receive(reply);
    await f.receive({ ...stream, terminal: openB!.body.terminal });
    await f.receive(stream);
    await f.receive(stream);
    expect(outputA).toEqual(["first tab"]);
    expect(outputB).toEqual([]);
    expect(a.input(utf8.encode("private fixture input"))).toBe(true);
    a.resize(120, 30);
    await Promise.resolve();
    a.close();
    await Promise.resolve();
    expect(f.sent.slice(2).map(({ body }) => body)).toEqual([
      expect.objectContaining({ op: "terminal_input", attachment, seq: 0 }),
      expect.objectContaining({ op: "terminal_resize", attachment, seq: 1, cols: 120, rows: 30 }),
      expect.objectContaining({ op: "terminal_close", attachment, seq: 2 }),
    ]);
    expect(JSON.stringify(f.sent.map(({ raw }) => raw))).not.toContain(bytes("private fixture input"));
  } finally {
    f.transport.stop();
  }
});

test("recovers a missing final byte from the recorded cursor and drops uncertain keystrokes", async () => {
  const f = fixture();
  const tabs = createTerminalTabs({
    threadId: f.target.thread, transport: f.transport, connection: () => "connected",
    machine: () => ({ id: f.target.machine, online: true, terminalInstance: f.target.instance }),
    schedule: immediateFirstRetry,
  });
  try {
    const added = tabs.add();
    if (!added.ok) throw Error("fixture open failed");
    const id = added.id;
    const output: string[] = [];
    let ended = 0;
    tabs.attachSink(id, {
      write: data => output.push(new TextDecoder().decode(data)),
      reset: () => output.splice(0),
      gap: (from, to) => output.push(`gap ${from} ${to}`),
      end: () => ended++,
    });
    await Bun.sleep(0);
    const open = f.sent[0]!;
    const binding = { ...f.target, terminal: open.body.terminal, expiresAt: now + 1000 };
    const attachment = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: open.id, attachment, start: 0, end: 0 });
    await f.receive({ ...binding, op: "terminal_output", attachment, offset: 0, data: bytes("abc") });
    f.state.write = false;
    tabs.input(id, utf8.encode("uncertain"));
    f.state.write = true;
    await f.receive({ ...binding, op: "terminal_output", attachment, offset: 4, data: bytes("gap") });
    expect(tabs.getSnapshot().tabs[0]?.inputNotice).toBe("clear_input");
    await Bun.sleep(0);
    const attach = f.sent.at(-1)!;
    expect(attach.body).toMatchObject({ op: "terminal_open", after: 3, terminal: binding.terminal });
    f.transport.unavailable(open.id);
    const next = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: attach.id, attachment: next, start: 5, end: 8 });
    await f.receive({ ...binding, op: "terminal_output", attachment, offset: 3, data: bytes("old") });
    await f.receive({ ...binding, op: "terminal_output", attachment: next, gapFrom: 3, gapTo: 5 });
    const exit = { ...binding, op: "terminal_exit", attachment: next, end: 8, code: 0, signal: null, reason: "exited" } as const;
    await f.receive(exit);
    expect(ended).toBe(0);
    const replay = f.sent.at(-1)!;
    expect(replay.body).toMatchObject({ op: "terminal_open", after: 5 });
    const finalAttachment = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: replay.id, attachment: finalAttachment, start: 5, end: 8 });
    await f.receive({ ...binding, op: "terminal_output", attachment: finalAttachment, offset: 5, data: bytes("end") });
    await f.receive({ ...exit, attachment: finalAttachment });
    expect(output).toEqual(["abc", "gap 3 5", "end"]);
    expect(ended).toBe(1);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "exited", exit: { code: 0 } });
    expect(f.sent.filter(({ body }) => body.op === "terminal_input")).toHaveLength(1);
  } finally {
    tabs.dispose();
    f.transport.stop();
  }
});

test("invalidates permission or instance changes before delivering more bytes", async () => {
  const f = fixture();
  const handle = f.transport.open(f.options);
  const errors: string[] = [];
  handle.onError(error => errors.push(error));
  let output = 0;
  handle.onOutput(() => { output++; });
  try {
    await Bun.sleep(0);
    const open = f.sent[0]!;
    f.state.current = "stale";
    f.transport.recheck();
    await f.receive({
      ...f.target, terminal: open.body.terminal, expiresAt: now + 1000, op: "terminal_output",
      replyTo: open.id, attachment: terminalHandle(), start: 0, end: 0,
    });
    expect(handle.input(utf8.encode("stale"))).toBe(false);
    expect(errors).toEqual(["stale"]);
    expect(output).toBe(0);
    expect(f.sent).toHaveLength(1);
  } finally {
    f.transport.stop();
  }
});

test("probes an idle attachment when only the writer sees a dropped output frame", async () => {
  const f = fixture(50);
  const handle = f.transport.open(f.options);
  const output: string[] = [];
  handle.onOutput(data => output.push(new TextDecoder().decode(data)));
  try {
    const open = await nextSend(f, 0);
    const binding = { ...f.target, terminal: open.body.terminal, expiresAt: now + 1000 };
    const old = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: open.id, attachment: old, start: 0, end: 0 });
    await f.receive({ ...binding, op: "terminal_output", attachment: old, offset: 0, data: bytes("abc") });
    expect(handle.input(utf8.encode("unconfirmed"))).toBe(true);

    const retry = await nextSend(f, 2);
    expect(retry.body).toMatchObject({ op: "terminal_open", terminal: binding.terminal, after: 3 });
    const fresh = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: retry.id, attachment: fresh, start: 0, end: 6 });
    await f.receive({ ...binding, op: "terminal_output", attachment: old, offset: 3, data: bytes("old") });
    await f.receive({ ...binding, op: "terminal_output", attachment: fresh, offset: 3, data: bytes("def") });
    expect(output).toEqual(["abc", "def"]);
    expect(f.sent.filter(({ body }) => body.op === "terminal_input")).toHaveLength(1);
  } finally { f.transport.stop(); }
});

test("a close rejected after socket admission retries until a signed exit", async () => {
  const f = fixture();
  const handle = f.transport.open(f.options);
  try {
    const open = await nextSend(f, 0);
    const binding = { ...f.target, terminal: open.body.terminal, expiresAt: now + 1000 };
    const old = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: open.id, attachment: old, start: 0, end: 0 });
    handle.close();
    expect(f.sent[1]?.body).toMatchObject({ op: "terminal_close", attachment: old, seq: 0 });
    expect(handle.input(utf8.encode("closed tab"))).toBe(false);
    f.state.current = { offline: "relay" };
    f.transport.unavailable(f.sent[1]!.id);
    f.state.current = "current";
    f.transport.recheck();

    const reopen = await nextSend(f, 2);
    expect(reopen.body).toMatchObject({ op: "terminal_open", terminal: binding.terminal, after: 0 });
    const fresh = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: reopen.id, attachment: fresh, start: 0, end: 3 });
    expect(f.sent[3]?.body).toMatchObject({ op: "terminal_close", attachment: fresh, seq: 0 });
    await f.receive({ ...binding, op: "terminal_exit", attachment: fresh, end: 3, code: null, signal: "SIGHUP", reason: "closed" });
    f.transport.unavailable(f.sent[3]!.id);
    f.transport.recheck();
    await Bun.sleep(300);
    expect(f.sent).toHaveLength(4);
  } finally { f.transport.stop(); }
});

test("typing during a healthy idle probe waits for the new attachment without losing bytes", async () => {
  const f = fixture(50);
  const tabs = createTerminalTabs({
    threadId: f.target.thread, transport: f.transport, connection: () => "connected",
    machine: () => ({ id: f.target.machine, online: true, terminalInstance: f.target.instance }),
  });
  try {
    const tab = tabs.add();
    if (!tab.ok) throw new Error("fixture open failed");
    const open = await nextSend(f, 0);
    const binding = { ...f.target, terminal: open.body.terminal, expiresAt: now + 1000 };
    await f.receive({ ...binding, op: "terminal_output", replyTo: open.id, attachment: terminalHandle(), start: 0, end: 0 });
    const probe = await nextSend(f, 1);
    const input = utf8.encode("pwd\n");
    expect(tabs.input(tab.id, input)).toMatchObject({ accepted: input.length, dropped: 0 });
    expect(f.sent).toHaveLength(2);
    const fresh = terminalHandle();
    await f.receive({ ...binding, op: "terminal_output", replyTo: probe.id, attachment: fresh, start: 0, end: 0 });
    await Promise.resolve();
    expect(f.sent.filter(({ body }) => body.op === "terminal_input").map(({ body }) => body)).toEqual([
      expect.objectContaining({ attachment: fresh, data: b64u(input) }),
    ]);
  } finally { tabs.dispose(); f.transport.stop(); }
});
