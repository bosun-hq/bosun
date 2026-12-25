import { expect, test } from "bun:test";
import { addEntry, buildCommand, createAccount, createDevice, deviceSigner, DeviceList, genesisEntry, joinRequest } from "@bosun/identity";
import { MailboxRetry } from "./mailbox-retry.ts";

test("mailbox refusal retries only matching durable sealed bytes after a backoff", () => {
  const { keys } = createAccount();
  const list = new DeviceList(keys.account);
  const client = createDevice("client");
  const machine = createDevice("machine");
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
  const envelope = buildCommand({ list, from: machine, to: client.device, id: "sealed_result", body: { op: "command_result", replyTo: "request" } });
  const text = JSON.stringify(envelope);
  let now = 1_000;
  let woke = 0;
  const retry = new MailboxRetry(() => now, () => { woke++; });
  const sent: string[] = [];
  const send = () => retry.send(text, () => { sent.push(text); return true; });
  const error = { v: 0, t: "error", code: "mailbox_full", id: envelope.id, to: envelope.to };
  try {
    expect(retry.refused(error)).toBe(false);
    expect(send()).toBe(true);
    expect(retry.refused({ ...error, to: machine.device })).toBe(false);
    expect(retry.refused(error)).toBe(true);
    expect(send()).toBe(false);
    now += 1_000;
    retry.ready();
    expect(woke).toBe(1);
    expect(send()).toBe(true);
    expect(send()).toBe(false);
    expect(sent).toEqual([text, text]);
    retry.settled({ v: 0, t: "queued", id: envelope.id, to: envelope.to });
    expect(retry.refused(error)).toBe(false);
  } finally { retry.disconnect(); }
});

test("a long backlog goes out in parts as the relay answers, and waits while the outbox cannot be read", () => {
  const { keys } = createAccount();
  const list = new DeviceList(keys.account);
  const client = createDevice("client");
  const machine = createDevice("machine");
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
  const unsent = new Map(Array.from({ length: 50 }, (_, i) => {
    const id = `sealed_result_${i}`;
    return [id, JSON.stringify(buildCommand({ list, from: machine, to: client.device, id, body: { op: "command_result", replyTo: "request" } }))];
  }));
  const sent: string[] = [];
  let ready = false;
  const flush = () => {
    if (!ready) return false;
    retry.sendBacklog(unsent.values(), text => { sent.push((JSON.parse(text) as { id: string }).id); return true; });
  };
  const retry = new MailboxRetry(Date.now, flush);
  const answer = (id: string) => { unsent.delete(id); retry.settled({ v: 0, t: "queued", id, to: client.device }); };
  retry.sendBacklog(unsent.values(), text => { sent.push((JSON.parse(text) as { id: string }).id); return true; });
  expect(sent).toHaveLength(16);
  for (const id of sent.slice(0, 12)) answer(id);
  expect(sent).toHaveLength(16);
  ready = true;
  retry.ready();
  for (let i = 12; i < sent.length; i++) {
    expect(sent.length - i).toBeLessThanOrEqual(16);
    answer(sent[i]!);
  }
  expect(sent).toEqual(Array.from({ length: 50 }, (_, i) => `sealed_result_${i}`));
  expect(unsent.size).toBe(0);
});
