import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { createLowlight } from "lowlight";
import type { CodeSpan } from "./types";

const highlighter = createLowlight({ bash, css, go, javascript, json, python, rust, sql, typescript, xml, yaml });

const languages = new Map(Object.entries({
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  json: "json", py: "python", go: "go", rs: "rust", sh: "bash", bash: "bash",
  css: "css", html: "xml", xml: "xml", sql: "sql", yml: "yaml", yaml: "yaml",
}));

// Berth's light and dark syntax colors. Diff spans still come from BOS-511.
const styles = new Map<string, Omit<CodeSpan, "text">>([
  ["comment", { color: "#9f928e", darkColor: "#877a76", italic: true }],
  ["string", { color: "#1d6bc0", darkColor: "#6fb1ff" }],
  ["number", { color: "#0f7480", darkColor: "#4cc3cf" }],
  ["title", { color: "#0f7480", darkColor: "#4cc3cf" }],
  ["keyword", { color: "#9a3b8f", darkColor: "#d48ccc" }],
  ["literal", { color: "#9a3b8f", darkColor: "#d48ccc" }],
  ["attr", { color: "#b53519", darkColor: "#f67a60" }],
  ["property", { color: "#b53519", darkColor: "#f67a60" }],
  ["tag", { color: "#b53519", darkColor: "#f67a60" }],
  ["operator", { color: "#554f4c", darkColor: "#d0c4c0" }],
  ["punctuation", { color: "#554f4c", darkColor: "#d0c4c0" }],
]);

type Token = ReturnType<typeof highlighter.highlight>["children"][number];

/** Convert local grammar output into native spans while retaining exactly the source lines. */
export function highlightFile(path: string, text: string, byteLength: number): CodeSpan[][] | undefined {
  const extension = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase();
  const language = extension && languages.get(extension);
  if (!language || byteLength > 32 * 1024) return;
  const source = text.replace(/\r\n/g, "\n");
  const raw = source.split("\n");
  if (raw.length > 600 || raw.some(line => line.length > 1_024)) return;

  const lines: CodeSpan[][] = [[]];
  let count = 0;
  function append(token: Token, style: Omit<CodeSpan, "text"> = {}): void {
    if (++count > 4_000) throw new Error("Syntax preview exceeds the span budget");
    if (token.type === "element") {
      const classes = token.properties.className;
      if (Array.isArray(classes)) {
        for (const name of classes) {
          const theme = typeof name === "string" && name.startsWith("hljs-") ? styles.get(name.slice(5)) : undefined;
          if (theme) {
            style = theme;
            break;
          }
        }
      }
      for (const child of token.children) append(child, style);
    } else if (token.type === "text") {
      const parts = token.value.split("\n");
      for (const [index, part] of parts.entries()) {
        if (index) lines.push([]);
        if (part) lines.at(-1)!.push({ text: part, ...style });
      }
    }
  }

  try {
    for (const token of highlighter.highlight(language, source).children) append(token);
    if (lines.length === raw.length && lines.every((line, index) => line.map(span => span.text).join("") === raw[index])) {
      return lines;
    }
  } catch {
    // Keep the signed source readable if a grammar or its result exceeds the preview budget.
  }
}
