import type { CodeSpan } from "./types";
import { localUrl, type LocalImage } from "./attachments";

export type FileNode =
  | { name: string; path: string; kind: "directory"; children: FileNode[]; truncated?: boolean }
  | { name: string; path: string; kind: "file" };

export type FilePreview =
  | { kind: "text"; text: string; format: "code" | "markdown"; lines?: CodeSpan[][]; truncated?: boolean }
  | { kind: "raster"; image: LocalImage; width?: number; height?: number }
  | { kind: "pdf-raster"; pages: { image: LocalImage; width: number; height: number }[]; truncated: boolean }
  | { kind: "binary"; bytes?: Uint8Array; digest?: string; mime?: string; note?: string };

export interface FilePreviewSource {
  listFiles(thread: string, signal?: AbortSignal, path?: string): Promise<FileNode[]>;
  readFile(
    thread: string,
    path: string,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ): Promise<FilePreview | undefined>;
}

export function releasePreview(file: FilePreview | undefined): void {
  const images = file?.kind === "raster" ? [file.image] :
    file?.kind === "pdf-raster" ? file.pages.map(page => page.image) : [];
  for (const image of images) {
    const url = localUrl(image);
    if (url) URL.revokeObjectURL(url);
  }
}

export type FileMatch = { path: string; line?: number; excerpt?: string };
export type FileSearchMode = "names" | "contents";

export function searchFiles(tree: FileNode[], read: (path: string) => FilePreview | undefined, query: string, mode: FileSearchMode): FileMatch[] {
  const needle = query.trim().toLowerCase();
  const matches: FileMatch[] = [];
  if (!needle) return matches;
  const visit = (nodes: FileNode[]) => {
    for (const node of nodes) {
      if (node.kind === "directory") {
        visit(node.children);
      } else if (mode === "names") {
        if (node.path.toLowerCase().includes(needle)) matches.push({ path: node.path });
      } else {
        const file = read(node.path);
        if (file?.kind !== "text") continue;
        for (const [index, text] of file.text.split(/\r?\n/).entries()) {
          const offset = text.toLowerCase().indexOf(needle);
          if (offset !== -1) matches.push({ path: node.path, line: index + 1, excerpt: text.slice(Math.max(0, offset - 24), offset + needle.length + 64).trim() });
          if (matches.length >= 100) return;
        }
      }
      if (matches.length >= 100) return;
    }
  };
  visit(tree);
  return matches;
}

export function previewLines(text: string, highlighted?: CodeSpan[][]): CodeSpan[][] {
  return text.split(/\r?\n/).map((line, index) => {
    const spans = highlighted?.[index];
    return spans?.map((span) => span.text).join("") === line ? spans : [{ text: line }];
  });
}
