// The runtime registry is the daemon's only closed list of runtime ids. These tests keep it equal to the wire
// validators' lists, and fail when a runtime id string literal, a list of runtimes, or a switch on a runtime's display
// name appears in daemon source outside the places that are allowed to name a runtime.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { CHILD_PROFILES, IMPLEMENTED_PROFILES, PROFILE_RUNTIMES, RUNTIME_BILLING_RUNTIMES } from "@bosun/protocol";
import { RUNTIME_IDS } from "@bosun/identity";
import { descriptors, runtimeIds } from "./registry.ts";

test("the registry's ids, profiles and capabilities agree with the wire validators", () => {
  expect(runtimeIds()).toEqual([...RUNTIME_IDS]);
  const profiles = Object.fromEntries(descriptors().flatMap(entry => entry.profile ? [[entry.profile, entry.id]] : []));
  expect(profiles as Record<string, string>).toEqual(Object.fromEntries(IMPLEMENTED_PROFILES.map(profile => [profile, PROFILE_RUNTIMES[profile]])));
  // A child profile's runtime can be a subtask target.
  for (const profile of CHILD_PROFILES) expect(runtimeIds(entry => entry.capabilities.subtaskTarget) as string[]).toContain(PROFILE_RUNTIMES[profile]);
  // Billing preferences cover only runtimes whose mode the factory can attest.
  for (const runtime of RUNTIME_BILLING_RUNTIMES) expect(runtimeIds() as string[]).toContain(runtime);
  // Only one runtime publishes permission caps today, and the contract allows no key beyond the three it names.
  expect(runtimeIds(entry => entry.capabilities.permissionModes).every(id => ["claude", "codex", "dsh"].includes(id))).toBe(true);
});

const ROOT = join(import.meta.dir, "..");

/**
 * Daemon source that may name a runtime: each with the reason. Everything else asks the registry.
 * Paths are relative to `apps/bosund/src`.
 */
const EXCEPTIONS: readonly [RegExp, string][] = [
  [/^runtimes\//, "the registry and each runtime's own descriptor module"],
  [/^adapters\/(claude|codex|dsh|agy)\//, "each runtime's own adapter or managed-ACP dialect"],
  [/^testing\/|\.fixture\.ts$|^adapters\/fake\.ts$/, "fixtures"],
  [/^(native-history\/|t3\/|projects\/discover\.ts$|inventory\/(usage-store|log-parsers|ratelimits|claude-usage|runtime-quota-[a-z-]+)\.ts$)/,
    "Claude Code's and Codex's own native data: session history and its import, usage logs and quota"],
  [/^store\.ts$/, "native import provenance in the local store, which a concurrent change to the store owns"],
];

const ID = /(["'`])(claude|codex|dsh|agy)\1/;
const LABEL = /(===|!==|case)\s*["'`](Claude Code|Claude|Codex|DSH|DeepSeek Harness|Antigravity)["'`]|["'`](Claude Code|Claude|Codex|DSH|DeepSeek Harness|Antigravity)["'`]\s*(===|!==)/;
/** The same value compared with two runtimes' descriptors: a closed list written out. */
const LIST = /([\w.?]+) ([!=])== (CLAUDE|CODEX|DSH|AGY)\.id (\|\||&&) \1 \2== (CLAUDE|CODEX|DSH|AGY)\.id/;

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
    const trimmed = line.trimStart();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) { out.push(""); continue; }
    if (trimmed.startsWith("/*")) {
      block = !trimmed.includes("*/");
      out.push("");
      continue;
    }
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
    code(readFileSync(file, "utf8")).forEach((line, index) => {
      if (ID.test(line) || LABEL.test(line) || LIST.test(line)) found.push(`${path}:${index + 1}: ${line.trim()}`);
    });
  }
  expect(found).toEqual([]);
});

test("the guard sees what it should", () => {
  const flagged = (line: string) => ID.test(line) || LABEL.test(line) || LIST.test(line);
  expect(flagged(`if (runtime === "agy") return;`)).toBe(true);
  expect(flagged(`["claude", "codex"].includes(runtime)`)).toBe(true);
  expect(flagged("WHERE runtime = 'dsh'")).toBe(true);
  expect(flagged(`if (name === "Antigravity") return;`)).toBe(true);
  expect(flagged(`case "Codex":`)).toBe(true);
  expect(flagged(`runtime === CLAUDE.id || runtime === CODEX.id`)).toBe(true);
  expect(flagged(`can(runtime, "subtaskTarget")`)).toBe(false);
  expect(flagged(`runtime === CODEX.id && first`)).toBe(false);
  expect(code(`const a = 1; // "claude"\n/** "codex" */\n * "dsh"`).join("")).toBe("const a = 1;");
});
