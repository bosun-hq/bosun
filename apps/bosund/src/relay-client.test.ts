import { afterEach, expect, test } from "bun:test";
import { RelayClient } from "./relay-client.ts";
import { until } from "./testing/e2e.ts";

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

/** A relay stand-in that closes the first `closes.length` sessions with the given codes. */
function server(closes: number[], token = "tok", reason = "test") {
  const hellos: Record<string, unknown>[] = [];
  const closeCodes: number[] = [];
  let n = 0;
  const srv = Bun.serve<undefined, never>({
    port: 0,
    fetch(req, s) {
      return s.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      close(_ws, code) { closeCodes.push(code); },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.t !== "hello") return;
        hellos.push(msg);
        if (msg.token !== token) return ws.close(4401, "unauthorized");
        ws.send(JSON.stringify({ v: 0, t: "welcome", device: msg.device }));
        const code = closes[n++];
        if (code !== undefined) setTimeout(() => ws.close(code, reason), 5);
        else ws.send(JSON.stringify({ v: 0, t: "mailbox_end", count: 0 }));
      },
    },
  });
  cleanup.push(() => srv.stop(true));
  return { url: `ws://127.0.0.1:${srv.port}`, hellos, closeCodes };
}

test("reconnects after 1013 and 1012, says hello every time, and never logs the URL or token", async () => {
  const s = server([1013, 1012]);
  const logs: string[] = [];
  const messages: unknown[] = [];
  let sessions = 0;
  const c = new RelayClient({
    url: s.url, token: "tok", deviceId: "dev_a", log: (l) => logs.push(l),
    onSession: () => sessions++, onMessage: (m) => messages.push(m), minDelayMs: 5, maxDelayMs: 20,
  });
  cleanup.push(() => c.stop());
  c.start();
  await until(() => messages.length === 1, 4000, "third session");
  expect(sessions).toBe(3);
  expect(s.hellos.map((h) => [h.device, h.token])).toEqual([["dev_a", "tok"], ["dev_a", "tok"], ["dev_a", "tok"]]);
  expect(logs).toContain("relay disconnected code=1013 cause=unclassified");
  expect(logs).toContain("relay disconnected code=1012 cause=unclassified");
  expect(c.connected).toBe(true);
  const text = logs.join("\n");
  expect(text.includes("127.0.0.1")).toBe(false);
  expect(text.includes("tok")).toBe(false);
});

test("reports the known heartbeat close and keeps arbitrary close reasons private", async () => {
  for (const reason of ["heartbeat timeout", "private-fixture-reason"]) {
    const s = server([1001], "tok", reason);
    const logs: string[] = [];
    const c = new RelayClient({
      url: s.url, token: "tok", deviceId: "dev_a", log: line => logs.push(line),
      onSession: () => {}, onMessage: () => {},
    });
    cleanup.push(() => c.stop());
    c.start();
    await until(() => logs.some(line => line.startsWith("relay disconnected")), 2_000, "relay close");
    const cause = reason === "heartbeat timeout" ? "heartbeat_timeout" : "unclassified";
    expect(logs).toContain(`relay disconnected code=1001 cause=${cause}`);
    expect(logs.join("\n")).not.toContain(reason);
    c.stop();
  }
});

test("a refused token backs off for a minute instead of hammering the relay", async () => {
  const s = server([], "right");
  const logs: string[] = [];
  const c = new RelayClient({
    url: s.url, token: "wrong", deviceId: "dev_b", log: (l) => logs.push(l),
    onSession: () => {}, onMessage: () => {}, minDelayMs: 5, maxDelayMs: 20,
  });
  cleanup.push(() => c.stop());
  c.start();
  await until(() => logs.some((l) => l.includes("refused authentication")), 2000, "4401");
  await Bun.sleep(100);
  expect(s.hellos.length).toBe(1);
  expect(c.connected).toBe(false);
});

test("stopping a relay session sends a normal close and prevents reconnection", async () => {
  const s = server([]);
  const c = new RelayClient({
    url: s.url, token: "tok", deviceId: "dev_a", log: () => {},
    onSession: () => {}, onMessage: () => {}, minDelayMs: 5, maxDelayMs: 20,
  });
  cleanup.push(() => c.stop());
  c.start();
  await until(() => c.connected, 2000, "relay session");
  c.stop();
  await until(() => s.closeCodes.length > 0, 2000, "normal close");
  await Bun.sleep(60);
  expect(s.closeCodes).toEqual([1000]);
  expect(s.hellos).toHaveLength(1);
});
