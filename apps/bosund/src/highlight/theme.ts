// Berth's highlighting theme and the colours its CSS
// variables resolve to (web/src/styles.css, `--hl-*` built from the design tokens). Berth keeps one
// theme whose colours are `var(--hl-<key>)` references and redefines the variables for dark mode; we
// do the same: the engine emits palette keys, and each key resolves to a light and a dark colour.
import type { Theme } from "@pierre/highlights";

export const THEME_ID = "berth@1";
export const THEME_NAME = "bosun-berth";

const c = (color: string, extra?: { font_style?: "italic"; font_weight?: number }) => ({ color, ...extra });

/** Copied from Berth's `berthTheme` (same scopes and palette keys), only the name differs. */
export const berthTheme: Theme = {
  name: THEME_NAME,
  appearance: "light",
  cssVariables: { prefix: "--hl-" },
  style: {
    foreground: "fg",
    background: "bg",
    created: "added",
    deleted: "removed",
    modified: "modified",
    syntax: {
      comment: c("comment", { font_style: "italic" }),
      "comment.doc": c("comment", { font_style: "italic" }),
      string: c("string"),
      "string.escape": c("escape"),
      "string.special": c("string"),
      "string.regex": c("escape"),
      number: c("number"),
      boolean: c("constant"),
      constant: c("constant"),
      "constant.builtin": c("constant"),
      property: c("key"),
      "property.json_key": c("key"),
      attribute: c("key"),
      label: c("key"),
      keyword: c("keyword"),
      "keyword.control": c("keyword"),
      "keyword.operator": c("punct"),
      operator: c("punct"),
      punctuation: c("punct"),
      "punctuation.bracket": c("punct"),
      "punctuation.delimiter": c("punct"),
      "punctuation.special": c("keyword"),
      variable: c("variable"),
      "variable.special": c("variable"),
      "variable.parameter": c("fg"),
      function: c("function"),
      "function.method": c("function"),
      type: c("keyword"),
      tag: c("key"),
      "diff.plus": c("added"),
      "diff.minus": c("removed"),
    },
  },
};

export type PaletteKey =
  | "fg" | "bg" | "key" | "string" | "escape" | "number" | "constant" | "keyword" | "variable" | "function"
  | "comment" | "punct" | "added" | "removed" | "modified";

/**
 * `--hl-*` resolved from Berth's tokens. `key` is `color-mix(in oklab, tty-1 78%, tty-3)`, computed
 * here once (light #b9241c/#a35a0a, dark #f76e66/#f0a043). `added`/`removed`/`modified` are
 * `--success`/`--danger`/`--info`, which Berth does not redefine for dark mode.
 */
export const PALETTE: Record<"light" | "dark", Record<PaletteKey, string>> = {
  light: {
    fg: "#161616", // --text-title
    bg: "#ffffff", // --surface
    key: "#b53519",
    string: "#1d6bc0", // --tty-4
    escape: "#c2670c", // --tty-11
    number: "#0f7480", // --tty-6
    constant: "#9a3b8f", // --tty-5
    keyword: "#9a3b8f", // --tty-5
    variable: "#161616", // --text-title
    function: "#0f7480", // --tty-6
    comment: "#9f928e", // --text-helper
    punct: "#554f4c", // --text-subtitle
    added: "#00b489",
    removed: "#f54b45",
    modified: "#027fff",
  },
  dark: {
    fg: "#e5dcd9",
    bg: "#242321",
    key: "#f67a60",
    string: "#6fb1ff",
    escape: "#ffbe6b",
    number: "#4cc3cf",
    constant: "#d48ccc",
    keyword: "#d48ccc",
    variable: "#e5dcd9",
    function: "#4cc3cf",
    comment: "#877a76",
    punct: "#d0c4c0",
    added: "#00b489",
    removed: "#f54b45",
    modified: "#027fff",
  },
};

/**
 * Berth's diff view colours (web/src/components/code-diff-impl.tsx), for clients drawing diffs
 * (BOS-512). Line tints are the base colour at about 10% over the background; changed words use
 * the emphasis alpha; the gutter bar is solid green for additions and dashed red for deletions.
 */
export const DIFF_COLORS = {
  light: { addition: "#00b489", deletion: "#f54b45", numberAddition: "#13725c", numberDeletion: "#b9241c", number: "#7e899f" },
  dark: { addition: "#00b489", deletion: "#f54b45", numberAddition: "#2cc29d", numberDeletion: "#f76e66", number: "#838b9f" },
  lineTintAlpha: 0.1,
  emphasisAlpha: { addition: 0.28, deletion: 0.24 },
  font: { size: 13, lineHeight: 22, ligatures: false, tabSize: 2 },
} as const;

const VAR = /^var\(--hl-([a-z]+)\)$/;

/** `var(--hl-keyword)` -> `keyword`; anything else (or nothing) -> `fg`. */
export function paletteKeyOf(color: string | undefined): PaletteKey {
  const m = color ? VAR.exec(color.trim()) : null;
  const key = m?.[1];
  return key && key in PALETTE.light ? (key as PaletteKey) : "fg";
}
