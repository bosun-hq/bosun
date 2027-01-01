// The runtime registry is the daemon's only closed list of runtime ids. These tests keep it equal to the wire
// validators' lists, and fail when a runtime id string literal, a list of runtimes, or a switch on a runtime's display
// name appears in daemon source outside the places that are allowed to name a runtime.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { CHILD_PROFILES, IMPLEMENTED_PROFILES, PROFILE_RUNTIMES, RUNTIME_BILLING_RUNTIMES } from "@bosun/protocol";
import { RUNTIME_IDS } from "@bosun/identity";
import { descriptors, runtimeIds } from "./registry.ts";

// Only the Rust writer runs these, or starts subtasks of them.
const RUST_ONLY: readonly string[] = ["devin"];
const RUST_ONLY_CHILDREN: readonly string[] = ["grok", "devin"];

test("the registry's ids, profiles and capabilities agree with the wire validators", () => {
  expect(runtimeIds() as string[]).toEqual(RUNTIME_IDS.filter(id => !RUST_ONLY.includes(id)));
  const profiles = Object.fromEntries(descriptors().flatMap(entry => entry.profile ? [[entry.profile, entry.id]] : []));
  expect(profiles as Record<string, string>).toEqual(Object.fromEntries(IMPLEMENTED_PROFILES.filter(profile => !RUST_ONLY.includes(PROFILE_RUNTIMES[profile])).map(profile => [profile, PROFILE_RUNTIMES[profile]])));
  // A child profile's runtime can be a subtask target.
  for (const profile of CHILD_PROFILES.filter(id => !RUST_ONLY_CHILDREN.includes(PROFILE_RUNTIMES[id]))) expect(runtimeIds(entry => entry.capabilities.subtaskTarget) as string[]).toContain(PROFILE_RUNTIMES[profile]);
  // Billing preferences cover only runtimes whose mode the factory can attest.
  for (const runtime of RUNTIME_BILLING_RUNTIMES) expect(runtimeIds() as string[]).toContain(runtime);
  // Both adapters can apply the chosen mode. Profile-only runtimes cannot.
  expect(runtimeIds(entry => entry.capabilities.permissionModes).sort()).toEqual(["claude", "codex"]);
  // Descriptor structural invariants depended on by probe and gate paths.
  for (const entry of descriptors()) {
    if (entry.version === "first_line") expect(typeof entry.probe).toBe("function");
    if (entry.capabilities.runtimeGate) expect(entry.profile).toBeDefined();
  }
});

const ROOT = join(import.meta.dir, "..");

/**
 * Daemon source that may name a runtime: each with the reason. Everything else asks the registry.
 * Paths are relative to `apps/bosund/src`.
 */
const EXCEPTIONS: readonly [RegExp, string][] = [
  [/^runtimes\//, "the registry and each runtime's own descriptor module"],
  [/^adapters\/(claude|codex|dsh|agy|cursor|opencode|grok|kiro|pi|muse|fx)\//, "each runtime's own adapter or managed-ACP dialect"],
  [/^testing\/|\.fixture\.ts$|^adapters\/fake\.ts$/, "fixtures"],
  [/^(native-history\/|t3\/|projects\/discover\.ts$|inventory\/(usage-store|log-parsers|ratelimits|claude-usage|runtime-quota-[a-z-]+)\.ts$)/,
    "Claude Code's and Codex's own native data: session history and its import, usage logs and quota"],
];

/** Single lines elsewhere that may name a runtime, each with the reason: nothing else in those files may. */
const LINE_EXCEPTIONS: readonly [RegExp, RegExp, string][] = [
  [/^store\.ts$/, /provenance\?\.source === "claude" \|\| provenance\?\.source === "codex"|header\.native\?\.provider === "codex"|header\.data\.runtime === "codex"/,
    "native import provenance in the local store: Claude Code's and Codex's own history formats"],
  [/^editor\.ts$/, /cursor:\s*\{\s*commands:\s*\["cursor"\]|case "cursor":/,
    "open-in-editor target for the Cursor IDE application, not the agent runtime"],
  [/^mcp\/management\.ts$/, /closed\("cursor"\)/,
    "MCP pagination cursor argument name"],
  [/^recall\/(session|tools)\.ts$/, /"cursor"/,
    "recall pagination cursor parameter name"],
];

const ID = /(["'`])(claude|codex|dsh|agy|cursor|opencode|grok|kiro|pi|muse|fx)\1/;
const LABEL = /(===|!==|case)\s*["'`](Claude Code|Claude|Codex|DSH|DeepSeek Harness|Antigravity|Cursor|OpenCode|Grok|Kiro|Pi|Muse Code|fx)["'`]|["'`](Claude Code|Claude|Codex|DSH|DeepSeek Harness|Antigravity|Cursor|OpenCode|Grok|Kiro|Pi|Muse Code|fx)["'`]\s*(===|!==)/;
/** The same value compared with two runtimes' descriptors, on one line or across lines: a closed list written out. */
const LIST = /([\w.?]+)\s+([!=])==\s+(CLAUDE|CODEX|DSH|AGY|CURSOR|OPENCODE|GROK|KIRO|PI|MUSE|FX)\.id\s*(\|\||&&)\s*\1\s+\2==\s+(CLAUDE|CODEX|DSH|AGY|CURSOR|OPENCODE|GROK|KIRO|PI|MUSE|FX)\.id/;
/** Two or more runtime descriptors (or their ids) written out as a list, on one line or across lines. */
const DESCRIPTORS = /\b(CLAUDE|CODEX|DSH|AGY|CURSOR|OPENCODE|GROK|KIRO|PI|MUSE|FX)(\.id)?\s*,\s*(CLAUDE|CODEX|DSH|AGY|CURSOR|OPENCODE|GROK|KIRO|PI|MUSE|FX)(\.id)?\b/;

/** Matches of `pattern` anywhere in the comment-stripped text, reported by the line they start on. */
function across(lines: string[], pattern: RegExp): number[] {
  const text = lines.join("\n");
  const global = new RegExp(pattern.source, "g");
  const at: number[] = [];
  for (const match of text.matchAll(global)) at.push(text.slice(0, match.index).split("\n").length - 1);
  return at;
}

/** Source lines without comments. Strings that contain `//` keep it: only a `//` after code whitespace starts one. */
function code(text: string): string[] {
  const out: string[] = [];
  let block = false;
  for (const raw of text.split("\n")) {
    let line = raw;
    if (block) {
      const end = line.indexOf("*/");
      if (end < 0) { out.push(""); continue; }
      block = false;
      line = line.slice(end + 2);
    }
    let trimmed = line.trimStart();
    while (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/", 2);
      if (end < 0) { block = true; line = ""; trimmed = ""; break; }
      line = trimmed.slice(end + 2);
      trimmed = line.trimStart();
    }
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) { out.push(""); continue; }
    out.push(line.replace(/\s\/\/ .*$/, ""));
  }
  return out;
}

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

test("no runtime id literal, runtime list or label switch outside the registry, runtime modules and fixtures", () => {
  const found: string[] = [];
  for (const file of sources(ROOT)) {
    const path = relative(ROOT, file);
    if (EXCEPTIONS.some(([pattern]) => pattern.test(path))) continue;
    const allowed = LINE_EXCEPTIONS.filter(([file]) => file.test(path)).map(([, line]) => line);
    const lines = code(readFileSync(file, "utf8"));
    const flagged = new Set<number>();
    lines.forEach((line, index) => {
      if (allowed.some(pattern => pattern.test(line))) return;
      if (ID.test(line) || LABEL.test(line)) flagged.add(index);
    });
    for (const index of [...across(lines, LIST), ...across(lines, DESCRIPTORS)]) flagged.add(index);
    for (const index of [...flagged].sort((a, b) => a - b)) found.push(`${path}:${index + 1}: ${lines[index]!.trim()}`);
  }
  expect(found).toEqual([]);
});

test("the guard sees what it should", () => {
  const flagged = (line: string) => ID.test(line) || LABEL.test(line) || LIST.test(line) || DESCRIPTORS.test(line);
  expect(flagged(`if (runtime === "agy") return;`)).toBe(true);
  expect(flagged(`["claude", "codex"].includes(runtime)`)).toBe(true);
  expect(flagged("WHERE runtime = 'dsh'")).toBe(true);
  expect(flagged(`if (name === "Antigravity") return;`)).toBe(true);
  expect(flagged(`case "Codex":`)).toBe(true);
  expect(flagged(`runtime === CLAUDE.id || runtime === CODEX.id`)).toBe(true);
  expect(flagged(`can(runtime, "subtaskTarget")`)).toBe(false);
  expect(flagged(`runtime === CODEX.id && first`)).toBe(false);
  expect(flagged(`[CLAUDE.id, CODEX.id].some(id => id === runtime)`)).toBe(true);
  expect(flagged(`const native = [CLAUDE, CODEX];`)).toBe(true);
  expect(across(["if (", "  runtime === CLAUDE.id ||", "  runtime === CODEX.id", ") {}"], LIST)).toEqual([1]);
  expect(across(["const ids = [", "  CLAUDE.id,", "  CODEX.id,", "];"], DESCRIPTORS)).toEqual([1]);
  expect(LINE_EXCEPTIONS[0]![1].test(`if (runtime === "dsh") return;`)).toBe(false);
  expect(code(`const a = 1; // "claude"\n/** "codex" */\n * "dsh"`).join("")).toBe("const a = 1;");
  expect(code(`/* comment */ if (runtime === "agy") return;`).some(line => ID.test(line))).toBe(true);
});
