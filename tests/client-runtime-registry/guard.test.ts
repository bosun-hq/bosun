import { RUNTIMES, tileGlyph } from "../../apps/client/src/data/runtime-registry";
// Everything the client knows about a runtime is in apps/client/src/data/runtime-registry.ts. This scan walks every other
// source file of the client and fails on the ways a per-runtime decision gets written down again:
//   literal  a runtime's id, profile id or label as a string: `x === "codex"`, `case "DSH":`, `["claude", "codex"]`
//   key      one of them as a property name, which is a per-runtime table: `{ claude: …, Codex: 0 }`
//   member   a per-runtime table read by name: `names.dsh`
//   match    a test or a rewrite of a label's text: `label.includes("Claude")`, `/Codex|DSH/`
// The words come from the registry, so a runtime added there is guarded without a change here. Names inside a sentence
// are copy, not a decision, and are not scanned. What is left is listed below, each with its reason: ask the registry
// (add a field to the entry) before adding a line.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { RUNTIMES } from "../../apps/client/src/data/runtime-registry";

const SRC = join(import.meta.dir, "../../apps/client/src");
const REGISTRY = "data/runtime-registry.ts";

const ids = RUNTIMES.flatMap(runtime => [runtime.id as string, ...(runtime.profile ? [runtime.profile.id as string] : [])]);
const labels = [...new Set(RUNTIMES.flatMap(runtime => [runtime.label as string, runtime.shortLabel]))];
/** " Code" is what shortening a label cuts. */
const words = new Set([...ids, ...labels, " Code"]);
const inText = new RegExp(`${labels.join("|")}| Code\\b`);
const inPattern = new RegExp(`\\b(?:${[...labels, ...ids].join("|")})\\b| Code\\b`);

/** `Receiver.name` that is not a per-runtime table: the theme's colour names (`ink.claude` is a colour of the palette). */
const THEME_COLOURS = "ink";
/** Runtime ids that are also common English property/member names (e.g. pagination/caret `cursor`). Literals and regexes are still checked. */
const AMBIGUOUS_IDENTIFIERS = new Set(["cursor"]);
const MATCHERS = /^(?:includes|startsWith|endsWith|indexOf|lastIndexOf|match|matchAll|search|replace|replaceAll|split|localeCompare)$/;

/** `file: kind: what` -> why it names a runtime outside the registry. */
const FIXTURE = "sample data for the demo app and tests, which stands for what a machine sends";
const IMPORT_FORMAT = "the imported-history format's closed list of sources, validated as wire data";
const EDITOR_TARGET = "open-in-editor target for the Cursor IDE application, not the agent runtime";
const ALLOWED: Record<string, string> = {
  "data/tool-steps.ts: match: /^(claude-in-chrome|Claude_Browser|playwright|puppeteer|chrome-devtools|browser[-_]?use)$/i":
    "names of browser tool servers, which a step is drawn for; one of them has a runtime's name in it",
  "editorTargets.ts: literal: Cursor": EDITOR_TARGET,
  "editorTargets.ts: literal: cursor": EDITOR_TARGET,
  "editors.ts: literal: cursor": EDITOR_TARGET,
};
/** Whole files that are about particular runtimes on purpose. */
const ALLOWED_FILES: Record<string, string> = {
  "data/fixtures.ts": FIXTURE,
  "data/subagentFixtures.ts": FIXTURE,
  "data/chartFixtures.ts": FIXTURE,
  "data/mediaFixtures.ts": FIXTURE,
  "data/t3.ts": IMPORT_FORMAT,
};

type Kind = "literal" | "key" | "member" | "match";
type Hit = { kind: Kind; what: string; node: ts.Node };

function scan(source: ts.SourceFile): Hit[] {
  const found: Hit[] = [];
  const hit = (kind: Kind, what: string, node: ts.Node) => found.push({ kind, what, node });
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && words.has(node.text)) {
      hit("literal", node.text, node);
    }
    if ((ts.isPropertyAssignment(node) || ts.isPropertySignature(node) || ts.isShorthandPropertyAssignment(node) ||
        ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node)) && ts.isIdentifier(node.name) &&
        words.has(node.name.text) && !AMBIGUOUS_IDENTIFIERS.has(node.name.text)) {
      hit("key", node.name.text, node);
    }
    if (ts.isPropertyAccessExpression(node) && words.has(node.name.text) &&
        !AMBIGUOUS_IDENTIFIERS.has(node.name.text) && node.expression.getText() !== THEME_COLOURS) {
      hit("member", node.getText(), node);
    }
    if (ts.isRegularExpressionLiteral(node) && inPattern.test(node.text)) hit("match", node.text, node);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MATCHERS.test(node.expression.name.text)) {
      for (const argument of node.arguments) {
        // An exact word is already a `literal`; this is a part of a longer string.
        if (ts.isStringLiteralLike(argument) && !words.has(argument.text) && inText.test(argument.text)) hit("match", argument.text, argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
  file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

const sources = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return sources(path);
  return /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) ? [relative(SRC, path)] : [];
});

const hits = sources(SRC).filter(file => file !== REGISTRY).flatMap(file => {
  const source = parse(file, readFileSync(join(SRC, file), "utf8"));
  return scan(source).map(({ kind, what, node }) => ({
    file, key: `${file}: ${kind}: ${what}`,
    at: `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${kind}: ${what}`,
  }));
});

describe("runtimes are named only by the registry", () => {
  test("the scan flags every construct, and nothing in code that asks the registry", () => {
    const leaks: [string, Kind[]][] = [
      [`if (runtime.id === "agy") {}`, ["literal"]],
      [`const asks = id !== 'dsh';`, ["literal"]],
      [`switch (label) { case "Claude Code": break; }`, ["literal"]],
      [`const short = name === "Claude" ? 1 : 0;`, ["literal"]],
      [`const order = ["claude", "codex"];`, ["literal", "literal"]],
      [`type Id = "codex";`, ["literal"]],
      [`const profile = "dsh_native_default";`, ["literal"]],
      [`const tag = <Row id="codex" />;`, ["literal"]],
      [`const t = \`DSH\${machine}\`;`, ["literal"]],
      [`const names = { claude: 1, Codex: 2 };`, ["key", "key"]],
      [`const row: { dsh: string } = value;`, ["key"]],
      [`const name = names.agy;`, ["member"]],
      [`if (label.includes("Codex")) {}`, ["literal"]],
      [`if (label.startsWith("Claude Co")) {}`, ["match"]],
      [`const other = !/Codex|DSH/.test(label);`, ["match"]],
      [`const brief = label.replace(/ Code$/, "");`, ["match"]],
      [`const brief2 = label.replace(" Code", "");`, ["literal"]],
    ];
    for (const [code, kinds] of leaks) {
      expect({ code, found: scan(parse("leak.tsx", code)).map(hit => hit.kind) }).toEqual({ code, found: kinds });
    }
    const clean = [
      `const known = runtimeById(id)?.usage.series;`,
      `const text = "派发 DSH 子任务 · 执行配置需你批准";`,
      `const note = \`\${name} 的 Antigravity CLI 现在不能使用。\`;`,
      `const tint = ink.dsh; const dot = "bg-series-codex"; const code = "agy_quarantined";`,
      `const files = item.codexSessionFiles; const s = text.replace(/Code/g, "");`,
      `const failed = /tls handshake/i.test(message);`,
    ];
    for (const code of clean) expect({ code, found: scan(parse("clean.tsx", code)) }).toEqual({ code, found: [] });
  });

  test("no client source outside the registry names a runtime", () => {
    expect(hits.filter(hit => !(hit.key in ALLOWED) && !(hit.file in ALLOWED_FILES)).map(hit => hit.at)).toEqual([]);
  });

  test("every exception is still in use", () => {
    expect(Object.keys(ALLOWED_FILES).filter(file => !hits.some(hit => hit.file === file))).toEqual([]);
    expect(Object.keys(ALLOWED).filter(key => !hits.some(hit => hit.key === key))).toEqual([]);
  });
});

test("each registered runtime has its own branded tile mark and colour", () => {
  expect(new Set(RUNTIMES.map(rt => tileGlyph(rt.label))).size).toBe(RUNTIMES.length);
  expect(new Set(RUNTIMES.map(rt => rt.mark.color)).size).toBe(RUNTIMES.length);
});
