import React from "react";
import type { PendingAttachment } from "@bosun/client-core";
import { attachmentTile, formatFileSize } from "./file-kind.ts";
import { Icon } from "./Icon.tsx";

/** Files are encrypted and uploaded together with the message, so until then they only show their size. */
export type SendState = "idle" | "sending" | "failed";

const STATUS: Record<SendState, (size: string) => string> = {
  idle: size => `${size} · 发送时上传`,
  sending: size => `${size} · 发送中`,
  failed: size => `${size} · 未发送`,
};

function AttachmentChip({ attachment, state, onRemove }: { attachment: PendingAttachment; state: SendState; onRemove: () => void }) {
  const { name, bytes, kind, previewUrl } = attachment;
  const tile = attachmentTile(name);
  const status = attachment.lost ? "已丢失，请重新添加" : STATUS[state](formatFileSize(bytes));
  return (
    <div
      role="group"
      data-testid={`attachment-chip:${name}`}
      aria-label={`${name}，${status}`}
      className={`bosun-attachment${state === "failed" || attachment.lost ? " bosun-attachment--failed" : ""}`}
    >
      {kind === "image" && previewUrl ? (
        <img className="bosun-attachment__thumb" src={previewUrl} alt="" />
      ) : (
        <span className={`bosun-attachment__tile bosun-attachment__tile--${tile.tone}`}>{tile.label}</span>
      )}
      <span className="bosun-attachment__text">
        <span className="bosun-attachment__name">{name}</span>
        <span className="bosun-attachment__status">{status}</span>
      </span>
      <button type="button" className="bosun-attachment__remove" aria-label={`移除附件 ${name}`} disabled={state === "sending"} onClick={onRemove}>
        <Icon name="x" size={12} />
      </button>
      {state === "sending" && <span className="bosun-attachment__progress" aria-hidden />}
    </div>
  );
}

/** The files that go with the next message. */
export function AttachmentTray({ attachments, state, onRemove }: {
  attachments: readonly PendingAttachment[];
  state: SendState;
  onRemove: (id: string) => void;
}) {
  if (attachments.length === 0) return null;
  const pasted = attachments.find(a => a.pastedText);
  return (
    <div data-testid="attachment-tray" className="bosun-attachments">
      {pasted && (
        <span data-testid="paste-notice" className="bosun-attachments__notice">
          已将 {Math.ceil(pasted.bytes / 1024)} KB 粘贴文本转为文件附件
        </span>
      )}
      {attachments.map(att => (
        <AttachmentChip key={att.id} attachment={att} state={state} onRemove={() => onRemove(att.id)} />
      ))}
    </div>
  );
}
