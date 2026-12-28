import { useCallback, useEffect, useRef, useState } from "react";
import type { BosunDataSource, ThreadId } from "@bosun/client-core";

export type PreviewKind = "image" | "pdf" | "text";

/** A file as it was read last. `text` is absent for one that is no text, and `blob` is there for a PDF. */
interface FileContent {
  text?: string;
  blob?: Blob;
  truncated: boolean;
}

export type FilePreview =
  | { phase: "loading" }
  | { phase: "ready"; content: FileContent; badge: string }
  | { phase: "error"; message: string; retry: boolean };

const MOST_KEPT = 24;
/** What was read last, so that a file can still be read while its machine is away. */
const kept = new Map<string, FileContent>();

/** The files belong to the account's threads, so they go when it signs out. */
export const clearFilePreviews = (): void => kept.clear();

export const filePreviewBytes = (): number =>
  [...kept.values()].reduce((sum, { text, blob }) => sum + (blob?.size ?? 0) + (text?.length ?? 0), 0);

export const previewKind = (path: string): PreviewKind =>
  /\.(?:png|jpe?g|gif|webp)$/i.test(path) ? "image" : /\.pdf$/i.test(path) ? "pdf" : "text";

export const isMarkdown = (path: string): boolean => /\.(?:md|markdown)$/i.test(path);

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Why a file could not be read, and whether asking again can help. */
export function fileReadError(error: unknown, machineName: string): { message: string; retry: boolean; away?: boolean } {
  const machine = machineName || "目标机器";
  switch (codeOf(error)) {
    case "offline": case "target_offline": case "not_sent": case "mailbox_full":
      return { message: `${machine} 离线，上线后可查看`, retry: true, away: true };
    case "permission_denied": case "forbidden": case "denied": case "not_allowed": case "not_client":
      return { message: "没有权限", retry: false };
    case "not_found":
      return { message: "文件不存在", retry: false };
    case "too_large":
      return { message: "文件太大（上限 32 MB）", retry: false };
    case "invalid_path":
      return { message: "这个文件不能读取", retry: false };
    case "busy":
      return { message: "正在处理其他文件读取，请稍后重试", retry: true };
    case "expired":
      return { message: `等待 ${machine} 返回文件超时`, retry: true };
    default:
      return { message: `${machine} 暂时读不到，请重试`, retry: true };
  }
}

async function read(source: BosunDataSource, threadId: ThreadId, path: string): Promise<FileContent> {
  if (previewKind(path) === "pdf" && source.readProjectImage) {
    const bytes = await source.readProjectImage(threadId, path);
    // A checkout can hold plain text here, such as a pointer of Git LFS.
    if (String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-") {
      return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }), truncated: false };
    }
  }
  return source.readFile!(threadId, path);
}

/** Reads a text file or a PDF of the thread's project. `asked` is a new object each time the person asks for the file. */
export function useFilePreview(
  { source, threadId, path, asked, machineName, reachable }: {
    source: BosunDataSource; threadId: ThreadId; path: string; asked: unknown; machineName: string; reachable: boolean;
  },
): FilePreview & { again: () => void } {
  const [state, setState] = useState<FilePreview & { path: string; away?: boolean }>({ phase: "loading", path });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef({ machineName, reachable });
  latest.current = { machineName, reachable };
  const key = `${threadId}\n${path}`;

  useEffect(() => {
    let left = false;
    const before = kept.get(key);
    const failed = (error: unknown) => {
      if (left) return;
      const { away, ...reason } = fileReadError(error, latest.current.machineName);
      if (away && before) setState({ path, phase: "ready", content: before, badge: "缓存，机器离线", away });
      else setState({ path, phase: "error", ...reason, ...(away ? { away } : {}) });
    };
    if (!latest.current.reachable) {
      failed({ code: "offline" });
      return;
    }
    setState({ path, phase: "loading" });
    read(source, threadId, path).then(content => {
      if (left) return;
      kept.delete(key);
      kept.set(key, content);
      for (const oldest of kept.keys()) {
        if (kept.size <= MOST_KEPT) break;
        kept.delete(oldest);
      }
      const changed = before?.text !== undefined && before.text !== content.text;
      setState({ path, phase: "ready", content, badge: changed ? "文件已更改" : "当前文件" });
    }, failed);
    return () => { left = true; };
  }, [source, threadId, path, key, asked, attempt]);

  // What could not be read while the machine was away is read when it is back.
  const again = useCallback(() => setAttempt(count => count + 1), []);
  const { away } = state;
  const wasReachable = useRef(reachable);
  useEffect(() => {
    const back = reachable && !wasReachable.current;
    wasReachable.current = reachable;
    if (back && away) again();
  }, [reachable, away, again]);

  return { ...(state.path === path ? state : { phase: "loading" as const }), again };
}
