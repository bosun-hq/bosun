import React, { useState } from "react";
import type { PendingAttachment } from "@bosun/client-core";
import { cancelUpload, startUpload, useAttachmentUploads, type UploadAttachment, type UploadState } from "../state/attachment-uploads.ts";
import type { Picture } from "../state/pictures.ts";
import { FileTile } from "./FileCard.tsx";
import { formatFileSize } from "./file-kind.ts";
import { Icon } from "./Icon.tsx";
import { Spinner } from "./kit.tsx";
import { Lightbox } from "./Lightbox.tsx";

export type SendState = "idle" | "sending" | "failed";

function statusText({ bytes, lost }: PendingAttachment, sending: SendState, upload: UploadState | undefined): string {
  if (lost) return "已丢失，请重新添加";
  const size = formatFileSize(bytes);
  if (upload?.phase === "uploading") return `${size} · 上传中${upload.progress > 0.1 ? ` ${Math.round(upload.progress * 100)}%` : ""}`;
  if (upload?.phase === "failed") return `${size} · 上传失败`;
  if (sending === "sending") return `${size} · 发送中`;
  if (sending === "failed") return `${size} · 未发送`;
  return upload ? `${size} · 已上传` : `${size} · 发送时上传`;
}

function AttachmentChip({ attachment, state, upload, onRetry, onRemove }: {
  attachment: PendingAttachment;
  state: SendState;
  upload: UploadState | undefined;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const { name, kind, previewUrl, blob } = attachment;
  const [open, setOpen] = useState<Picture>();
  const [broken, setBroken] = useState(false);
  const status = statusText(attachment, state, upload);
  const busy = upload?.phase === "uploading" || state === "sending";
  const failed = upload?.phase === "failed";
  const picture = kind === "image" && previewUrl && !broken;
  const retry = failed && (
    <button type="button" className="bosun-attachment__retry" aria-label={`重新上传 ${name}`} title="重新上传" onClick={onRetry}>
      <Icon name="refresh" size={14} />{!picture && "重试"}
    </button>
  );
  return (
    <div
      role="group"
      data-testid={`attachment-chip:${name}`}
      data-upload={upload?.phase}
      aria-label={`${name}，${status}`}
      title={picture ? `${name} · ${status}` : name}
      className={`bosun-attachment${picture ? " bosun-attachment--picture" : ""}${failed || state === "failed" || attachment.lost ? " bosun-attachment--failed" : ""}`}
    >
      {picture ? (
        <>
          <button
            type="button" className="bosun-attachment__open" aria-label={`预览 ${name}`} disabled={!blob}
            onClick={event => {
              const image = event.currentTarget.querySelector("img")!;
              setOpen({ url: previewUrl, blob: blob!, width: image.naturalWidth, height: image.naturalHeight });
            }}
          >
            <img className="bosun-attachment__thumb" src={previewUrl} alt="" onError={() => setBroken(true)} />
          </button>
          {busy && <span className="bosun-attachment__veil"><Spinner size={18} /></span>}
          {retry && <span className="bosun-attachment__veil">{retry}</span>}
        </>
      ) : (
        <>
          <FileTile name={name} />
          <span className="bosun-attachment__text">
            <span className="bosun-attachment__name">{name}</span>
            <span className="bosun-attachment__status">{status}</span>
          </span>
          {busy && <Spinner size={14} />}
          {retry}
        </>
      )}
      <button type="button" className="bosun-attachment__remove" aria-label={`移除附件 ${name}`} disabled={state === "sending"} onClick={onRemove}>
        <Icon name="x" size={12} />
      </button>
      {open && <Lightbox shown={[{ id: attachment.id, name, picture: open }]} at={0} onClose={() => setOpen(undefined)} />}
    </div>
  );
}

/** The files that go with the next message. With `upload`, each is stored as soon as it is here. */
export function AttachmentTray({ attachments, state, upload, onRemove }: {
  attachments: readonly PendingAttachment[];
  state: SendState;
  upload?: UploadAttachment | undefined;
  onRemove: (id: string) => void;
}) {
  const uploadOf = useAttachmentUploads(attachments, upload);
  if (attachments.length === 0) return null;
  const pasted = attachments.find(a => a.pastedText);
  const errors = new Set(attachments.flatMap(({ id }) => {
    const known = uploadOf(id);
    return known?.phase === "failed" ? [known.error] : [];
  }));
  return (
    <div data-testid="attachment-tray" className="bosun-attachments">
      {pasted && (
        <span data-testid="paste-notice" className="bosun-attachments__notice">
          已将 {Math.ceil(pasted.bytes / 1024)} KB 粘贴文本转为文件附件
        </span>
      )}
      {attachments.map(att => (
        <AttachmentChip
          key={att.id} attachment={att} state={state} upload={uploadOf(att.id)}
          onRetry={() => upload && startUpload(att, upload)}
          onRemove={() => {
            cancelUpload(att.id);
            onRemove(att.id);
          }}
        />
      ))}
      {[...errors].map(error => <span key={error} role="status" className="bosun-attachments__notice bosun-attachments__notice--failed">{error}</span>)}
    </div>
  );
}
