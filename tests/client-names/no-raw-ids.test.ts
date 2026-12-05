// A person never reads a raw `dev_…` / `thr_…` / `prj_…` id (dogfood v12: notifications named the machine by its id). This scan
// walks every non-test source of the client and fails on the ways an id reaches text. Each way is its own construct with its own
// probe in `leaks.fixture.txt` (a file with one leak of every kind, which the scan must flag kind by kind):
//   template   a template string with words in it (CJK, a space, a middle dot, a comma) that interpolates an id-named value
//   element    an id drawn as the text of an element (`<Text>{x.machineId}</Text>`)
//   fallback   a name that falls back to an id: `machine?.name ?? machineId`, or to the very key it was looked up by
//              (`machine(x.source)?.name ?? x.source`), or any `a ?? machineId` whose left side is no id either
//   attribute  an id given as a label, title or placeholder (`label={x.machineId}`, `accessibilityLabel={id}`)
//   field      an id as the `label`, `title`, `text`, `detail`, `subtitle` or `description` of an object
//   target     `item.target.split(" · ")`: the target line of a subtask is `machineId · runtime · project`, so its parts are ids
//   fragment   `String(id)`, `id.slice(…)`: a piece of an id in text
// Keys, URLs and test ids are templates with no words in them, so they pass without an allowlist; what is left is below, each with
// the reason it is not text a person reads. Use `machineName()` / `store.machineLabel`, `targetWho()` / `targetPlace()`,
// `projectLabel` or `threadDisplayTitle` instead of adding a line here.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const SRC = join(import.meta.dir, "../../apps/client/src");

type Kind = "template" | "element" | "fallback" | "attribute" | "field" | "target" | "fragment";
type Hit = { kind: Kind; node: ts.Node };

/** `file: kind: source text of the expression` -> why it is not shown to a person. */
const ALLOWED: Record<string, string> = {
  "ui/TerminalPanel.tsx: template: `bosun terminal allow ${location()?.projectId ?? \"<项目 ID>\"} --device ${props.store.terminalClientId ?? \"<设备 ID>\"}`":
    "a command line for the person to copy into a terminal; the ids are the point, and the panel says so",
  "data/dispatch-targets.ts: template: `执行机：${choice.machine.name}（target: ${choice.machine.id}）`":
    "the 派给另一台机器 instruction the person sends to the parent agent: the exact `spawn_task` argument beside its name, since names may repeat (an unnamed machine reads 另一台机器); the agent dispatches by id",
  "data/dispatch-targets.ts: template: `运行器：${choice.runtime.name}（runtime: ${choice.runtime.id}）`":
    "the 派给另一台机器 instruction the person sends to the parent agent: the exact `spawn_task` argument beside its name, since names may repeat (an unnamed machine reads 另一台机器); the agent dispatches by id",
  "data/dispatch-targets.ts: template: `项目：${choice.project.name}（project: ${choice.project.id}）`":
    "the 派给另一台机器 instruction the person sends to the parent agent: the exact `spawn_task` argument beside its name, since names may repeat (an unnamed machine reads 另一台机器); the agent dispatches by id",
  "data/subtask-target.ts: target: target.split(\" · \")":
    "the one place that reads a target line: `targetParts` and `targetWho` turn its machine into a name before anything shows it",
  "data/children.ts: target: i.target.split(\" · \")":
    "the first part is only the fallback of `machineId`, and the screens that draw `Child.machine` turn it into a name (`store.machineLabel`)",
  "ui/SplitPane.tsx: fallback: child ?? (active.kind === \"thread\" ? active.id : active.threadId)":
    "which thread a split tab opens: a lookup key, not text",
  "data/threadRelationships.ts: fallback: row.machine || parent.location.machineId":
    "compares the machine of a child with its parent's: a comparison, not text",
  "data/cached.ts: fallback: regrouped || text(location.project) || text(project.name) || text(project.title) || text(provenance.imported?.data.project?.title) || text(project.id) || path.split(\"/\").filter(Boolean).at(-1) || projectId":
    "the stored project of a thread; the store names it from the registry before any screen draws it (`projectLabel`, store.ts)",
  "ui/mobile/cards/registry.tsx: fallback: (store.displayItems().find((x) => x.id === item.id && x.kind === item.kind) as Extract<TimelineItem, { kind: K }> | undefined) ?? item":
    "the live copy of a timeline item object, not a text",
  "ui/cards/runOpen.ts: fallback: s.highlight() ?? s.match()?.itemId":
    "the record id of the call a search hit or a jump points at, compared with the ids of a run's calls: a key, not text",
  "ui/cards/ToolCalls.tsx: fallback: s.highlight() ?? s.match()?.itemId":
    "the record id of the call a search hit or a jump points at, compared with the ids of a run's calls: a key, not text",
  "net/relay-connection.ts: fallback: !this.foreground || !this.running || this.session":
    "a connection state test, not text",
  "data/limits.ts: fallback: record.run ?? record.item":
    "the key a usage-limit record is stored under",
  "data/live-development-ports.ts: fragment: request.slice()":
    "copies a byte buffer of the port request",
  "data/live-development-ports.ts: fragment: request.slice(0, end)":
    "cuts a byte buffer of the port request",
  "data/record-view.ts: fragment: item.slice(TASK_RESULT_ITEM.length)":
    "the attempt a delivered subtask result belongs to, read from its item name: a key on the timeline item, not text",
  "limitStore.ts: fragment: id.slice(4)":
    "strips the `run:` prefix off a key this file made itself",
  "data/approval-batch.ts: fragment: id.slice(0, 6)":
    "the short form of a request or bind id in an approval confirmation: the request's own id is what the person compares",
  "data/approval-batch.ts: fragment: id.slice(-6)":
    "the short form of a request or bind id in an approval confirmation: the request's own id is what the person compares",
  "data/pr-timeline.ts: fragment: id.slice(id.indexOf(\":\") + 1)":
    "a GitHub event id (`event:IC_x`), not a Bosun id",
  "data/threadRelationships.ts: fragment: session.id.slice(0, 8)":
    "the start of a runtime's own session id, which tells two earlier sessions of one runtime apart (`previousSessionDetail`)",
  "data/fakeLoginMethods.ts: field: detail: id":
    "the call log of the fake login-methods service that tests read; it is never drawn",
};

const ID_NAME = /^(?:machine|device|thread|project|prj|dev|thr|item)Id$|^(?:id|item|session|request)$/;
const NAME_PROPERTY = /^(?:name|label|title|displayName)$/;
const TEXT_ATTRIBUTE = /^(?:label|accessibilityLabel|title|placeholder|alt|tooltip)$/;
const TEXT_FIELD = /^(?:label|title|text|detail|subtitle|description)$/;
const WORDS = /[　-鿿＀-￯ ·,，。：、]/;
const FALLBACK = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) && !entry.endsWith(".d.ts") ? [path] : [];
  });
}

const isFallback = (node: ts.Node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && FALLBACK.has(node.operatorToken.kind);

/** The identifier an expression ends in (`a.b?.machineId`, `x!`, `(y)`), looking through `??`, `||` and `?:` at every side. */
function endings(node: ts.Node): string[] {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return endings(node.expression);
  if (isFallback(node)) return [...endings(node.left), ...endings(node.right)];
  if (ts.isConditionalExpression(node)) return [...endings(node.whenTrue), ...endings(node.whenFalse)];
  if (ts.isPropertyAccessExpression(node)) return [node.name.text];
  if (ts.isIdentifier(node)) return [node.text];
  return [];
}

const idish = (node: ts.Node) => endings(node).some((end) => ID_NAME.test(end));
/** An id by its own name (`machineId`), not a bare `id`: which of a record's ids it is is the point. */
const namedId = (node: ts.Node) => endings(node).some((end) => ID_NAME.test(end) && end !== "id");
/** The source text of an expression without whitespace, `?.` and `!`, so `a?.b` and `a.b` read as one key. */
const text = (node: ts.Node) => node.getText().replace(/\s+/g, " ");
const key = (node: ts.Node) => node.getText().replace(/\s+|!/g, "").replace(/\?\./g, ".");

/** The ways `source` puts an id where a person reads. */
function scan(source: ts.SourceFile): Hit[] {
  const found: Hit[] = [];
  const hit = (kind: Kind, node: ts.Node) => found.push({ kind, node });
  const visit = (node: ts.Node) => {
    if (ts.isTemplateExpression(node)) {
      const literal = node.head.text + node.templateSpans.map((span) => span.literal.text).join("");
      if (WORDS.test(literal) && node.templateSpans.some((span) => idish(span.expression))) hit("template", node);
    }
    if (isFallback(node)) {
      const left = endings(node.left);
      const lookedUp = key(node.left).includes(key(node.right)) && /^[A-Za-z_$]/.test(key(node.right));
      // `machine(x)?.name ?? x`, `a.name ?? machineId`, and `b ?? machineId` where nothing on the left is an id either.
      if (left.some((end) => NAME_PROPERTY.test(end)) && (idish(node.right) || lookedUp)) hit("fallback", node);
      else if (namedId(node.right) && !idish(node.left) && !ts.isStringLiteralLike(node.left)) hit("fallback", node);
    }
    // `<Text>{thread.machineId}</Text>`: an id drawn as the text of an element.
    if (ts.isJsxExpression(node) && node.expression && ts.isJsxElement(node.parent) && idish(node.expression)) hit("element", node);
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression &&
        TEXT_ATTRIBUTE.test(node.name.getText()) && idish(node.initializer.expression)) hit("attribute", node);
    if (ts.isPropertyAssignment(node) && TEXT_FIELD.test(node.name.getText()) && idish(node.initializer)) hit("field", node);
    // `x.target.split(" · ")`: the parts of a subtask's target line.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "split" &&
        node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === " · " && /\btarget\b/.test(node.expression.expression.getText())) hit("target", node);
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === "String" && node.arguments[0] && idish(node.arguments[0])) hit("fragment", node);
      if (ts.isPropertyAccessExpression(callee) && /^(?:slice|substring|substr)$/.test(callee.name.text) && idish(callee.expression)) hit("fragment", node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") || file.endsWith("txt") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

function violations(file: string): string[] {
  const source = parse(file, readFileSync(file, "utf8"));
  const name = relative(SRC, file);
  return scan(source)
    .filter(({ kind, node }) => !(`${name}: ${kind}: ${text(node)}` in ALLOWED))
    .map(({ kind, node }) => `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${kind}: ${node.getText().slice(0, 140)}`);
}

describe("no raw ids in text a person reads", () => {
  test("the scan flags every construct in the leaks fixture, kind by kind, and nothing in its clean half", () => {
    const file = join(import.meta.dir, "leaks.fixture.txt");
    const source = parse(file, readFileSync(file, "utf8"));
    const kinds = scan(source).map(({ kind, node }) => {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      return `${line}:${kind}`;
    });
    // Each fixture line carries its expected kind(s) in a trailing `// leak: kind kind` comment; a `// clean` line must raise none.
    const lines = readFileSync(file, "utf8").split("\n");
    const expected: string[] = [];
    lines.forEach((text, index) => {
      const want = /\/\/ leak: ([a-z ]+)$/.exec(text)?.[1]?.trim().split(" ") ?? [];
      for (const kind of want) expected.push(`${index + 1}:${kind}`);
    });
    expect([...new Set(kinds)].sort()).toEqual([...new Set(expected)].sort());
    // Every kind has a probe of its own.
    expect(new Set(expected.map((entry) => entry.split(":")[1]))).toEqual(new Set<string>(["template", "element", "fallback", "attribute", "field", "target", "fragment"]));
  });

  test("no client source prints an id, or falls back to one where a name is wanted", () => {
    const all = sources(SRC).flatMap(violations);
    expect(all).toEqual([]);
  });

  test("every allowlisted line still exists, so the list cannot go stale", () => {
    const seen = new Set<string>();
    for (const file of sources(SRC)) {
      const source = parse(file, readFileSync(file, "utf8"));
      const name = relative(SRC, file);
      for (const { kind, node } of scan(source)) {
        const entry = `${name}: ${kind}: ${text(node)}`;
        if (entry in ALLOWED) seen.add(entry);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});
