import React, { useState } from "react";
import { formatBytes, type ArtifactItem } from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { Button, ErrorLine } from "./kit.tsx";
import "../styles/artifact-card.css";

export const ARTIFACT_KIND_LABEL: Record<ArtifactItem["artifactKind"], string> = { html: "HTML", site: "站点", markdown: "Markdown", text: "文本", image: "图片" };

export const artifactIcon = (kind: ArtifactItem["artifactKind"]) => (kind === "site" ? "globe" : "file");

/** "站点 · 6 个文件 · 已更新 v2 · 14.5 KB · 可回复" */
export function artifactMeta(item: ArtifactItem): string {
  return [
    ARTIFACT_KIND_LABEL[item.artifactKind],
    item.artifactKind === "site" && item.files !== undefined && `${item.files} 个文件`,
    item.version > 1 ? `已更新 v${item.version}` : "v1",
    item.bytes > 0 && formatBytes(item.bytes),
    item.replies && "可回复",
  ].filter(Boolean).join(" · ");
}

export function ArtifactCard({ item, isOpen = false, onOpenPreview, onOpenExternal }: {
  item: ArtifactItem;
  isOpen?: boolean;
  onOpenPreview?: (artifactId: string) => void;
  onOpenExternal?: (artifactId: string) => Promise<void>;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const icon = artifactIcon(item.artifactKind);

  if (item.state === "deleted") {
    return (
      <div className="artifact-card artifact-card--deleted" data-testid={`artifact-card-deleted:${item.id}`}>
        <Icon name={icon} size={15} />
        <span className="truncate">{item.title}</span>
        <small>已删除</small>
      </div>
    );
  }

  const openInBrowser = async () => {
    setOpening(true);
    setError(undefined);
    try {
      await onOpenExternal!(item.id);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "无法在系统浏览器打开此产物，请稍后重试。");
    } finally {
      setOpening(false);
    }
  };
  const text = (
    <>
      <span className="artifact-card__icon"><Icon name={icon} size={16} /></span>
      <span className="artifact-card__text">
        <b className="truncate">{item.title}</b>
        <small className="truncate tabular">{artifactMeta(item)}</small>
      </span>
      {onOpenPreview && (
        <span className="artifact-card__open">
          {isOpen ? <><Icon name="panel-right" size={14} />已打开</> : <>打开<Icon name="chevron-right" size={14} /></>}
        </span>
      )}
    </>
  );
  return (
    <>
      <div className="artifact-card" data-artifact-open={isOpen ? "true" : "false"}>
        {onOpenPreview ? (
          <button type="button" className="artifact-card__main" aria-label={`打开产物 ${item.title}`} data-testid={`artifact-card:${item.id}`} onClick={() => onOpenPreview(item.id)}>{text}</button>
        ) : <div className="artifact-card__main" data-testid={`artifact-card:${item.id}`}>{text}</div>}
        {onOpenExternal && (
          <Button testId={`artifact-open-browser:${item.id}`} label="浏览器打开" ariaLabel="在系统浏览器打开" variant="tertiary" compact busy={opening} onClick={() => void openInBrowser()} />
        )}
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
    </>
  );
}
