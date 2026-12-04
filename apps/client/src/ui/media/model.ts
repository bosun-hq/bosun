// Layout and wording rules of Desktop-Media, apart from the views so tests can check them.
import type { FileRef, PendingAttachment } from "../../data/types";

/** A single image shows at its aspect ratio within 320 × 320. */
export const SINGLE_MAX = 320;
/** Two images side by side, each 180 × 130 (cropped to fill). */
export const PAIR = { width: 180, height: 130, gap: 6 } as const;
/** Three or more: a grid of 110pt squares, three columns, at most five tiles. */
export const GRID = { size: 110, gap: 4, columns: 3, maxTiles: 5 } as const;
/** Files over this stay on their machine until pulled (拉取). */
export const LARGE_FILE = 100_000_000;
/** Images over this are compressed at send time. */
export const COMPRESS_OVER = 10_000_000;

/** The box an image of `width` × `height` fits in, keeping its aspect ratio, within `max`. */
export function fitSize(width: number, height: number, max = SINGLE_MAX): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: max, height: max };
  const k = Math.min(max / width, max / height, 1);
  return { width: Math.round(width * k), height: Math.round(height * k) };
}

export type ImageLayout =
  | { kind: "single"; width: number; height: number }
  | { kind: "pair" }
  | { kind: "grid"; tiles: number; more: number };

/** How a message lays out `count` images: one at its ratio, two side by side, else a grid whose
 * fifth tile shows "+N" for the rest. */
export function imageLayout(count: number, first?: { width: number; height: number }): ImageLayout {
  if (count <= 1) return { kind: "single", ...fitSize(first?.width ?? SINGLE_MAX, first?.height ?? SINGLE_MAX) };
  if (count === 2) return { kind: "pair" };
  const tiles = Math.min(count, GRID.maxTiles);
  return { kind: "grid", tiles, more: count - tiles };
}

/** "1.2 MB", "380 KB", "1.8 GB" (decimal units, as Finder shows them). */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  const text = u === 0 || v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  return `${text} ${units[u]}`;
}

export type FileTone = "neutral" | "danger" | "warning" | "info" | "success" | "muted";
export type FileKind = {
  /** The type tile's text: LOG, PDF, ZIP, MP4, CSV, BIN… */
  label: string;
  tone: FileTone;
  /** text: previewed in the app (lines can be quoted); system: the system's preview; none. */
  preview: "text" | "system" | "none";
  /** A video: the preview button plays. */
  video: boolean;
};

const TEXT_EXT = new Set(["log", "txt", "md", "json", "yaml", "yml", "toml", "ts", "tsx", "js", "py", "rs", "go", "sh", "diff", "patch", "sql"]);

/** The file's type by extension (Desktop-Media's file cards). */
export function fileKind(name: string): FileKind {
  const ext = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  if (ext === "log" || ext === "txt") return { label: "LOG", tone: "neutral", preview: "text", video: false };
  if (ext === "csv" || ext === "tsv") return { label: "CSV", tone: "success", preview: "text", video: false };
  if (TEXT_EXT.has(ext)) return { label: ext.toUpperCase().slice(0, 4), tone: "neutral", preview: "text", video: false };
  if (ext === "pdf") return { label: "PDF", tone: "danger", preview: "system", video: false };
  if (["zip", "gz", "tgz", "tar", "7z", "xz"].includes(ext)) return { label: "ZIP", tone: "warning", preview: "none", video: false };
  if (["mp4", "mov", "m4v", "webm"].includes(ext)) return { label: "MP4", tone: "info", preview: "system", video: true };
  if (["png", "jpg", "jpeg", "gif", "webp", "heic"].includes(ext)) return { label: "IMG", tone: "info", preview: "system", video: false };
  return { label: "BIN", tone: "muted", preview: "none", video: false };
}

/** The card's small print: size and detail; a large file says it stays on its machine. */
export function fileCaption(f: FileRef): string {
  const size = formatBytes(f.bytes);
  if (f.state === "pulling") return `正在从 ${f.machine ?? "那台机器"} 拉取 ${Math.round((f.progress ?? 0) * 100)}%`;
  if (f.bytes > LARGE_FILE && f.state !== "ready") return `${size} · 超过 100 MB，留在 ${f.machine ?? "那台机器"} 上，按需拉取`;
  const kind = fileKind(f.name);
  // A video's detail is its length, shown first ("0:42 · 9.6 MB").
  if (kind.video && f.detail) return `${f.detail} · ${size}`;
  // A CSV's detail already says how many rows.
  if (kind.label === "CSV" && f.detail) return f.detail;
  return f.detail ? `${size} · ${f.detail}` : size;
}

/** Whether a file must be pulled (拉取) before it can be previewed or saved. */
export const needsPull = (f: FileRef) => f.bytes > LARGE_FILE && f.state !== "ready";

/** The composer chip's status line (Desktop-Media 发送前). */
export function chipStatus(a: PendingAttachment, sending = false): { text: string; tone: "description" | "subtitle" | "danger"; retry: boolean } {
  const compress = a.kind === "image" && a.bytes > COMPRESS_OVER;
  switch (a.status) {
    case "uploading":
      return { text: `${sending ? "发送中 · " : ""}加密上传 ${Math.round((a.progress ?? 0) * 100)}%`, tone: "subtitle", retry: false };
    case "failed":
      return { text: `${a.error ? `上传失败（${a.error}）` : "上传失败"} · `, tone: "danger", retry: true };
    case "pending":
      if (sending) return { text: `发送中 · ${compress ? "压缩并上传" : "上传"}`, tone: "subtitle", retry: false };
      return { text: `${formatBytes(a.bytes)} · ${compress ? "发送时压缩" : "发送时上传"}`, tone: "description", retry: false };
    case "encrypted":
      return { text: `${formatBytes(a.bytes)} · 已加密`, tone: "description", retry: false };
  }
}

/** The hint beside the send button while a failed upload blocks sending. */
export function sendBlockedHint(failed: number): string | null {
  return failed > 0 ? `${failed} 个上传失败，发送前需要重试或移除` : null;
}

/** The lightbox footer: "2 / 3 · 双指缩放 · 双击 100%", or the zoom while zoomed. */
export function lightboxFooter(index: number, count: number, zoom: number): string {
  const pos = `${index + 1} / ${count}`;
  return zoom === 1 ? `${pos} · 双指缩放 · 双击 100%` : `${pos} · ${Math.round(zoom * 100)}% · 双击还原`;
}

/** A double click: actual pixels (`natural`, the image's size over its fitted size) or back to fit. */
export const toggleZoom = (zoom: number, natural: number) => (zoom === 1 ? Math.max(1, natural) : 1);

/** "第 1,198–1,210 行" of a preview, or the selected lines. */
export function linesCaption(first: number, count: number, sel: { from: number; to: number } | null): string {
  const n = (v: number) => v.toLocaleString("en-US");
  if (sel) return sel.from === sel.to ? `已选第 ${n(sel.from)} 行` : `已选第 ${n(sel.from)}–${n(sel.to)} 行`;
  return `第 ${n(first)}–${n(first + count - 1)} 行`;
}
