// The scripted demo shell behind the terminal tab model: typing, echo, replay after hiding the panel.
import { expect, test } from "bun:test";
import { createFakeTerminalTransport } from "../../apps/client/src/data/fakeTerminal";
import { createTerminalTabs, type TerminalSink } from "../../apps/client/src/data/terminal";

const machine = { id: "mac-mini", online: true, terminalInstance: "AAAAAAAAAAAAAAAAAAAAAA" };
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const collect = () => {
  const out = { text: "", resets: 0 };
  const sink: TerminalSink = {
    write: (bytes) => { out.text += decoder.decode(bytes, { stream: true }); },
    gap: () => {},
    reset: () => { out.text = ""; out.resets++; },
  };
  return { out, sink };
};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("a tab opens a prompt, echoes typed input and answers a command", async () => {
  const tabs = createTerminalTabs({ threadId: "t1", transport: createFakeTerminalTransport(), machine: () => machine });
  const added = tabs.add({ cols: 80, rows: 24 });
  expect(added.ok).toBe(true);
  const id = added.ok ? added.id : "";
  const { out, sink } = collect();
  tabs.attachSink(id, sink);
  await tick();
  expect(out.text).toContain("pay-gateway");
  expect(tabs.getSnapshot().tabs[0]?.state).toBe("live");
  expect(tabs.input(id, encoder.encode("echo hi\r")).accepted).toBe(8);
  await tick();
  expect(out.text).toContain("echo hi\r\nhi\r\n");
});

test("hiding the panel keeps the terminal and showing it again replays the scrollback", async () => {
  const tabs = createTerminalTabs({ threadId: "t1", transport: createFakeTerminalTransport(), machine: () => machine });
  const added = tabs.add({ cols: 80, rows: 24 });
  const id = added.ok ? added.id : "";
  const first = collect();
  const stop = tabs.attachSink(id, first.sink);
  await tick();
  tabs.input(id, encoder.encode("pwd\r"));
  await tick();
  stop();
  tabs.setPanelVisible(false);
  tabs.setPanelVisible(true);
  const second = collect();
  tabs.attachSink(id, second.sink);
  await tick();
  expect(tabs.getSnapshot().tabs.length).toBe(1);
  expect(second.out.text).toContain("/Users/demo/work/pay-gateway");
});

test("a machine without terminal support adds no tab", async () => {
  const tabs = createTerminalTabs({ threadId: "t1", transport: createFakeTerminalTransport(),
    machine: () => ({ id: "m", online: true, inventorySeq: 1 }) });
  expect(tabs.add()).toEqual({ ok: false, reason: "unsupported" });
  expect(tabs.getSnapshot().tabs.length).toBe(0);
});
