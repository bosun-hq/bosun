import { expect, test } from "bun:test";
import { CommandError, parseCommandBody } from "./commands.ts";
import { relayEndpoint } from "./relay-client.ts";

const code = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e instanceof CommandError ? e.code : String(e); }
  return "ok";
};

test("command bodies are validated at the entry point", () => {
  expect(parseCommandBody({ op: "send", thread: "t", text: "x", delivery: "steer", expectedRun: "run_1" })).toMatchObject({ delivery: "steer" });
  expect(parseCommandBody({ op: "send", thread: "t", text: "x", delivery: "queue", notAfter: 123_456 })).toEqual({
    op: "send", thread: "t", text: "x", delivery: "queue", notAfter: 123_456,
  });
  expect(parseCommandBody({ op: "send", thread: "t", text: "x", delivery: "new" })).toEqual({
    op: "send", thread: "t", text: "x", delivery: "new",
  });
  for (const bad of [null, -1, 1.5, Number.NaN, "123", true]) {
    expect(code(() => parseCommandBody({ op: "send", thread: "t", text: "x", delivery: "queue", notAfter: bad }))).toBe("invalid");
  }
  expect(code(() => parseCommandBody({ op: "send", thread: "t", text: "x", delivery: "steer" }))).toBe("invalid");
  expect(code(() => parseCommandBody({ op: "send", thread: "t", text: "x", delivery: "later" }))).toBe("invalid");
  expect(parseCommandBody({ op: "thread_create", thread: "t", nonce: "AAAA", project: "prj_a", runtime: "claude" })).toEqual({
    op: "thread_create", thread: "t", nonce: "AAAA", project: "prj_a", runtime: "claude", mode: "approval_required",
  });
  expect(code(() => parseCommandBody({ op: "thread_create", thread: "t", nonce: "AAAA", project: "/abs/path", runtime: "claude" }))).toBe("invalid");
  expect(code(() => parseCommandBody({ op: "thread_create", thread: "t", project: "prj_a", runtime: "claude" }))).toBe("invalid");
  expect(code(() => parseCommandBody({ op: "approve", thread: "t", request: "r", decision: "yes", bind: "b" }))).toBe("invalid");
  expect(code(() => parseCommandBody({ op: "answer", thread: "t", item: "i", request: "r", bind: "b", answer: {}, origin: "agent" }))).toBe("invalid");
  expect(code(() => parseCommandBody({ op: "task_spawn", thread: "t" }))).toBe("unsupported_op");
  expect(parseCommandBody({ op: "queue_edit", thread: "t", queuedItem: "msg_1", promote: true, expectedRun: "run_1" })).toMatchObject({ action: "promote" });
  expect(parseCommandBody({ op: "queue_edit", thread: "t", queuedItem: "msg_1", retry: true })).toMatchObject({ action: "retry" });
});

test("an answer carries decline only as true, and an older body parses as before", () => {
  const body = { op: "answer", thread: "t", item: "i", request: "r", bind: "b", answer: {}, origin: "user" };
  expect(parseCommandBody(body)).toEqual({ ...body, op: "answer", origin: "user" });
  expect(parseCommandBody({ ...body, decline: true })).toEqual({ ...body, op: "answer", origin: "user", decline: true });
  for (const decline of [false, null, "true", 1, {}]) expect(code(() => parseCommandBody({ ...body, decline }))).toBe("invalid");
});

test("relay endpoint defaults to /ws and refuses other schemes", () => {
  expect(relayEndpoint("wss://relay.example")).toBe("wss://relay.example/ws");
  expect(relayEndpoint("ws://127.0.0.1:9/ws")).toBe("ws://127.0.0.1:9/ws");
  expect(() => relayEndpoint("https://relay.example")).toThrow();
  expect(() => relayEndpoint("ws://relay.example")).toThrow();
});

test("relay mode needs an explicit opt-in while relays authenticate with a shared token (§11.6, #59)", async () => {
  const { relaySettings } = await import("./daemon.ts");
  const { bosunPaths } = await import("./config.ts");
  const paths = bosunPaths("/nonexistent-bosun-home");
  const env = { BOSUN_RELAY_URL: "ws://127.0.0.1:1/ws", BOSUN_RELAY_TOKEN: "t" };
  expect(await relaySettings(paths, {}, null)).toBeNull();
  await expect(relaySettings(paths, env, null)).rejects.toThrow(/BOSUN_SHARED_TOKEN_RELAY=1/);
  expect(await relaySettings(paths, { ...env, BOSUN_SHARED_TOKEN_RELAY: "1" }, null)).toEqual({ url: env.BOSUN_RELAY_URL, token: "t" });
});
