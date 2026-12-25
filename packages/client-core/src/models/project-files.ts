import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "@bosun/protocol";

export type FileNode =
  | { name: string; path: string; kind: "directory"; children: FileNode[]; truncated?: boolean }
  | { name: string; path: string; kind: "file" };

/** The start of a file as its machine read it. `text` is absent for a binary file. */
export type ProjectFile = { text?: string; truncated: boolean };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const invalid = () => new ProtocolError("invalid", "机器返回的文件列表无法识别");

function orderedBytes(a: Uint8Array, b: Uint8Array): number {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

function decodeText(bytes: Uint8Array): string {
  try {
    const text = decoder.decode(bytes);
    if (!text.includes("\0")) return text;
  } catch { /* Invalid UTF-8. */ }
  throw invalid();
}

export function decodeTree(bytes: Uint8Array, truncated: boolean, rootPath = ""): FileNode[] {
  let tree: unknown;
  try { tree = JSON.parse(decodeText(bytes)); } catch { throw invalid(); }
  let count = 0;
  function entries(raw: unknown, parent: string, depth: number): FileNode[] {
    if (!Array.isArray(raw) || raw.length + count > 2000 || (depth > 16 && raw.length)) throw invalid();
    let previous: { kind: FileNode["kind"]; name: Uint8Array } | undefined;
    const names = new Set<string>();
    return raw.map((entry: unknown) => {
      if (++count > 2000 || typeof entry !== "object" || entry === null || Array.isArray(entry)) throw invalid();
      const { kind, name, children, truncated: partial } = entry as Record<string, unknown>;
      if ((kind !== "file" && kind !== "directory") || typeof name !== "string" || !name ||
          name === "." || name === ".." || /[/\\\0]/.test(name) || names.has(name)) throw invalid();
      const encoded = encoder.encode(name);
      if (decoder.decode(encoded) !== name) throw invalid();
      if (previous && (previous.kind === "file" && kind === "directory" ||
          previous.kind === kind && orderedBytes(previous.name, encoded) >= 0)) throw invalid();
      previous = { kind, name: encoded };
      names.add(name);
      const path = parent ? `${parent}/${name}` : name;
      if (kind === "file" && Object.keys(entry).length === 2) return { name, path, kind };
      if (kind === "directory" && Object.keys(entry).length === 4 && typeof partial === "boolean" && (!partial || truncated)) {
        return { name, path, kind, truncated: partial, children: entries(children, path, depth + 1) };
      }
      throw invalid();
    });
  }
  const nodes = entries(tree, rootPath, 1);
  if (orderedBytes(canonicalBytes(tree), bytes) !== 0) throw invalid();
  return nodes;
}

export function projectFile(format: string, bytes: Uint8Array, truncated: boolean): ProjectFile {
  return format === "utf8" ? { text: decodeText(bytes), truncated } : { truncated };
}
