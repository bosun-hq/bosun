import { basename } from "node:path";
import { ProtocolError, type FramePayload, type RecordBody } from "@bosun/protocol";

const REDACTED = "[scratch]";
const PATH_FIELD = /^(?:cwd|directory|root|workspace|[a-z]*path)$/iu;
const MAX_STREAMS = 64;
const TERMINAL_STATUS = new Set(["completed", "cancelled", "failed", "interrupted"]);

/** Project a scratch runtime onto the wire without exposing its local allocation. */
export class ScratchPrivacy {
  private readonly reserved: readonly string[];
  private readonly tails = new Map<string, string>();

  constructor(path: string, token: string) {
    this.reserved = [path, basename(path), token].filter(Boolean).sort((a, b) => b.length - a.length);
  }

  text(value: string): string {
    for (const reserved of this.reserved) value = value.replaceAll(reserved, REDACTED);
    return value;
  }

  private safe<T>(value: T, depth = 0): T {
    if (typeof value === "string") return this.text(value) as T;
    if (!value || typeof value !== "object") return value;
    if (depth >= 64) throw new ProtocolError("invalid", "Scratch output could not be projected");
    if (Array.isArray(value)) return value.map(entry => this.safe(entry, depth + 1)) as T;
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
      if (this.text(key) !== key) return [];
      if (PATH_FIELD.test(key) && typeof child === "string" && this.text(child) !== child) return [];
      return [[key, this.safe(child, depth + 1)]];
    })) as T;
  }

  record(body: RecordBody): RecordBody {
    if ((body.kind === "assistant_message" || body.kind === "reasoning") &&
        !TERMINAL_STATUS.has(body.status) && typeof body.data.text === "string") {
      const text = this.text(body.data.text);
      body = { ...body, data: { ...body.data, text: text.slice(0, text.length - this.heldSuffix(text)) } };
    }
    return this.safe(body);
  }

  stored(body: RecordBody): void {
    if (!TERMINAL_STATUS.has(body.status)) return;
    this.tails.delete(`text\0${body.item}`);
    this.tails.delete(`reasoning\0${body.item}`);
  }

  frame(body: FramePayload): FramePayload | undefined {
    if (body.kind === "heartbeat") return this.safe(body);
    if (body.kind !== "delta" || typeof body.item !== "string" || typeof body.text !== "string" ||
        (body.part !== "text" && body.part !== "reasoning") || typeof body.idx !== "number" ||
        !Number.isSafeInteger(body.idx) || body.idx < 0) return;
    const key = `${body.part}\0${body.item}`;
    if (!this.tails.has(key) && this.tails.size >= MAX_STREAMS) return;
    const text = this.text((this.tails.get(key) ?? "") + body.text);
    const hold = this.heldSuffix(text);
    this.tails.set(key, hold ? text.slice(-hold) : "");
    // Empty deltas preserve the source index while a possible path prefix is held.
    return this.safe({ ...body, text: text.slice(0, text.length - hold) });
  }

  private heldSuffix(text: string): number {
    let hold = 0;
    for (const reserved of this.reserved) {
      for (let length = Math.min(text.length, reserved.length - 1); length > hold; length--) {
        if (text.endsWith(reserved.slice(0, length))) {
          hold = length;
          break;
        }
      }
    }
    return hold;
  }
}
