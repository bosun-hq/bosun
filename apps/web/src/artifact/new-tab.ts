import type { ArtifactItem } from "@bosun/client-core";
import { ARTIFACT_PAGE_CSP, ARTIFACT_SANDBOX, buildArtifactPage } from "./page.ts";
import { escapeHtmlAttr, escapeHtmlText } from "./static-page.ts";

/**
 * The policy of the trusted page around an artifact in its own tab. The artifact's page inherits it, so it allows what that
 * page may do (`ARTIFACT_PAGE_CSP`) and, for the wrapper, only the one frame.
 */
export const ARTIFACT_EXTERNAL_WRAPPER_CSP = ARTIFACT_PAGE_CSP.replace("frame-src 'none'", "frame-src 'self'");

/**
 * Builds a trusted outer HTML document for Web new-tab previews that renders the untrusted
 * HTML strictly inside a full-viewport `<iframe referrerpolicy="no-referrer" srcdoc="...">` without an origin.
 */
export function buildWebExternalArtifactDocument(
  title: string,
  rawHtml: string,
  options?: { theme?: "light" | "dark" },
): string {
  const theme = options?.theme ?? "light";
  const bg = theme === "dark" ? "#1d1d1c" : "#fbfaf9";
  const innerSrcDoc = buildArtifactPage(rawHtml, { theme, hosted: false });
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_EXTERNAL_WRAPPER_CSP}">` +
    `<title>${escapeHtmlText(title)}</title>` +
    `<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${bg}}iframe{display:block;width:100%;height:100%;border:0}</style>` +
    `</head><body>` +
    `<iframe sandbox="${ARTIFACT_SANDBOX} allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="${escapeHtmlAttr(title)}" srcdoc="${escapeHtmlAttr(innerSrcDoc)}"></iframe>` +
    `</body></html>`
  );
}

/**
 * Opens an artifact in an isolated new browser tab (Web fallback when no native external opener exists).
 * - HTML content is wrapped inside a trusted document hosting an iframe without an origin and with a strict CSP.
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
