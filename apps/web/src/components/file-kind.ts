export type FileTone = "neutral" | "danger" | "warning" | "info" | "success" | "muted";

const TEXT = new Set(["md", "json", "yaml", "yml", "toml", "ts", "tsx", "js", "py", "rs", "go", "sh", "diff", "patch", "sql"]);
const TILES: readonly { extensions: readonly string[]; label: string; tone: FileTone }[] = [
  { extensions: ["log", "txt"], label: "LOG", tone: "neutral" },
  { extensions: ["csv", "tsv"], label: "CSV", tone: "success" },
  { extensions: ["pdf"], label: "PDF", tone: "danger" },
  { extensions: ["zip", "gz", "tgz", "tar", "7z", "xz"], label: "ZIP", tone: "warning" },
  { extensions: ["mp4", "mov", "m4v", "webm"], label: "MP4", tone: "info" },
  { extensions: ["png", "jpg", "jpeg", "gif", "webp", "heic"], label: "IMG", tone: "info" },
];

/** The small coloured tile that names a file's type. */
export function attachmentTile(name: string): { label: string; tone: FileTone } {
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  if (TEXT.has(extension)) return { label: extension.toUpperCase().slice(0, 4), tone: "neutral" };
  return TILES.find(tile => tile.extensions.includes(extension)) ?? { label: "BIN", tone: "muted" };
}

/** "1.2 MB", in decimal units like Finder. */
export function formatFileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}
