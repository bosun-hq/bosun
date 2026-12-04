import {
  type DeviceDirect, directId, isDirectId, MAX_DIRECT_BYTES, parsePortBody, type PortBody, ProtocolError,
} from "@bosun/protocol";
import type { DeviceIdentity, Role } from "./account.ts";
import { authenticateCommand, buildCommand } from "./commands.ts";
import type { DeviceList } from "./device-list.ts";

function checkRoles(body: PortBody, from: Role, to: Role): void {
  const clientRequest = body.op !== "port_reply" && body.op !== "port_stream";
  if (from === to || (clientRequest && from !== "client") || (body.op === "port_reply" && from !== "machine")) {
    throw new ProtocolError("invalid", "invalid development port roles");
  }
}

export function buildPortMessage(list: DeviceList, from: DeviceIdentity, to: string, body: PortBody, id = directId()): string {
  list.requireOpen();
  if (!isDirectId(id)) throw new ProtocolError("invalid", "invalid direct id");
  checkRoles(body, list.requireActive(from.device).role, list.requireActive(to).role);
  // Validate caller-supplied fields before wrapping them in a signed envelope.
  parsePortBody({ ...body, ckpt: list.checkpoint() });
  const packet: DeviceDirect = { v: 0, t: "device_direct", cmd: buildCommand({ list, from, to, body, id }) };
  const text = JSON.stringify(packet);
  if (text.length > MAX_DIRECT_BYTES) throw new ProtocolError("invalid", "direct message too large");
  return text;
}

/** Authenticate envelopes on the live path and check the checkpoint for every message. */
export function openPortMessage(raw: unknown, list: DeviceList, me: DeviceIdentity,
  invalidFrame?: (sender: string, body: Record<string, unknown>) => void,
  invalidPreview?: (sender: string, lease: { thread: string; replyTo: string; listener: string; id: string }) => void) {
  if (!raw || typeof raw !== "object" || !("v" in raw) || raw.v !== 0 ||
      !("t" in raw) || raw.t !== "device_direct" || !("cmd" in raw) || Object.keys(raw).length !== 3 ||
      JSON.stringify(raw).length > MAX_DIRECT_BYTES) {
    throw new ProtocolError("invalid", "invalid direct message");
  }
  const { envelope, body: signed, sender } = authenticateCommand(raw.cmd, { list, me });
  if (!isDirectId(envelope.id)) throw new ProtocolError("invalid", "invalid direct id");
  let body: PortBody;
  try { body = parsePortBody(signed); }
  catch (error) {
    if (signed.op === "port_stream" && invalidFrame && sender.role !== me.role) {
      list.acceptCheckpoint(signed.ckpt);
      invalidFrame(sender.device, signed);
    }
    // Only a signed, checkpoint-verified and otherwise closed start reply supplies
    // enough authority to dispose of a lease with an invalid host-family hint.
    if (invalidPreview && me.role === "client" && sender.role === "machine" && signed.op === "port_reply") {
      const preview = signed.preview;
      if (preview && typeof preview === "object" && !Array.isArray(preview)) {
        const { id, listener, expiresAt } = preview as Record<string, unknown>;
        // Reuse the same decoder with the malformed hint removed. The signed
        // outer fields, handle encodings and original expiry still have to parse.
        const recovered = parsePortBody({ ...signed, preview: { id, listener, expiresAt } });
        if (recovered.op === "port_reply" && "preview" in recovered) {
          list.acceptCheckpoint(signed.ckpt);
          invalidPreview(sender.device, {
            thread: recovered.thread, replyTo: recovered.replyTo, listener: recovered.preview.listener, id: recovered.preview.id,
          });
        }
      }
    }
    throw error;
  }
  checkRoles(body, sender.role, list.requireActive(me.device).role);
  list.acceptCheckpoint(signed.ckpt);
  return { id: envelope.id, sender: sender.device, body };
}
