import { useEffect, useSyncExternalStore } from "react";
import type { PendingAttachment, UploadOptions } from "@bosun/client-core";

export type UploadAttachment = (attachment: PendingAttachment, options: UploadOptions) => Promise<void>;

export type UploadState =
  | { phase: "uploading"; progress: number }
  | { phase: "ready" }
  | { phase: "failed"; error: string };

/** By attachment, so that an upload goes on while another thread is open. */
const states = new Map<string, UploadState>();
const running = new Map<string, AbortController>();
const listeners = new Set<() => void>();
let version = 0;

function set(id: string, state: UploadState): void {
  states.set(id, state);
  version++;
  for (const listener of listeners) listener();
}

export function startUpload(attachment: PendingAttachment, upload: UploadAttachment): void {
  const { id } = attachment;
  const phase = states.get(id)?.phase;
  if (!attachment.blob || phase === "uploading" || phase === "ready") return;
  const abort = new AbortController();
  running.set(id, abort);
  set(id, { phase: "uploading", progress: 0 });
  upload(attachment, {
    signal: abort.signal,
    onProgress: progress => { if (running.get(id) === abort) set(id, { phase: "uploading", progress }); },
  }).then(
    () => ({ phase: "ready" }) as const,
    (error: unknown) => ({ phase: "failed", error: error instanceof Error && error.message ? error.message : "附件上传失败，请重试。" }) as const,
  ).then(state => {
    if (running.get(id) !== abort) return;
    running.delete(id);
    set(id, state);
  });
}

/** For a file that is taken out of the draft. One that is sent goes on. */
export function cancelUpload(id: string): void {
  running.get(id)?.abort();
  running.delete(id);
  states.delete(id);
}

/** Uploads the files of a draft as they are added. Without `upload` they go along with the message. */
export function useAttachmentUploads(attachments: readonly PendingAttachment[], upload: UploadAttachment | undefined): (id: string) => UploadState | undefined {
  useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => version);
  const ids = attachments.map(file => file.id).join("\n");
  useEffect(() => {
    if (upload) for (const file of attachments) if (!states.has(file.id)) startUpload(file, upload);
  }, [ids, Boolean(upload)]);
  return id => states.get(id);
}
