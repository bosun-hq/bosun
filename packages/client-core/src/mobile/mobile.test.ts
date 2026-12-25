import { expect, test } from "bun:test";
import type { BosunDataSource } from "../index.ts";
import { WEB_AUTH_SESSION_KEY } from "../web-session-auth.ts";
import {
  detectMobileShellChannel, mobileLinkRoute, MobileAuthStore, MobileDeviceKeys, MobilePush, MobileRecoverySyncStore, MobileShell,
  type MobilePushSession,
} from "./index.ts";

type Call = { id: number; method: string; params: Record<string, unknown> };
type Answer = (params: Record<string, unknown>, call: Call) => unknown;

/** A shell whose native side is a table of answers. */
function fakeShell(answers: Record<string, Answer> = {}) {
  let receive = (_message: string) => {};
  const calls: Call[] = [];
  const emit = (event: string, fields: Record<string, unknown> = {}) => receive(JSON.stringify({ event, ...fields }));
  const shell = new MobileShell({
    listen: next => {
      receive = next;
    },
    post: message => {
      const call = JSON.parse(message) as Call;
      calls.push(call);
      queueMicrotask(async () => {
        try {
          const result = await answers[call.method]?.(call.params, call);
          receive(JSON.stringify({ id: call.id, ok: true, result: result ?? null }));
        } catch (error) {
          receive(JSON.stringify({ id: call.id, ok: false, code: "failed", error: (error as Error).message }));
        }
      });
    },
  });
  return { shell, calls, emit, methods: () => calls.map(call => call.method) };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test("only the iOS shell's own channel counts as a shell", () => {
  expect(detectMobileShellChannel(undefined)).toBeNull();
  expect(detectMobileShellChannel({})).toBeNull();
  expect(detectMobileShellChannel({ webkit: { messageHandlers: {} } })).toBeNull();
  const posted: string[] = [];
  const scope: NonNullable<Parameters<typeof detectMobileShellChannel>[0]> = {
    webkit: { messageHandlers: { bosunShell: { postMessage: message => void posted.push(message) } } },
  };
  const channel = detectMobileShellChannel(scope)!;
  const received: string[] = [];
  channel.listen(message => received.push(message));
  channel.post("out");
  scope.__bosunShellReceive!("in");
  expect([posted, received]).toEqual([["out"], ["in"]]);
});

test("a refused call rejects with the shell's code", async () => {
  const { shell } = fakeShell({ "app.start": () => ({ version: "1.2.3", build: "4", launchUrl: null }), "browser.open": () => { throw new Error("no"); } });
  expect(await shell.start()).toEqual({ version: "1.2.3", build: "4", launchUrl: null });
  await expect(shell.openExternal("https://example.test")).rejects.toMatchObject({ code: "failed", message: "no" });
});

test("a request uploads in parts and streams the answer", async () => {
  const body = new Uint8Array(400_000).map((_, index) => index % 251);
  const uploaded: Buffer[] = [];
  const fake = fakeShell({
    "http.write": ({ request, data, end }) => {
      uploaded.push(Buffer.from(data as string, "base64"));
      if (!end) return;
      queueMicrotask(() => {
        fake.emit("http.response", { request, status: 201, headers: [["X-Test", "yes"], ["bad name", "ignored"]] });
        fake.emit("http.data", { request, data: Buffer.from("héllo ").toString("base64") });
        fake.emit("http.data", { request, data: Buffer.from("wörld").toString("base64") });
        fake.emit("http.end", { request });
      });
    },
  });
  const response = await fake.shell.fetch("https://api.example.test/upload", {
    method: "POST", body, credentials: "include", redirect: "error", headers: { "Content-Type": "application/test" },
  });
  expect([response.status, response.headers.get("x-test"), await response.text()]).toEqual([201, "yes", "héllo wörld"]);
  expect(uploaded.length).toBeGreaterThan(1);
  expect(Buffer.concat(uploaded).equals(Buffer.from(body))).toBe(true);
  expect(fake.calls[0]).toMatchObject({
    method: "http.start",
    params: { url: "https://api.example.test/upload", method: "POST", credentials: true, redirect: "error", hasBody: true },
  });
  expect((fake.calls[0]!.params.headers as string[][]).find(([name]) => name === "content-type")).toEqual(["content-type", "application/test"]);
});

test("a request without credentials says so, a 204 has no body, and a failed one rejects like fetch", async () => {
  const fake = fakeShell({
    "http.start": ({ request, url }) => void queueMicrotask(() => {
      if (String(url).endsWith("/broken")) return fake.emit("http.error", { request });
      fake.emit("http.response", { request, status: 204, headers: [] });
      fake.emit("http.end", { request });
    }),
  });
  const empty = await fake.shell.fetch("https://api.example.test/");
  expect([empty.status, empty.body]).toEqual([204, null]);
  expect(fake.calls[0]!.params).toMatchObject({ credentials: false, hasBody: false });
  await expect(fake.shell.fetch("https://api.example.test/broken")).rejects.toBeInstanceOf(TypeError);
});

test("aborting a request stops it in the shell too", async () => {
  const fake = fakeShell();
  const abort = new AbortController();
  const pending = fake.shell.fetch("https://api.example.test/slow", { signal: abort.signal });
  await settle();
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(fake.methods()).toEqual(["http.start", "http.abort"]);
  await expect(fake.shell.fetch("https://api.example.test/", { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
});

test("a socket behaves like a WebSocket", async () => {
  const fake = fakeShell({ "ws.open": ({ url }) => { if (String(url).startsWith("ws:")) throw new Error("insecure"); } });
  const socket = fake.shell.openSocket("wss://relay.example.test/ws");
  const seen: unknown[] = [];
  socket.onopen = () => void seen.push("open");
  socket.onmessage = event => void seen.push(event.data);
  socket.onerror = () => void seen.push("error");
  socket.onclose = event => void seen.push([event.code, event.reason, event.wasClean]);
  expect(() => socket.send("early")).toThrow();
  const key = fake.calls[0]!.params.socket;
  fake.emit("ws.open", { socket: key });
  fake.emit("ws.message", { socket: key, data: "hi" });
  socket.send("hello");
  fake.emit("ws.close", { socket: key, code: 1006, reason: "" });
  fake.emit("ws.message", { socket: key, data: "late" });
  socket.send("late");
  expect(seen).toEqual(["open", "hi", "error", [1006, "", false]]);
  expect(fake.calls.filter(call => call.method === "ws.send").map(call => call.params.data)).toEqual(["hello"]);

  const refused = fake.shell.openSocket("ws://relay.example.test/ws");
  const code = await new Promise(resolve => {
    refused.onclose = event => resolve(event.code);
  });
  expect([code, refused.readyState]).toEqual([1006, 3]);
});

test("keys, recovery entries and the session pointer go to separate Keychain stores", async () => {
  const kept = new Map<string, unknown>();
  const slot = ({ store, name }: Record<string, unknown>) => `${store}/${name}`;
  const { shell } = fakeShell({
    "secret.get": params => kept.get(slot(params)) ?? null,
    "secret.set": params => void kept.set(slot(params), params.value),
    "secret.delete": params => void kept.delete(slot(params)),
  });
  const keys = new MobileDeviceKeys(shell);
  await keys.set("device-signing-key", "a");
  await keys.set("device-encryption-key", "b");
  await new MobileRecoverySyncStore(shell).set("recovery-sync-v1:acc", "c");
  const store = new MobileAuthStore(shell);

  await store.setSetting(null, WEB_AUTH_SESSION_KEY, { accountId: "acc" });
  expect(await store.getSetting(null, WEB_AUTH_SESSION_KEY)).toEqual({ accountId: "acc" });
  expect([...kept.keys()].sort()).toEqual([
    "device/device-encryption-key", "device/device-signing-key", "recovery/recovery-sync-v1:acc", "session/web-session",
  ]);
  await keys.clear();
  await store.setSetting(null, WEB_AUTH_SESSION_KEY, null);
  expect([...kept.keys()]).toEqual(["recovery/recovery-sync-v1:acc"]);
});

test("links open only pages of the app", () => {
  expect(mobileLinkRoute("bosun://threads")).toBe("/");
  expect(mobileLinkRoute("bosun://usage")).toBe("/usage");
  expect(mobileLinkRoute("bosun://thread/thr_1?item=itm_2")).toBe("/thread/thr_1?item=itm_2");
  for (const link of [null, "https://example.test", "bosun://thread/", "bosun://thread/a%2Fb", "bosun://other", "bosun://settings/x"]) {
    expect(mobileLinkRoute(link)).toBeNull();
  }
});

function pushSetup({ permission = "granted", token = "ab12" as string | null, supported = true } = {}) {
  const state = { permission, token, connection: "connected", outcome: "registered" };
  const registered: (string | null)[] = [];
  const listeners = new Set<(event: { type: "connection" }) => void>();
  const fake = fakeShell({
    "push.state": () => ({ permission: state.permission }),
    "push.request": () => ({ permission: (state.permission = state.permission === "default" ? "granted" : state.permission) }),
    "push.token": () => state.token,
  });
  const session = {
    accountId: "acc",
    connection: () => state.connection,
    subscribe: (listener: Parameters<BosunDataSource["subscribe"]>[0]) => {
      listeners.add(listener as never);
      return () => void listeners.delete(listener as never);
    },
    nativePushSupported: () => supported,
    registerNativePush: async (value: string | null) => {
      registered.push(value);
      return state.outcome;
    },
  } as unknown as MobilePushSession;
  const saved = new Map<string, string>();
  const preferences = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) };
  const push = new MobilePush(fake.shell, session, preferences);
  return { push, state, registered, fake, reconnect: () => listeners.forEach(listener => listener({ type: "connection" })) };
}

test("push is on only after the server confirmed this phone, and registers again on a new connection", async () => {
  const { push, registered, reconnect } = pushSetup();
  expect(push.enabled).toBe(false);
  await push.refresh();
  expect([push.enabled, registered]).toEqual([true, ["ab12"]]);
  await push.refresh();
  expect(registered).toHaveLength(1);
  reconnect();
  expect(push.enabled).toBe(false);
  await push.refresh();
  expect([push.enabled, registered]).toEqual([true, ["ab12", "ab12"]]);
  push.close();
});

test("push without a token, a permission or a server that supports it is never shown as on", async () => {
  for (const options of [{ token: null }, { permission: "denied" }, { supported: false }]) {
    const { push, registered } = pushSetup(options);
    await push.refresh();
    expect([push.enabled, registered.filter(Boolean)]).toEqual([false, []]);
    push.close();
  }
});

test("turning push off holds only once the server confirmed it", async () => {
  const { push, state, registered } = pushSetup();
  await push.refresh();
  state.outcome = "unavailable";
  expect(await push.setEnabled(false)).toBe(false);
  expect(push.enabled).toBe(true);
  state.outcome = "registered";
  expect(await push.setEnabled(false)).toBe(true);
  expect([push.enabled, registered.at(-1)]).toEqual([false, null]);
  state.outcome = "token_in_use";
  expect(await push.setEnabled(true)).toBe(false);
  expect([push.enabled, push.outcome]).toEqual([false, "token_in_use"]);
  push.close();
});

test("the system's question comes once, and signing out takes the phone off the server's list", async () => {
  const { push, fake, registered } = pushSetup({ permission: "default" });
  await push.askOnce();
  await push.askOnce();
  await push.refresh();
  expect(fake.methods().filter(method => method === "push.request")).toHaveLength(1);
  expect(push.enabled).toBe(true);
  await push.signOut();
  expect(registered.at(-1)).toBeNull();
  expect(fake.methods().at(-1)).toBe("push.clear");
});
