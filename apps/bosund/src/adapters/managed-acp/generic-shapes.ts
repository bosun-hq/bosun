// Generic ACP tool-call shapes for managed-ACP dialects without bespoke per-tool schemas.
// Execute calls with a non-empty command string render on a command approval card; edit calls with
// valid canonical diff blocks render on a typed edit approval card and bind their diff for GrantIntegrity;
// every other answerable request renders as a generic card bound to its full call.
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { MAX_ENVELOPE_BYTES } from "@bosun/protocol";
import { approvalPath } from "../approval-display.ts";
import type { Classified, EditEffect, ShapeRules } from "./dialect.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

export const GENERIC_CARD_ACTION_BYTES = Math.floor((MAX_ENVELOPE_BYTES - 4096) * 3 / 8);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export function canonicalPath(path: string): string | undefined {
  if (!isAbsolute(path) || path.includes("\0") || path.split(sep).includes("..")) return;
  const tail: string[] = [];
  let ancestor = resolve(path);
  for (;;) {
    try {
      lstatSync(ancestor);
      return resolve(realpathSync(ancestor), ...tail);
    } catch (error) {
      const parent = dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) return;
      tail.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

export function editEffects(content: unknown): EditEffect[] | undefined {
  if (content === undefined || content === null) return [];
  if (!Array.isArray(content) || content.length > 64) return;
  const effects: EditEffect[] = [];
  for (const entry of content) {
    if (!isObject(entry) || entry.type !== "diff" || typeof entry.path !== "string" || typeof entry.newText !== "string" ||
        (entry.oldText !== undefined && entry.oldText !== null && typeof entry.oldText !== "string")) return;
    const path = canonicalPath(entry.path);
    if (!path) return;
    effects.push({ path, newText: entry.newText, ...(typeof entry.oldText === "string" && { oldText: entry.oldText }) });
  }
  return effects;
}

export function exactFields(call: Json): string {
  return JSON.stringify(canonical({
    name: call.name ?? null, kind: call.kind ?? null, rawInput: call.rawInput ?? null, args: call.args ?? null,
  }));
}

export function genericCommandLine(rawInput: Json): string | undefined {
  for (const key of ["command", "cmd", "CommandLine"]) {
    const value = rawInput[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 65_536 && !value.includes("\0")) return value;
  }
  return undefined;
}

export function sameGenericEdit(granted: readonly EditEffect[], content: unknown): boolean {
  const reported = editEffects(content);
  if (!reported || reported.length !== granted.length) return false;
  for (let i = 0; i < granted.length; i++) {
    const a = granted[i]!;
    const b = reported[i]!;
    if (a.path !== b.path || a.oldText !== b.oldText || a.newText !== b.newText) return false;
  }
  return true;
}

export function genericClassify(call: Json, root?: string): Classified<EditEffect[]> {
  if (call.kind === "execute" && isObject(call.rawInput) && genericCommandLine(call.rawInput) !== undefined) {
    return { shape: { kind: "execute" } };
  }
  if (call.kind === "edit") {
    const effects = editEffects(call.content);
    if (effects && effects.length > 0) {
      const first = effects[0]!;
      return {
        shape: { kind: "edit" },
        edit: {
          change: {
            path: root ? approvalPath(first.path, root) : first.path,
            kind: first.oldText === undefined ? "add" : "update",
          },
          granted: effects,
        },
      };
    }
  }
  return {};
}

export const GENERIC_ACP_SHAPES: ShapeRules<EditEffect[]> = {
  classify: (call, root) => genericClassify(call, root),
  exactFields,
  sameEdit: sameGenericEdit,
  editEffects,
  canonicalPath,
  cardActionBytes: GENERIC_CARD_ACTION_BYTES,
  commandLine: genericCommandLine,
};
