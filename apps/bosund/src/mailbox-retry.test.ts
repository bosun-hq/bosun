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
