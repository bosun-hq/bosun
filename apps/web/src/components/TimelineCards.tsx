import React, { useState } from "react";
import { ExternalLink, FileText } from "lucide-react";
import { formatBytes, type ArtifactItem } from "@bosun/client-core";
import { ActionButton } from "./kit.tsx";

export function ArtifactCard({
  item,
  isOpen = false,
  onOpenPreview,
  onOpenExternal,
}: {
  item: ArtifactItem;
  isOpen?: boolean;
  onOpenPreview?: (artifactId: string) => void;
  onOpenExternal?: (artifactId: string) => Promise<void>;
}) {
  const [openingExternal, setOpeningExternal] = useState(false);

  if (item.state === "deleted") {
    return (
      <div
        className="bosun-artifact-card bosun-artifact-card--deleted"
        data-testid={`artifact-card-deleted:${item.id}`}
      >
        <div className="bosun-artifact-card__icon bosun-artifact-card__icon--deleted">
          <FileText size={16} strokeWidth={1.8} />
        </div>
        <div className="bosun-artifact-card__info">
          <div className="truncate bosun-artifact-card__title bosun-artifact-card__title--deleted">
            {item.title}
          </div>
          <div className="tabular bosun-artifact-card__meta">已删除</div>
        </div>
      </div>
    );
  }

  const canPreview = Boolean(onOpenPreview);

  return (
    <div
      className={`surface-card bosun-artifact-card${isOpen ? " bosun-artifact-card--open" : ""}${canPreview ? " bosun-artifact-card--interactive" : ""}`}
      data-testid={`artifact-card:${item.id}`}
      data-artifact-open={isOpen ? "true" : "false"}
      role={canPreview ? "button" : undefined}
      tabIndex={canPreview ? 0 : undefined}
      aria-label={canPreview ? `预览产物 ${item.title}` : item.title}
      onClick={canPreview ? () => onOpenPreview?.(item.id) : undefined}
      onKeyDown={
        canPreview
          ? e => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenPreview?.(item.id);
              }
            }
          : undefined
      }
    >
      <div className="bosun-artifact-card__lead">
        <div className="bosun-artifact-card__icon">
          <FileText size={17} strokeWidth={1.8} />
        </div>
        <div className="bosun-artifact-card__info">
          <div className="truncate bosun-artifact-card__title">{item.title}</div>
          <div className="tabular bosun-artifact-card__meta">
            v{item.version} · {formatBytes(item.bytes)} · {item.artifactKind.toUpperCase()}
          </div>
        </div>
      </div>

      <div className="bosun-artifact-card__actions">
        {onOpenExternal && (
          <ActionButton
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid={`artifact-open-browser:${item.id}`}
            disabled={openingExternal}
            aria-label="在系统浏览器打开"
            onClick={async e => {
              e.stopPropagation();
              setOpeningExternal(true);
              try {
                await onOpenExternal(item.id);
              } finally {
                setOpeningExternal(false);
              }
            }}
          >
            <ExternalLink size={13} strokeWidth={1.8} />
            <span>浏览器打开</span>
          </ActionButton>
        )}
        {canPreview && (
          <button
            type="button"
            className={`btn btn--sm ${isOpen ? "btn--primary" : "btn--secondary"}`}
            data-testid={`artifact-preview-btn:${item.id}`}
            onClick={e => {
              e.stopPropagation();
              onOpenPreview?.(item.id);
            }}
          >
            {isOpen ? "已打开" : "预览"}
          </button>
        )}
      </div>
    </div>
  );
}
