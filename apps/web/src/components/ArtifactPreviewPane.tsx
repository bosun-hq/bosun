import React, { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ExternalLink, FileCode2, FileText, Globe, Image as ImageIcon, RefreshCw, ShieldAlert, X } from "lucide-react";
import { formatBytes, type ArtifactItem } from "@bosun/client-core";
import { mobileShell } from "../mobile/shell.ts";
import { ActionButton } from "./kit.tsx";

/**
 * Strict Content-Security-Policy placed FIRST inside a trusted outer document for every
 * sandboxed HTML artifact preview. Blocks scripts, external network fetches, plugins,
 * nested frames, forms, and base-URI overrides without depending on regex over untrusted HTML.
 */
export const ARTIFACT_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * Outer CSP for the trusted Web new-tab wrapper document: allows ONLY our single
 * sandboxed `srcdoc` iframe (`frame-src 'self'; child-src 'self'`) and blocks all scripts,
 * network requests, media, images, forms, and base-URI overrides on the wrapper itself.
 */
export const ARTIFACT_EXTERNAL_WRAPPER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'self'; child-src 'self'";

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function baseThemeCss(theme: "light" | "dark"): string {
  const bg = theme === "dark" ? "#242321" : "#fbfaf9";
  const fg = theme === "dark" ? "#dcd2ce" : "#1d1d1c";
  const border = theme === "dark" ? "rgba(255, 220, 198, 0.16)" : "rgba(96, 32, 0, 0.12)";
  // Zero-specificity `:where(...)` base defaults so author styles win naturally, while
  // unstyled HTML fragments inherit readable Bosun light/dark surfaces.
  return [
    `:root { color-scheme: ${theme}; }`,
    `:where(html) { box-sizing: border-box; background: ${bg}; color: ${fg}; }`,
    `:where(*, *::before, *::after) { box-sizing: border-box; }`,
    `:where(body) { margin: 0; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Segoe UI", sans-serif; line-height: 1.6; color: ${fg}; background: ${bg}; }`,
    `:where(hr) { border: 0; border-top: 1px solid ${border}; }`,
  ].join("");
}

/**
 * Higher-specificity `(0,0,3)` layout guard placed in the trusted `<head>` so wide tables and
 * code blocks remain readable with horizontal scrolling even if author CSS writes `table { width: 100% }`,
 * without ever parsing or regex-rewriting untrusted markup.
 */
const RESPONSIVE_TABLE_GUARD_CSS = [
  "html body { overflow-x: auto; -webkit-overflow-scrolling: touch; overflow-wrap: break-word; }",
  "html body img, html body svg, html body video, html body canvas { max-width: 100%; height: auto; }",
  "html body pre { max-width: 100%; overflow-x: auto; }",
  "html body table { border-collapse: collapse; min-width: 100%; width: max-content; max-width: none; }",
  "html body th, html body td { min-width: 64px; max-width: 42ch; vertical-align: top; overflow-wrap: break-word; word-break: normal; }",
  "html body th { white-space: nowrap; }",
].join("");

/**
 * Always puts our strict CSP FIRST inside a trusted outer `<head>` document without
 * depending on regex matching `<head>` in untrusted markup.
 * Intended exclusively for rendering inside a `sandbox=""` iframe (`srcDoc`).
 * Never injects untrusted HTML into the host application DOM.
 */
export function buildSandboxedArtifactSrcDoc(
  rawHtml: string,
  options?: { theme?: "light" | "dark" },
): string {
  const theme = options?.theme ?? "light";
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PREVIEW_CSP}">` +
    `<style data-bosun-artifact-base>${baseThemeCss(theme)}</style>` +
    `<style data-bosun-artifact-responsive>${RESPONSIVE_TABLE_GUARD_CSS}</style>` +
    `</head><body>${rawHtml}</body></html>`
  );
}

/**
 * Builds a trusted outer HTML document for Web new-tab previews that renders the untrusted
 * HTML strictly inside a full-viewport `<iframe sandbox="" referrerpolicy="no-referrer" srcdoc="...">`.
 */
export function buildWebExternalArtifactDocument(
  title: string,
  rawHtml: string,
  options?: { theme?: "light" | "dark" },
): string {
  const theme = options?.theme ?? "light";
  const bg = theme === "dark" ? "#1d1d1c" : "#fbfaf9";
  const innerSrcDoc = buildSandboxedArtifactSrcDoc(rawHtml, { theme });
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_EXTERNAL_WRAPPER_CSP}">` +
    `<title>${escapeHtmlText(title)}</title>` +
    `<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${bg}}iframe{display:block;width:100%;height:100%;border:0}</style>` +
    `</head><body>` +
    `<iframe sandbox="" referrerpolicy="no-referrer" title="${escapeHtmlAttr(title)}" srcdoc="${escapeHtmlAttr(innerSrcDoc)}"></iframe>` +
    `</body></html>`
  );
}

/**
 * Opens an artifact in an isolated new browser tab (Web fallback when no native external opener exists).
 * - HTML content is wrapped inside a trusted document hosting a `sandbox=""` iframe with strict CSP.
 * - Plain `previewText` is ALWAYS served as `text/plain;charset=utf-8` regardless of `item.mime`.
 * - Opens with `noopener,noreferrer` and revokes the temporary Blob URL cleanly.
 */
export function openArtifactInSafeNewTab(item: ArtifactItem, theme: "light" | "dark" = "light"): boolean {
  if (item.state !== "active") return false;
  if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return false;
  }
  const hasHtml = Boolean(item.previewHtml && item.previewHtml.trim().length > 0);
  const hasText = Boolean(!hasHtml && item.previewText && item.previewText.trim().length > 0);
  if (!hasHtml && !hasText) return false;

  const blob = hasHtml
    ? new Blob([buildWebExternalArtifactDocument(item.title, item.previewHtml!, { theme })], {
        type: "text/html;charset=utf-8",
      })
    : new Blob([item.previewText!], {
        type: "text/plain;charset=utf-8",
      });

  const shell = mobileShell();
  if (shell) {
    // The app has no tabs. The share sheet can open or save the file.
    const name = `${item.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").trim() || "artifact"}.${hasHtml ? "html" : "txt"}`;
    void blob.arrayBuffer()
      .then(bytes => shell.shareFile(name, blob.type, new Uint8Array(bytes)))
      .catch(() => {});
    return true;
  }

  const url = URL.createObjectURL(blob);
  window.open(url, "_blank", "noopener,noreferrer");
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors after tab close.
    }
  }, 60_000);
  return true;
}

export function ArtifactKindGlyph({
  kind,
  size = 14,
}: {
  kind: ArtifactItem["artifactKind"];
  size?: number;
}) {
  switch (kind) {
    case "site":
      return <Globe size={size} strokeWidth={1.8} aria-hidden="true" />;
    case "html":
      return <FileCode2 size={size} strokeWidth={1.8} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={size} strokeWidth={1.8} aria-hidden="true" />;
    default:
      return <FileText size={size} strokeWidth={1.8} aria-hidden="true" />;
  }
}

export function ArtifactPreviewPane({
  item,
  fallbackTitle,
  theme = "light",
  mobile = false,
  loading = false,
  loadError = null,
  onRetryLoad,
  onOpenExternal,
  onClose,
}: {
  item: ArtifactItem | undefined;
  fallbackTitle?: string;
  theme?: "light" | "dark";
  mobile?: boolean;
  loading?: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
  onOpenExternal?: (artifactId: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const [openingExternal, setOpeningExternal] = useState(false);
  const [externalError, setExternalError] = useState<string | null>(null);

  const title = item?.title ?? fallbackTitle ?? "产物预览";
  const isActive = item?.state === "active";
  const hasHtml = Boolean(isActive && item?.previewHtml && item.previewHtml.trim().length > 0);
  const hasText = Boolean(isActive && !hasHtml && item?.previewText && item.previewText.trim().length > 0);
  const canOpenNativeExternal = Boolean(isActive && item && onOpenExternal);
  const canOpenWebFallback = Boolean(isActive && item && !onOpenExternal && (hasHtml || hasText));
  const canOpenExternal = canOpenNativeExternal || canOpenWebFallback;
  const openLabel = canOpenNativeExternal ? "在系统浏览器打开" : mobileShell() ? "分享文件" : "在新标签打开";

  const srcDoc = useMemo(() => {
    if (!hasHtml || !item?.previewHtml) return null;
    return buildSandboxedArtifactSrcDoc(item.previewHtml, { theme });
  }, [hasHtml, item?.previewHtml, theme]);

  // A failure belongs to the artifact version it happened for.
  useEffect(() => {
    setExternalError(null);
  }, [item?.id, item?.version, item?.state]);

  const handleOpenExternal = async () => {
    if (!item || !isActive || openingExternal) return;
    if (onOpenExternal) {
      setOpeningExternal(true);
      setExternalError(null);
      try {
        await onOpenExternal(item.id);
      } catch (err) {
        // Opening downloads and verifies the content first; say why nothing opened.
        setExternalError(err instanceof Error && err.message ? err.message : "无法在系统浏览器打开此产物，请稍后重试。");
      } finally {
        setOpeningExternal(false);
      }
      return;
    }
    openArtifactInSafeNewTab(item, theme);
  };

  return (
    <div
      className={`bosun-artifact-pane${mobile ? " bosun-artifact-pane--mobile" : ""}`}
      data-testid={mobile ? "mobile-artifact-pane" : "desktop-artifact-pane"}
      data-artifact-id={item?.id ?? ""}
    >
      <div className={`bosun-artifact-pane__head${mobile ? " bosun-artifact-pane__head--mobile" : ""}`}>
        {mobile && (
          <button
            type="button"
            className="bosun-artifact-pane__back"
            data-testid="artifact-mobile-back"
            aria-label="返回会话"
            onClick={onClose}
          >
            <ChevronLeft size={18} strokeWidth={1.8} />
            <span>返回</span>
          </button>
        )}

        <div className="bosun-artifact-pane__title-wrap" title={title}>
          {!mobile && (
            <span className="bosun-artifact-pane__glyph">
              <ArtifactKindGlyph kind={item?.artifactKind ?? "html"} size={14} />
            </span>
          )}
          <span className="bosun-artifact-pane__filename truncate" data-testid="artifact-pane-title">
            {title}
          </span>
          {item && isActive && (
            <span className="bosun-artifact-pane__meta tabular">
              v{item.version} · {formatBytes(item.bytes)}
            </span>
          )}
        </div>

        <div className="bosun-artifact-pane__actions">
          {canOpenExternal && (
            <ActionButton
              type="button"
              className={`bosun-artifact-pane__action-btn${mobile ? " bosun-artifact-pane__action-btn--touch" : ""}`}
              data-testid="artifact-pane-external"
              disabled={openingExternal}
              aria-label={openLabel}
              title={openLabel}
              onClick={() => handleOpenExternal()}
            >
              <ExternalLink size={13} strokeWidth={1.8} />
              {!mobile && <span>{canOpenNativeExternal ? "浏览器打开" : "新标签打开"}</span>}
            </ActionButton>
          )}
          <button
            type="button"
            className={`bosun-artifact-pane__close-btn${mobile ? " bosun-artifact-pane__close-btn--touch" : ""}`}
            data-testid="artifact-pane-close"
            aria-label="关闭产物预览"
            title="关闭产物预览"
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {externalError && isActive && (
        <div className="bosun-artifact-pane__notice" role="alert" data-testid="artifact-external-error">
          {externalError}
        </div>
      )}

      <div className="bosun-artifact-pane__body">
        {!item ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-missing">
            <div className="bosun-artifact-pane__empty-icon">
              <FileText size={20} strokeWidth={1.8} />
            </div>
            <div className="bosun-artifact-pane__empty-title">未找到此产物</div>
            <div className="bosun-artifact-pane__empty-desc">
              请从当前会话时间线或产物列表重新打开。
            </div>
          </div>
        ) : item.state === "deleted" ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-deleted">
            <div className="bosun-artifact-pane__empty-icon">
              <ShieldAlert size={20} strokeWidth={1.8} />
            </div>
            <div className="bosun-artifact-pane__empty-title">此产物已删除</div>
            <div className="bosun-artifact-pane__empty-desc">删除后无法再查看内容。</div>
          </div>
        ) : srcDoc ? (
          <div className="bosun-artifact-pane__frame-wrap">
            <iframe
              key={`${item.id}:v${item.version}:${theme}`}
              data-testid="artifact-preview-iframe"
              title={item.title}
              sandbox=""
              referrerPolicy="no-referrer"
              srcDoc={srcDoc}
              className="bosun-artifact-pane__iframe"
            />
          </div>
        ) : hasText && item.previewText ? (
          <div className="bosun-artifact-pane__text-wrap" data-testid="artifact-preview-text">
            <pre className="bosun-artifact-pane__pre mono">{item.previewText}</pre>
          </div>
        ) : loading ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-loading">
            <div className="bosun-artifact-pane__empty-icon">
              <RefreshCw size={18} strokeWidth={1.8} className="bosun-spin" />
            </div>
            <div className="bosun-artifact-pane__empty-title">正在加载并校验产物…</div>
            <div className="bosun-artifact-pane__empty-desc">正在解密并验证 SHA-256 完整性。</div>
          </div>
        ) : loadError ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-error">
            <div className="bosun-artifact-pane__empty-icon">
              <ShieldAlert size={20} strokeWidth={1.8} />
            </div>
            <div className="bosun-artifact-pane__empty-title">无法加载产物预览</div>
            <div className="bosun-artifact-pane__empty-desc">{loadError}</div>
            <div style={{ display: "inline-flex", gap: 8, marginTop: 4 }}>
              {onRetryLoad && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  data-testid="artifact-preview-retry"
                  onClick={onRetryLoad}
                >
                  重试
                </button>
              )}
              {canOpenNativeExternal && (
                <ActionButton
                  type="button"
                  className="btn btn--secondary btn--sm"
                  data-testid="artifact-unavailable-external"
                  disabled={openingExternal}
                  onClick={() => handleOpenExternal()}
                >
                  <ExternalLink size={13} strokeWidth={1.8} />
                  <span>在系统浏览器打开</span>
                </ActionButton>
              )}
            </div>
          </div>
        ) : (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-unavailable">
            <div className="bosun-artifact-pane__empty-icon">
              <ArtifactKindGlyph kind={item.artifactKind} size={20} />
            </div>
            <div className="bosun-artifact-pane__empty-title">暂无可预览内容</div>
            <div className="bosun-artifact-pane__empty-desc">
              {item.artifactKind === "site"
                ? "该多文件站点压缩包暂未生成在线静态预览，可重试或在桌面端外部浏览器查看。"
                : canOpenNativeExternal
                  ? "该产物的正文尚未同步到此预览，可在系统浏览器中打开查看。"
                  : "该产物的正文尚未同步到此客户端，暂无法在此预览。"}
            </div>
            {canOpenNativeExternal && (
              <ActionButton
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="artifact-unavailable-external"
                disabled={openingExternal}
                onClick={() => handleOpenExternal()}
              >
                <ExternalLink size={13} strokeWidth={1.8} />
                <span>在系统浏览器打开</span>
              </ActionButton>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
