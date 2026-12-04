// A labelled view must not swallow what is inside it (apps/client/src/ui/a11y.ts). nsh documents an `accessibilityLabel` as
// "what screen readers read, instead of the texts inside", `accessible` as "one element ... its children are not exposed
// separately", and a view with a press handler as an element by default; only the label of a view with a container role keeps
// its children reachable. The symptom (cards whose machine, instructions and buttons are missing from the accessibility tree)
// was measured on the installed v12 by the coordinator; the cause is reasoned from those rules, and the fix has not been
// confirmed on a native tree. The headless engine still finds a child that a native tree drops, so nothing else in the suite
// notices: this reads the source.
//
// Every element that has an `accessibilityLabel` and text or controls inside (a View, Scroll, List, Pressable or any other
// component, such as a Card or a Pill, that takes the prop) must be
//   - a container (`{...asGroup}`, or a container role) that takes no press, whose children are reached one by one, or
//   - ONE element on purpose (`accessible`, or a leaf role such as button), with no control inside it.
// And no element with a container role takes a press: a pressable view is one element and its children are hidden.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const CLIENT = join(import.meta.dir, "../../apps/client");
const CONTAINERS = new Set(["list", "listbox", "group", "toolbar", "radiogroup", "tablist", "navigation", "region", "dialog", "alertdialog", "table", "grid", "row", "rowgroup", "tree", "menu", "menubar", "tabpanel"]);
const INTERACTIVE_ROLES = /\b(button|link|radio|checkbox|switch|tab|option|menuitem|menuitemcheckbox|menuitemradio|imagebutton|treeitem|textbox|combobox)\b/;
const CONTROL_TAGS = /(Button|Menu|Toggle|Switch|Checkbox|Chip|Select|Input|Link|Tab)$/;
/** Components that draw a glyph or a shape: no text, nothing to read. Any other component inside a labelled view counts as content. */
const PRESENTATIONAL = new Set(["Icon", "MIcon", "Image", "Dot", "Spinner", "Square", "Tile", "ShieldGlyph", "BusyRing", "StateMark", "LimitIcon", "RuntimeMark", "RuntimeTile", "Glyph", "Divider", "TouchProbe", "If", "Each", "Show"]);
/** Elements with a role of their own that nsh or the app sets (a dialog, a sheet, a tab, a menu item, a native field). */
const OWN_ROLE = new Set(["Text", "Image", "Input", "Dialog", "Sheet", "Tab", "MenuItem", "Switch", "Checkbox", "ToggleSwitch", "NavPage", "Menu"]);

const files = (dir: string, top = false): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) {
    // The client's root has its own apps (App.tsx, EnrollmentDesktop.tsx ...); under src every folder is walked.
    return top ? (name === "src" ? files(path) : []) : name === "node_modules" || name === "testing" || name.startsWith(".") ? [] : files(path);
  }
  return /\.tsx$/.test(name) && !/\.test\./.test(name) ? [path] : [];
});

type Attrs = Map<string, string>;
const attrsOf = (el: ts.JsxOpeningLikeElement): Attrs => {
  const out: Attrs = new Map();
  for (const a of el.attributes.properties) {
    if (ts.isJsxAttribute(a)) out.set(a.name.getText(), a.initializer ? a.initializer.getText() : "true");
    else out.set(`...${a.expression.getText()}`, "spread");
  }
  return out;
};
const roleOf = (a: Attrs): string | undefined => a.get("role")?.replace(/^\{|\}$/g, "");
const isControl = (el: ts.JsxOpeningLikeElement): boolean => {
  // A `ToggleSwitch` inside a view that is the switch is only that view's drawing.
  if (el.tagName.getText() === "ToggleSwitch") return false;
  const a = attrsOf(el);
  const role = roleOf(a);
  return a.has("onPress") || a.has("onSelect") || (role !== undefined && INTERACTIVE_ROLES.test(role)) || CONTROL_TAGS.test(el.tagName.getText());
};

/** What a labelled view's children hold that a reader needs: a text, a control, a component of the app, or the caller's children. */
const hasContent = (children: readonly ts.JsxChild[]): { text: boolean; control: boolean } => {
  const found = { text: false, control: false };
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      if (tag === "Text" || (/^[A-Z]/.test(tag) && !PRESENTATIONAL.has(tag) && !["View", "Scroll", "List", "Pressable"].includes(tag))) found.text = true;
      if (isControl(node)) found.control = true;
    }
    if (ts.isJsxExpression(node) && node.expression && /\bchildren\b/.test(node.expression.getText())) found.text = true;
    ts.forEachChild(node, visit);
  };
  for (const child of children) visit(child);
  return found;
};

export type Finding = { at: string; tag: string; why: string; /** The construct, stable across edits: its file and its testID or label. */ key: string };

const WHY = {
  swallowed: "has a label and no container role: its label replaces the texts and controls inside it",
  inside: "is one element (accessible or a leaf role) but a control is inside it, which cannot then be reached",
  pressed: "has a container role and takes a press: a pressable view is one element and hides what is inside it",
};

export function labelledViews(dir: string, list = files(dir, true)): Finding[] {
  const findings: Finding[] = [];
  for (const file of list) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      const open = ts.isJsxElement(node) ? node.openingElement : undefined;
      if (open && !OWN_ROLE.has(open.tagName.getText())) {
        const a = attrsOf(open);
        const tag = open.tagName.getText();
        const role = roleOf(a)?.replace(/"/g, "");
        const spreadsGroup = a.has("...asGroup");
        const container = spreadsGroup || (role !== undefined && CONTAINERS.has(role));
        const at = `${relative(dir, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        const named = (a.get("testID") ?? a.get("accessibilityLabel") ?? "").replace(/^\{|\}$/g, "").slice(0, 60);
        const key = `${relative(dir, file)}#${tag}:${named}`;
        if (container && a.has("onPress")) findings.push({ at, tag, why: WHY.pressed, key });
        if (a.has("accessibilityLabel")) {
          const { text, control } = hasContent(node.children);
          if (text || control) {
            const one = a.has("accessible") && a.get("accessible") !== "{false}";
            const leafRole = role !== undefined && !/undefined/.test(role) && !container;
            if (container) {
              // the label names a group; everything inside is reached one by one
            } else if (one || leafRole) {
              if (control) findings.push({ at, tag, why: WHY.inside, key });
            } else {
              findings.push({ at, tag, why: WHY.swallowed, key });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return findings;
}

/** Controls inside a pressable row that is one element, found by this test and not yet restructured (each moves a pointer target
 * or needs a design call); listed by construct, so a new one fails. Tracked in the pull request. */
const KNOWN_NESTED = new Set([
  // The diff gutter: an open-in-editor button holding the line-number buttons of a selectable diff.
  "src/ui/Code.tsx#View:",
  // An image button that holds its own 重试.
  "src/ui/media/Images.tsx#View:",
]);

test("a labelled view with text or controls inside is a group or one deliberate element, and a group takes no press", () => {
  const findings = labelledViews(CLIENT).filter((f) => !(f.why === WHY.inside && KNOWN_NESTED.has(f.key.replace(/^(.*?#View:).*$/, "$1"))));
  expect(findings.map((f) => `${f.at} <${f.tag}> ${f.why}`)).toEqual([]);
});

test("the known nested controls are still the ones found, so the list cannot go stale", () => {
  const nested = labelledViews(CLIENT).filter((f) => f.why === WHY.inside).map((f) => f.key.split("#")[0]).sort();
  expect(nested).toEqual(["src/ui/Code.tsx", "src/ui/media/Images.tsx"]);
});

test("the check sees the construct it is about", () => {
  const dir = join(import.meta.dir, "fixtures");
  const found = labelledViews(dir, [join(dir, "swallowing.tsx")]).map((f) => `${f.at} ${f.why.split(":")[0]}`);
  expect(found).toEqual([
    "swallowing.tsx:5 has a label and no container role",
    "swallowing.tsx:10 has a label and no container role",
    "swallowing.tsx:15 is one element (accessible or a leaf role) but a control is inside it, which cannot then be reached",
    "swallowing.tsx:20 has a label and no container role",
    "swallowing.tsx:25 has a container role and takes a press",
  ]);
  // Another component that takes the prop is held to the same rule, and a root file is read.
  expect(files(CLIENT, true).some((path) => path.endsWith("/EnrollmentDesktop.tsx"))).toBe(true);
});
