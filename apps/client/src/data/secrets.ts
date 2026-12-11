// Which deliveries a secret request offers (docs/protocol.md §3.3 secret_request). One place for
// the card, the store and the fake, so they cannot disagree.
import { isDeviceId } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import { clockText } from "./reset-time";
import type { Runtime, SecretDelivery, SecretItem, SecretRequestBinding } from "./types";
import { runtimeById } from "./runtime-registry";

export type SecretRecordContext = { writer: string; runtime: Runtime; delegated?: boolean };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const deadline = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
  ? value : undefined;

export function waitingSecretBinding(body: RecordBody): SecretRequestBinding | undefined {
  const { request, bind, runtimeGen, runtimeEpoch, expiresAt } = body.data;
  if (body.kind !== "secret_request" || body.status !== "waiting" || !deadline(expiresAt) ||
      typeof request !== "string" || !request || typeof bind !== "string" || !bind ||
      typeof runtimeGen !== "string" || !runtimeGen ||
      (runtimeEpoch !== undefined && (typeof runtimeEpoch !== "number" || !Number.isSafeInteger(runtimeEpoch) || runtimeEpoch < 0))) return;
  return { request, bind, runtimeGen, ...(runtimeEpoch !== undefined && { runtimeEpoch }) };
}

export const sameSecretBinding = (a: SecretRequestBinding, b: SecretRequestBinding) =>
  a.request === b.request && a.bind === b.bind && a.runtimeGen === b.runtimeGen &&
  (a.runtimeEpoch ?? 0) === (b.runtimeEpoch ?? 0);

/** The runtime a secret is for, where that runtime's login takes one. */
function loginRuntime(id: unknown): { runtime: Runtime } | null {
  const runtime = runtimeById(id);
  return runtime?.secretLogin ? { runtime: runtime.label } : null;
}

/** A saved card never receives the sealed value, binding, or client id. */
export function projectSecret(body: RecordBody, context?: SecretRecordContext, now = Date.now()): SecretItem | undefined {
  const { data, status } = body;
  if (!context || !isDeviceId(context.writer) ||
      typeof data.label !== "string" || !data.label.trim() || typeof data.ttlSec !== "number" ||
      !Number.isSafeInteger(data.ttlSec) || data.ttlSec <= 0) return;
  const targetMatches = data.target === context.writer;
  if (!targetMatches && !(context.delegated && status === "waiting")) return;
  const expiresAt = deadline(data.expiresAt);
  const resolution = object(data.resolution);
  const delivery = resolution.delivery;
  const deleteAt = deadline(resolution.deleteAt);
  const provided: SecretItem["provided"] = deleteAt && (delivery === "use" || delivery === "runtime_login" || delivery === "file")
    ? { delivery, ...(delivery !== "runtime_login" && { deleteAt, deleteIn: `于 ${clockText(deleteAt)} 删除` }) }
    : undefined;
  let state: SecretItem["state"];
  let binding: SecretRequestBinding | undefined;
  switch (status) {
    case "waiting":
      binding = targetMatches ? waitingSecretBinding(body) : undefined;
      if (!binding && !context.delegated) return;
      state = expiresAt !== undefined && expiresAt <= now ? "expired" : "waiting";
      break;
    case "completed":
      if (!provided) return;
      state = provided.deleteAt !== undefined && provided.deleteAt <= now ? "expired" : "saved";
      break;
    case "declined":
      state = "declined";
      break;
    case "cancelled":
      state = data.reason === "deleted" ? "deleted" : data.reason === "expired" ? "expired" : "cancelled";
      break;
    default: return;
  }
  const consumer = object(data.consumer);
  const login = object(data.login);
  return {
    kind: "secret", id: body.item, machine: context.writer, runtime: context.runtime,
    label: data.label, reason: status !== "cancelled" && typeof data.reason === "string" ? data.reason : "",
    ...(typeof data.url === "string" && { url: data.url }),
    consumer: consumer.kind === "http" && typeof consumer.host === "string" && consumer.host
      ? { kind: "http", host: consumer.host } : null,
    login: loginRuntime(login.runtime),
    ttlHours: data.ttlSec / 3600, ttlSeconds: data.ttlSec, state,
    ...(state === "waiting" && (binding ? { binding } : { unavailable: true as const })),
    ...(expiresAt && { expiresAt }),
    ...(provided && { provided }),
    ...(state === "saved" && { resolution: "密钥已加密送达。" }),
    ...(state === "cancelled" && typeof data.reason === "string" && { cancelReason: data.reason }),
  };
}

/** Human-readable deletion copy for a secret's lifetime: minutes and seconds under one hour, clean hours at or above one hour. */
export function formatSecretLifetime(item: Pick<SecretItem, "ttlHours" | "ttlSeconds">): string {
  const rawSeconds = item.ttlSeconds !== undefined ? item.ttlSeconds : item.ttlHours * 3600;
  if (!Number.isFinite(rawSeconds) || rawSeconds <= 0) return "到期后删除";
  const totalSeconds = Math.max(1, Math.round(rawSeconds));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} ${seconds > 0 ? "分" : "分钟"}`);
  if (seconds > 0) parts.push(`${seconds} 秒`);
  return `${parts.join(" ")}后删除`;
}

/** `use` only with a consumer, `runtime_login` only with a login, `file` always. */
export function offeredDeliveries(item: Pick<SecretItem, "consumer" | "login">): SecretDelivery[] {
  return [...(item.consumer ? (["use"] as const) : []), ...(item.login ? (["runtime_login"] as const) : []), "file"];
}

/** Only the in-memory broker can be preselected. A file or runtime login requires a user's choice. */
export function defaultDelivery(item: Pick<SecretItem, "consumer" | "login">): SecretDelivery | null {
  return item.consumer ? "use" : null;
}

export const isOffered = (item: Pick<SecretItem, "consumer" | "login">, delivery: SecretDelivery) =>
  offeredDeliveries(item).includes(delivery);

/** Whether Bosun can delete what it holds after delivery: the broker's in-memory copy or the file.
 * A runtime login leaves the credential in the runtime's own store, which Bosun cannot revoke. */
export const deletable = (delivery: SecretDelivery) => delivery !== "runtime_login";
