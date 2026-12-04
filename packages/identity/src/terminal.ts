import {
  type DeviceDirect, isTerminalEnvelopeId, MAX_DIRECT_BYTES, parseTerminalBody, ProtocolError,
  type TerminalBody, terminalEnvelopeId, TERMINAL_FRAME_MS,
} from "@bosun/protocol";
import type { DeviceIdentity, Role } from "./account.ts";
import { authenticateCommand, buildCommand } from "./commands.ts";
import type { DeviceList } from "./device-list.ts";

/** Authenticated non-client terminal traffic is dropped. Only the writer may audit the verified sender. */
export class NonClientTerminalFrame extends ProtocolError {
  constructor(readonly device: string) {
    super("terminal_denied", "Terminal frame from a non-client device");
  }
}

function requireDirection(body: TerminalBody, from: string, role: Role, to: string): void {
  const output = body.op === "terminal_output" || body.op === "terminal_exit";
  if (role !== (output ? "machine" : "client")) throw new ProtocolError("invalid", "Invalid terminal sender role");
  // Requests for another writer still authenticate so the addressed writer can reject them.
  if (output && body.machine !== from) throw new ProtocolError("invalid", "Invalid terminal writer");
  if (from === to) throw new ProtocolError("invalid", "Invalid terminal recipient");
}

export function buildTerminalMessage(
  list: DeviceList, from: DeviceIdentity, to: string, body: TerminalBody, id = terminalEnvelopeId(),
): string {
  list.requireOpen();
  if (!isTerminalEnvelopeId(id)) throw new ProtocolError("invalid", "Invalid terminal envelope ID");
  const sender = list.requireActive(from.device);
  requireDirection(body, from.device, sender.role, to);
  list.requireActive(to, sender.role === "client" ? "machine" : "client");
  parseTerminalBody({ ...body, ckpt: list.checkpoint() });
  const packet: DeviceDirect = { v: 0, t: "device_direct", cmd: buildCommand({ list, from, to, body: { ...body }, id }) };
  const text = JSON.stringify(packet);
  if (text.length > MAX_DIRECT_BYTES) throw new ProtocolError("invalid", "Terminal message too large");
  return text;
}

export function openTerminalMessage(raw: unknown, list: DeviceList, me: DeviceIdentity, now = Date.now()) {
  if (!raw || typeof raw !== "object" || !("v" in raw) || raw.v !== 0 ||
      !("t" in raw) || raw.t !== "device_direct" || !("cmd" in raw) || Object.keys(raw).length !== 3 ||
      JSON.stringify(raw).length > MAX_DIRECT_BYTES) {
    throw new ProtocolError("invalid", "Invalid terminal message");
  }
  const { envelope, body: signed, sender } = authenticateCommand(raw.cmd, { list, me });
  if (!isTerminalEnvelopeId(envelope.id)) throw new ProtocolError("invalid", "Invalid terminal envelope ID");
  if (list.requireActive(me.device).role === "machine" && sender.role !== "client") {
    throw new NonClientTerminalFrame(sender.device);
  }
  const body = parseTerminalBody(signed);
  requireDirection(body, sender.device, sender.role, me.device);
  list.requireActive(me.device, sender.role === "client" ? "machine" : "client");
  if (body.expiresAt <= now || body.expiresAt - now > TERMINAL_FRAME_MS) {
    throw new ProtocolError("invalid", "Expired terminal frame");
  }
  list.acceptCheckpoint(signed.ckpt);
  return { id: envelope.id, sender: sender.device, body };
}
