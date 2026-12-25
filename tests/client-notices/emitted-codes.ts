// The `notice` codes the daemon can write, read from its SOURCE (not a hand-kept list), so a code added later and not given
// Chinese copy in apps/client/src/data/notice-codes.ts fails a test. Pure Bun file reads, no nsh.
//
// Only the places that WRITE a notice are looked at: a `kind: "notice"` / `"notice",` / `record("notice"` record, a call to a
// `notice(...)` or `planNotice(...)` helper. Around such a write it collects every `code: "x"` literal, a `const code = ... "x"`
// literal, a literal in the first argument of `notice(` (a ternary counts) and in `planNotice(r, "x"`, and the template
// prefix of a computed code (`t3_${...}`). The few codes that come through a variable are listed in DYNAMIC and each entry
// must still match the source, so changing such a site also fails until someone looks at it.
import { Glob } from "bun";

const root = new URL("../../", import.meta.url).pathname;

const sources = (dir: string) => [...new Glob(`${dir}/**/*.ts`).scanSync({ cwd: root })]
  .filter(file => !/\.test\.ts$/.test(file)).sort();

const WRITE = /kind: "notice"|"notice",|\brecord\(\s*"notice"|\.notice\(|planNotice\(|\bnotice\??: "/;
const LITERAL = /"([A-Za-z][A-Za-z0-9_]*)"/g;

/** The text of the first top-level argument starting at `open` (the index after `(`) and the second, when `second` is set. */
function argument(source: string, open: number, index: number): string {
  let depth = 0;
  let quote = "";
  let current = 0;
  let start = open;
  for (let at = open; at < source.length; at++) {
    const char = source[at]!;
    if (quote) {
      if (char === "\\") at++;
      else if (char === quote) quote = "";
    } else if (char === "\"" || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) {
      if (depth === 0) return source.slice(start, at);
      depth--;
    } else if (char === "," && depth === 0) {
      if (current === index) return source.slice(start, at);
      current++;
      start = at + 1;
    }
  }
  return source.slice(start);
}

const literals = (text: string) => [...text.matchAll(LITERAL)].map(match => match[1]!);

/** Where each code comes from: code -> files. A computed code is its template prefix, as `t3_*`. */
export type Emitted = { codes: Map<string, Set<string>>; prefixes: Map<string, Set<string>> };

const add = (map: Map<string, Set<string>>, key: string, file: string) => {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(file);
};

/** Codes that reach a write through a variable: the source line that proves it, and the codes it carries. */
export const DYNAMIC: readonly { file: string; proof: RegExp; codes: readonly string[] }[] = [
  // The Codex adapter names a runtime warning after the app-server method that carried it.
  { file: "apps/bosund/src/adapters/codex/index.ts", proof: /method === "configWarning" \|\| method === "deprecationNotice" \|\| method === "warning"/,
    codes: ["configWarning", "deprecationNotice", "warning"] },
  { file: "apps/bosund/src/adapters/codex/index.ts", proof: /case "warning": case "guardianWarning":\s*\n\s*this\.notice\(method/,
    codes: ["warning", "guardianWarning"] },
  // `CodexAdapterError.code` of a thread another Codex client holds.
  { file: "apps/bosund/src/adapters/codex/records.ts", proof: /export const codexThreadWriterConflict = "thread_writer_conflict"/,
    codes: ["thread_writer_conflict"] },
  // `reject(reason)` of a Claude plan review.
  { file: "apps/bosund/src/adapters/claude/adapter.ts", proof: /reason: "plan_unavailable" \| "record_too_large"/,
    codes: ["plan_unavailable", "record_too_large"] },
  // Only the Rust daemon writes these.
  { file: "crates/bosund/src/runtimes/agy/link.rs", proof: /"agy_silent",[\s\S]*"agy_action_not_asked",/, codes: ["agy_silent", "agy_action_not_asked"] },
  // The size-limit notice of a snapshot: `code: snapshot.notice`.
  { file: "packages/protocol/src/snapshot.ts", proof: /notice\?: "snapshot_too_large"/, codes: ["snapshot_too_large"] },
  // The standard managed-ACP dialect names its notices after the runtime: `${id}_mode_changed` and the rest.
  { file: "apps/bosund/src/adapters/managed-acp/standard-dialect.ts", proof: /modeChanged: { notice: `\$\{id\}_mode_changed` }/,
    codes: ["cursor_permission_unavailable", "cursor_config_changed", "cursor_mode_changed", "cursor_rules_changed", "cursor_unmediated_action", "cursor_quarantined", "grok_permission_unavailable", "grok_config_changed", "grok_mode_changed", "grok_rules_changed", "grok_unmediated_action", "grok_quarantined", "kiro_permission_unavailable", "kiro_config_changed", "kiro_mode_changed", "kiro_rules_changed", "kiro_unmediated_action", "kiro_quarantined", "muse_permission_unavailable", "muse_config_changed", "muse_mode_changed", "muse_rules_changed", "muse_unmediated_action", "muse_quarantined", "fx_permission_unavailable", "fx_config_changed", "fx_mode_changed", "fx_rules_changed", "fx_unmediated_action", "fx_quarantined"] },
];

export async function emittedNoticeCodes(): Promise<Emitted> {
  const codes = new Map<string, Set<string>>();
  const prefixes = new Map<string, Set<string>>();
  for (const file of [...sources("apps/bosund/src"), ...sources("packages/protocol/src")]) {
    const source = await Bun.file(`${root}${file}`).text();
    const lines = source.split("\n");
    let offset = 0;
    const starts = lines.map(line => { const at = offset; offset += line.length + 1; return at; });
    for (const [index, line] of lines.entries()) {
      if (!WRITE.test(line)) continue;
      // The write and the lines around it: its data, a `const code` just above it.
      const from = Math.max(0, index - 8);
      const window = lines.slice(from, index + 9).join("\n");
      for (const match of window.matchAll(/(?<!ok: false, )\bcode: "([A-Za-z][A-Za-z0-9_]*)"/g)) add(codes, match[1]!, file);
      for (const match of window.matchAll(/\bcode: `([A-Za-z0-9_]+)\$\{/g)) add(prefixes, match[1]!, file);
      for (const match of window.matchAll(/\bconst code = ([^;]*);/g)) for (const [, code] of match[1]!.matchAll(/[?:]\s*"([a-z_]+)"/g)) add(codes, code!, file);
      for (const match of line.matchAll(/\bnotice\??: "([a-z_]+)"/g)) add(codes, match[1]!, file);
      for (const match of line.matchAll(/\.notice\(|planNotice\(/g)) {
        const open = starts[index]! + match.index + match[0].length;
        const first = match[0] === "planNotice(" ? 1 : 0;
        for (const code of literals(argument(source, open, first))) add(codes, code, file);
      }
    }
  }
  return { codes, prefixes };
}

/** Every `DYNAMIC` entry whose proof no longer matches its file (a site that changed and needs a person to look at it). */
export async function staleDynamicSites(): Promise<string[]> {
  const stale: string[] = [];
  for (const entry of DYNAMIC) {
    const source = await Bun.file(`${root}${entry.file}`).text();
    if (!entry.proof.test(source)) stale.push(`${entry.file}: ${entry.proof}`);
  }
  return stale;
}
