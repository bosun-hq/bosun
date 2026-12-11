// Recordings for behaviour-preservation checks. A recording is the pretty-printed JSON of what a scenario observed,
// after `scrub` replaced machine-specific paths. `BOSUN_RECORD=1 bun test <file>` writes the recordings; a normal run
// compares the scenario's output with the saved bytes.
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { computeBind, type BindInput } from "../../adapters/bind.ts";

export const RECORDING = process.env.BOSUN_RECORD === "1";

/** Writes the recording in record mode; otherwise the output must equal the saved bytes exactly. */
export function matchRecording(file: string, value: unknown): void {
  const text = layout(digested(value), 0) + "\n";
  if (RECORDING) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return;
  }
  expect(text).toBe(readFileSync(file, "utf8"));
}

/** Nesting deeper than this is written on one line, so each record or message is one line of the recording. */
const SPREAD_DEPTH = 3;

function layout(value: unknown, depth: number): string {
  if (value === null || typeof value !== "object" || depth >= SPREAD_DEPTH) return JSON.stringify(value) ?? "null";
  const pad = " ".repeat(depth + 1);
  const entries = Array.isArray(value)
    ? value.map(entry => pad + layout(entry, depth + 1))
    : Object.entries(value).filter(([, field]) => field !== undefined).map(([key, field]) => `${pad}${JSON.stringify(key)}: ${layout(field, depth + 1)}`);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  return entries.length ? `${open}\n${entries.join(",\n")}\n${" ".repeat(depth)}${close}` : open + close;
}

/** A string longer than this is recorded as its length and SHA-256, which still pins every byte of it. */
const LONG_STRING = 4096;

function digested(value: unknown): unknown {
  if (typeof value === "string" && value.length > LONG_STRING) {
    return `<${value.length} chars sha256:${createHash("sha256").update(value).digest("hex")}>`;
  }
  if (Array.isArray(value)) return value.map(digested);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, digested(field)]));
  }
  return value;
}

/** `value` with every occurrence of each raw string replaced by its placeholder, longest raw string first. */
export function scrub<T>(value: T, replacements: Record<string, string>): T {
  let text = JSON.stringify(value) ?? "null";
  for (const [raw, placeholder] of Object.entries(replacements).sort(([a], [b]) => b.length - a.length)) {
    if (raw) text = text.split(JSON.stringify(raw).slice(1, -1)).join(placeholder);
  }
  return JSON.parse(text) as T;
}

/**
 * An approval card's `bind` depends on absolute paths, so it differs between machines. It is replaced by whether it
 * equals the bind computed from the card's own recorded fields: with those fields in the recording, an unchanged
 * binding replays as `<bind ok>` on every machine.
 */
export function checkedBinds<T>(value: T): T {
  const walk = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(walk);
    if (entry === null || typeof entry !== "object") return entry;
    const object = entry as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(object)) out[key] = walk(field);
    if (object.kind === "approval_request" && out.data && typeof (out.data as Record<string, unknown>).bind === "string") {
      const data = object.data as Record<string, unknown>;
      const ok = computeBind(data as unknown as BindInput) === data.bind;
      out.data = { ...(out.data as object), bind: ok ? "<bind ok>" : "<bind mismatch>" };
    }
    return out;
  };
  return walk(value) as T;
}
