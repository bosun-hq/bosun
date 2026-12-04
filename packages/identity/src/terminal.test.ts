import { expect, test } from "bun:test";
import { terminalEnvelopeId, terminalHandle, type TerminalOpen, type TerminalReply } from "@bosun/protocol";
import {
  addEntry, buildCommand, buildTerminalMessage, createAccount, createDevice, DeviceList,
  deviceSigner, genesisEntry, joinRequest, newThread, NonClientTerminalFrame, openTerminalMessage,
} from "./index.ts";

test("authenticated non-client terminal frames are rejected while clients can read veto errors", () => {
  const { keys } = createAccount();
  const client = createDevice("client");
  const writer = createDevice("machine");
  const requester = createDevice("machine");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(client, keys.account), 1)], { account: keys.account });
  list.append(addEntry(list, deviceSigner(client), joinRequest(writer, keys.account), 2));
  list.append(addEntry(list, deviceSigner(client), joinRequest(requester, keys.account), 3));
  const now = 10_000;
  const binding = {
    thread: newThread(keys.account, writer.device).thread, machine: writer.device, project: "prj_example",
    terminal: terminalHandle(), instance: terminalHandle(), epoch: 0, expiresAt: now + 1_000,
  };
  const id = terminalEnvelopeId();
  const open: TerminalOpen = { ...binding, op: "terminal_open", cols: 80, rows: 24 };
  const asMachine = (body: { op: string; [key: string]: unknown }) => ({
    v: 0, t: "device_direct", cmd: buildCommand({ list, from: requester, to: writer.device, id, body }),
  });

  expect(() => buildTerminalMessage(list, requester, writer.device, open, id)).toThrow();
  expect(() => openTerminalMessage(asMachine({ ...open }), list, writer, now)).toThrow(NonClientTerminalFrame);
  expect(() => openTerminalMessage(asMachine({
    ...binding, op: "terminal_input", attachment: terminalHandle(), seq: 0, data: "AA",
  }), list, writer, now)).toThrow(NonClientTerminalFrame);

  const denial: TerminalReply = { ...binding, op: "terminal_output", replyTo: id, error: "terminal_denied" };
  expect(() => buildTerminalMessage(list, writer, requester.device, denial)).toThrow();
  const raw = JSON.parse(buildTerminalMessage(list, writer, client.device, denial));
  expect(openTerminalMessage(raw, list, client, now).body).toEqual(denial);
});
