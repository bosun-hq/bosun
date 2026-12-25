import { b64u, fromB64u } from "./b64.ts";
import { ProtocolError } from "./errors.ts";
import type { CommandEnvelope } from "./types.ts";

export const MAX_DIRECT_BYTES = 16 * 1024;
export const MAX_PORT_FRAME_BYTES = 8 * 1024;
export const MAX_PORT_LISTENERS = 32;
export const PORT_REQUEST_MS = 10_000;
export const PORT_IDLE_MS = 30_000;
export const PORT_STREAM_MS = 10 * 60_000;

export interface DeviceDirect {
  v: 0;
  t: "device_direct";
  cmd: CommandEnvelope;
}

export interface DiscoveredPort {
  listener: string;
  port: number;
  expiresAt: number;
  /** Only in the answer to a list with `details`. */
  process?: { name: string; pid: number };
}

/** The machine's switch for §5.8. `locked` when only its operator can change it. */
export interface DevelopmentPortsState {
  enabled: boolean;
  locked?: true;
}

export function readDevelopmentPorts(value: unknown): DevelopmentPortsState | undefined {
  if (!value || typeof value !== "object" || !("enabled" in value) || typeof value.enabled !== "boolean") return undefined;
  return { enabled: value.enabled, ...("locked" in value && value.locked === true && { locked: true }) };
}

export interface PortLease {
  id: string;
  listener: string;
  expiresAt: number;
}

export type PortPreviewLease = PortLease & { hostFamily?: "ipv4" | "ipv6" };

export type PortError = "denied" | "stale" | "busy" | "unavailable";
type ThreadBody = { thread: string };
export type PortRequest = ThreadBody & (
  { op: "ports_list"; details?: true } |
  { op: "port_open" | "port_stop" | "port_preview_start"; listener: string; expiresAt: number } |
  { op: "port_preview_connect" | "port_preview_close"; preview: string; expiresAt: number }
);
export type PortReply = ThreadBody & { op: "port_reply"; replyTo: string } & (
  { listeners: DiscoveredPort[] } | { stream: PortLease } | { preview: PortPreviewLease } |
  { stopped: true } | { closed: true } | { error: PortError }
);
export type PortFrame = ThreadBody & { op: "port_stream"; listener: string; stream: string; seq: number } & (
  { kind: "data"; data: string } | { kind: "ack"; ack: number } | { kind: "fin" | "close" }
);
export type PortBody = PortRequest | PortReply | PortFrame;

export const portHandle = (): string => b64u(crypto.getRandomValues(new Uint8Array(16)));
export const directId = (): string => `tun_${portHandle()}`;

export function isDirectHandle(value: unknown): value is string {
  // 16 bytes, with zero padding bits in the final unpadded base64url character.
  return typeof value === "string" && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
}

export const isDirectId = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("tun_") && isDirectHandle(value.slice(4));

function invalid(): never {
  throw new ProtocolError("invalid", "invalid development port message");
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, ...fields: string[]): void {
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) invalid();
}

function uint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function listener(value: unknown): DiscoveredPort {
  const row = object(value);
  const named = Object.hasOwn(row, "process");
  exact(row, "listener", "port", "expiresAt", ...(named ? ["process"] : []));
  const { listener, port, expiresAt } = row;
  if (!isDirectHandle(listener) || !uint(port) || port < 1 || port > 65_535 || !uint(expiresAt)) return invalid();
  if (!named) return { listener, port, expiresAt };
  const process = object(row.process);
  exact(process, "name", "pid");
  const { name, pid } = process;
  if (typeof name !== "string" || !name || name.length > 128 || !uint(pid)) return invalid();
  return { listener, port, expiresAt, process: { name, pid } };
}

/** Shared closed payload schema. The caller verifies the signed checkpoint before performing work. */
export function parsePortBody(value: unknown): PortBody {
  const body = object(value);
  const { op, thread } = body;
  if (typeof thread !== "string" || !/^thr_[a-z2-7]{26}$/.test(thread)) return invalid();
  const common = ["op", "ckpt", "thread"];
  switch (op) {
    case "ports_list":
      if (body.details === true) {
        exact(body, ...common, "details");
        return { op, thread, details: true };
      }
      exact(body, ...common);
      return { op, thread };
    case "port_open":
    case "port_stop":
    case "port_preview_start": {
      exact(body, ...common, "listener", "expiresAt");
      const { listener, expiresAt } = body;
      if (!isDirectHandle(listener) || !uint(expiresAt)) return invalid();
      return { op, thread, listener, expiresAt };
    }
    case "port_preview_connect":
    case "port_preview_close": {
      exact(body, ...common, "preview", "expiresAt");
      const { preview, expiresAt } = body;
      if (!isDirectHandle(preview) || !uint(expiresAt)) return invalid();
      return { op, thread, preview, expiresAt };
    }
    case "port_reply": {
      const { replyTo } = body;
      if (!isDirectId(replyTo)) return invalid();
      const fields = [...common, "replyTo"];
      if (Object.hasOwn(body, "listeners")) {
        exact(body, ...fields, "listeners");
        if (!Array.isArray(body.listeners) || body.listeners.length > MAX_PORT_LISTENERS) return invalid();
        const listeners = body.listeners.map(listener);
        const ids = new Set(listeners.map(row => row.listener));
        if (ids.size !== listeners.length) return invalid();
        return { op, thread, replyTo, listeners };
      }
      if (Object.hasOwn(body, "stream") || Object.hasOwn(body, "preview")) {
        const field = Object.hasOwn(body, "stream") ? "stream" : "preview";
        exact(body, ...fields, field);
        const lease = object(body[field]);
        const hasFamily = field === "preview" && Object.hasOwn(lease, "hostFamily");
        exact(lease, "id", "listener", "expiresAt", ...(hasFamily ? ["hostFamily"] : []));
        const { id, listener, expiresAt } = lease;
        if (!isDirectHandle(id) || !isDirectHandle(listener) || !uint(expiresAt)) return invalid();
        if (field === "stream") return { op, thread, replyTo, stream: { id, listener, expiresAt } };
        if (!hasFamily) return { op, thread, replyTo, preview: { id, listener, expiresAt } };
        const { hostFamily } = lease;
        if (hostFamily !== "ipv4" && hostFamily !== "ipv6") return invalid();
        return { op, thread, replyTo, preview: { id, listener, expiresAt, hostFamily } };
      }
      if (Object.hasOwn(body, "stopped")) {
        exact(body, ...fields, "stopped");
        if (body.stopped !== true) return invalid();
        return { op, thread, replyTo, stopped: true };
      }
      if (Object.hasOwn(body, "closed")) {
        exact(body, ...fields, "closed");
        if (body.closed !== true) return invalid();
        return { op, thread, replyTo, closed: true };
      }
      exact(body, ...fields, "error");
      const { error } = body;
      if (error !== "denied" && error !== "stale" && error !== "busy" && error !== "unavailable") return invalid();
      return { op, thread, replyTo, error };
    }
    case "port_stream": {
      const { listener, stream, seq, kind } = body;
      if (!isDirectHandle(listener) || !isDirectHandle(stream) || !uint(seq)) return invalid();
      const fields = [...common, "listener", "stream", "seq", "kind"];
      const header = { op, thread, listener, stream, seq } as const;
      if (kind === "data") {
        exact(body, ...fields, "data");
        const { data } = body;
        if (typeof data !== "string" || data.length > Math.ceil(MAX_PORT_FRAME_BYTES * 4 / 3)) return invalid();
        const bytes = fromB64u(data);
        if (bytes.length < 1 || bytes.length > MAX_PORT_FRAME_BYTES) return invalid();
        return { ...header, kind, data };
      }
      if (kind === "ack") {
        exact(body, ...fields, "ack");
        if (!uint(body.ack)) return invalid();
        return { ...header, kind, ack: body.ack };
      }
      exact(body, ...fields);
      if (kind !== "fin" && kind !== "close") return invalid();
      return { ...header, kind };
    }
    default: return invalid();
  }
}
