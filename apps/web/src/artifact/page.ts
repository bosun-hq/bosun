import pageScript from "./page-script.js?raw";
import { baseCss, escapeHtmlAttr, RESPONSIVE_TABLE_GUARD_CSS } from "./static-page.ts";

/**
 * What the page of an artifact may do: run its own scripts, and nothing outside itself. The frame around it has no origin
 * (`ARTIFACT_SANDBOX`), so it reaches neither the app nor what the app stores. Keep this like `ARTIFACT_FRAME_HEADERS` in
 * the desktop app and `artifactFramePolicy` in the iOS app.
 */
export const ARTIFACT_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src data: blob:; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

/** Without `allow-same-origin`, `allow-top-navigation` and `allow-popups`. A form needs its word to tell the page's scripts that it was sent. */
export const ARTIFACT_SANDBOX = "allow-scripts allow-forms allow-modals allow-downloads";

type Scheme = "light" | "dark";

/** The app's colours, under the names that artifacts know. */
const THEME: [name: string, token: string, light: string, dark: string][] = [
  ["background", "--bg", "#fbfaf9", "#1d1d1c"],
  ["surface", "--surface", "#ffffff", "#242423"],
  ["border", "--border", "#e5e3de", "#333332"],
  ["text-title", "--title", "#1d1d1c", "#faf7f7"],
  ["text-body", "--body", "#2c2b29", "#e5e3de"],
  ["text-subtitle", "--subtitle", "#5c5955", "#a8a5a0"],
  ["text-description", "--description", "#7c7975", "#7c7975"],
  ["primary", "--primary", "#1d1d1c", "#faf7f7"],
  ["success", "--success", "#10b981", "#34d399"],
  ["warning", "--warning", "#f59e0b", "#fbbf24"],
  ["danger", "--danger", "#ef4444", "#f87171"],
  ["info", "--info-fg", "#0ea5e9", "#38bdf8"],
];
const SAFE_COLOR = /^[#A-Za-z0-9(),.%\s/-]{1,64}$/;

export function artifactThemeCss(scheme: Scheme): string {
  const app = getComputedStyle(document.documentElement);
  const colors = THEME.map(([name, token, light, dark]) => {
    const value = app.getPropertyValue(token).trim();
    return `--${name}:${SAFE_COLOR.test(value) ? value : scheme === "dark" ? dark : light};`;
  });
  return `:root{color-scheme:${scheme};${colors.join("")}--font-sans:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC","Segoe UI",Roboto,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"PingFang SC","Noto Sans SC",monospace;}`;
}

/** The language that a page names itself. Ours is Chinese, so that its characters come in their simplified Chinese forms. */
function pageLanguage(html: string): string {
  return /<html\b[^>]*?\slang\s*=\s*["']?([A-Za-z0-9-]{2,35})/i.exec(html)?.[1] ?? "zh-CN";
}

/**
 * The whole document for the frame of an artifact. The policy comes before anything of the artifact, and the artifact's
 * HTML never gets into the app's own page.
 * `kept`: what its page stored on this device. `hosted`: the app listens to it. `pass`: what its messages carry after a press.
 * `at`: the `#part` it opens at.
 */
export function buildArtifactPage(html: string, { theme, kept = {}, hosted, pass, at }: { theme: Scheme; kept?: Record<string, string>; hosted: boolean; pass?: string; at?: string }): string {
  return (
    `<!doctype html><html lang="${pageLanguage(html)}" data-bosun-theme="${theme}"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PAGE_CSP}">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<style id="bosun-theme-vars">${artifactThemeCss(theme)}</style>` +
    `<style>${baseCss("var(--background)", "var(--text-body)", "var(--border)")}${RESPONSIVE_TABLE_GUARD_CSS}</style>` +
    `<script data-page="${escapeHtmlAttr(JSON.stringify({ hosted, kept, pass, at }))}">${pageScript}</script>` +
    `</head><body>${html}</body></html>`
  );
}
