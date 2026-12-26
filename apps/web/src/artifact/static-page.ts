/**
 * Strict Content-Security-Policy placed FIRST inside a trusted outer document for a page that only is
 * looked at, such as the start page of a development server. Blocks scripts, external network fetches, plugins,
 * nested frames, forms, and base-URI overrides without depending on regex over untrusted HTML.
 */
export const STATIC_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; form-action 'none'; base-uri 'none'";

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function baseCss(bg: string, fg: string, border: string): string {
  // Zero-specificity `:where(...)` base defaults so author styles win naturally, while
  // unstyled HTML fragments inherit readable Bosun light/dark surfaces.
  return [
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
export const RESPONSIVE_TABLE_GUARD_CSS = [
  "html body { overflow-x: auto; -webkit-overflow-scrolling: touch; overflow-wrap: break-word; }",
  "html body img, html body svg, html body video { max-width: 100%; height: auto; }",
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
export function buildStaticPage(
  rawHtml: string,
  options?: { theme?: "light" | "dark" },
): string {
  const theme = options?.theme ?? "light";
  const base = theme === "dark"
    ? baseCss("#242321", "#dcd2ce", "rgba(255, 220, 198, 0.16)")
    : baseCss("#fbfaf9", "#1d1d1c", "rgba(96, 32, 0, 0.12)");
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">` +
    `<style data-bosun-artifact-base>:root { color-scheme: ${theme}; }${base}</style>` +
    `<style data-bosun-artifact-responsive>${RESPONSIVE_TABLE_GUARD_CSS}</style>` +
    `</head><body>${rawHtml}</body></html>`
  );
}
