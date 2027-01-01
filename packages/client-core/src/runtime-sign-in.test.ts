import { afterEach, expect, test } from "bun:test";
import { openSealedBox } from "@bosun/crypto";
import { fromB64u } from "@bosun/protocol";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";
import { readRuntimeSignInCode } from "./index.ts";

afterEach(closeSessions);

test("signs an agent in from the browser with a key that only the machine can read", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  expect(session.machines().some(m => m.supportsRuntimeSignIn)).toBe(false);
  h.announce({ runtimeSignIn: true, gatewayModels: true });
  await until(() => session.machines().some(m => m.supportsRuntimeSignIn && m.supportsGatewayModels));

  const sent: Wire[] = [];
  let reply: Wire = { outcome: "accepted", disposition: "applied" };
  h.onCommand(envelope => {
    const { ckpt: _, ...body } = h.openBody(envelope);
    if (body.op !== "runtime_sign_in") return;
    sent.push(body);
    h.reply(envelope, reply);
  });
  const machine = h.machine.device;
  expect(await session.signInRuntime(machine, "claude", { method: "api_key", key: "sk-ant-test" })).toBeUndefined();
  const { sealed, expiresAt, ...rest } = sent[0]!;
  expect(rest).toEqual({ op: "runtime_sign_in", runtime: "claude", method: "api_key" });
  expect(Number(expiresAt)).toBeGreaterThan(Date.now());
  const plain = new TextDecoder().decode(openSealedBox(h.machine.box.secretKey, fromB64u(String(sealed))));
  expect(JSON.parse(plain)).toEqual({ request: machine, bind: "runtime_sign_in", value: "sk-ant-test" });

  const gateway = { key: "sk-test", url: "https://gateway.example.com", models: ["big", "small"] };
  await session.signInRuntime(machine, "codex", { method: "custom", ...gateway, test: true });
  const { sealed: box, expiresAt: __, ...asked } = sent[1]!;
  // The address is as secret as the key, so nobody on the way can send the key somewhere else.
  expect(asked).toEqual({ op: "runtime_sign_in", runtime: "codex", method: "custom", test: true });
  const opened = JSON.parse(new TextDecoder().decode(openSealedBox(h.machine.box.secretKey, fromB64u(String(box)))));
  expect(JSON.parse(opened.value)).toEqual(gateway);

  // Asking for its models keeps them secret too, and saves nothing.
  const list = (path?: string) => session.gatewayModels(machine, "claude", { key: "sk-test", url: gateway.url, ...(path && { path }) });
  reply = { ...reply, models: ["big", "v/small"] };
  expect(await list("/list")).toEqual(["big", "v/small"]);
  const { sealed: asking, expiresAt: ___, ...open } = sent.pop()!;
  expect(open).toEqual({ op: "runtime_sign_in", runtime: "claude", method: "models" });
  const value = JSON.parse(new TextDecoder().decode(openSealedBox(h.machine.box.secretKey, fromB64u(String(asking))))).value;
  expect(JSON.parse(value)).toEqual({ key: "sk-test", url: gateway.url, path: "/list" });
  reply = { ...reply, models: [] };
  await expect(list()).rejects.toThrow("没有返回模型列表");
  sent.pop();

  const signIn = { url: "https://auth.openai.com/codex/device", code: "AB-12", expiresAt: 5 };
  reply = { ...reply, signIn };
  expect(await session.signInRuntime(machine, "codex", { method: "chatgpt" })).toEqual(signIn);
  expect(sent[2]).not.toHaveProperty("sealed");

  reply = { outcome: "rejected", reason: "no_environment_key" };
  await expect(session.signInRuntime(machine, "codex", { method: "environment" })).rejects.toMatchObject({ code: "no_environment_key" });
});

test("only a page that is encrypted is offered for a code", () => {
  expect(() => readRuntimeSignInCode({ signIn: { url: "http://example.com", code: "A", expiresAt: 1 } })).toThrow();
  expect(readRuntimeSignInCode({})).toBeUndefined();
});
