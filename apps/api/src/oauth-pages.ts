/**
 * The few pages a browser shows during a GitHub or Google sign-in. They use the colours of the client's
 * sign-in screen (`apps/web/src/screens/SignInScreen.tsx`), and stay free of scripts and external files
 * because the account origin serves them under `default-src 'none'`.
 */

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfaf9;--title:#161616;--text:#6b615d;--field:#f3eeeb;--hover:#60000008;--primary:#1d1d1c;--on-primary:#fff;--primary-hover:#333130;--tile:#1d1d1c;--tile-line:transparent;--ease:cubic-bezier(.23,1,.32,1)}
@media (prefers-color-scheme:dark){:root{--bg:#1d1d1c;--title:#f0e8e5;--text:#ab9e9a;--field:#2b2a29;--hover:#ffdbc917;--primary:#faf7f7;--on-primary:#000;--primary-hover:#e5dcd9;--tile:#111110;--tile-line:#ffdcc61f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/24px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif;-webkit-font-smoothing:antialiased}
main{display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;max-width:368px;min-height:100vh;min-height:100dvh;margin:0 auto;padding:32px 24px 12vh;text-align:center;animation:rise .4s var(--ease) both}
.tile{position:relative;display:grid;place-items:center;width:72px;height:72px;margin-bottom:28px;border-radius:18px;background:var(--tile);box-shadow:inset 0 0 0 1px var(--tile-line),0 12px 24px -12px #0006}
.badge{position:absolute;right:-7px;bottom:-7px;width:28px;height:28px;border:3px solid var(--bg);border-radius:50%;animation:pop .35s var(--ease) .2s both}
h1{margin:0 0 8px;color:var(--title);font-size:24px;line-height:32px;font-weight:600;letter-spacing:-.01em}
p{margin:0;text-wrap:balance}
.account{width:100%;margin-top:24px;padding:12px 16px;border-radius:12px;background:var(--field);color:var(--title);font-weight:500;overflow-wrap:anywhere}
.actions{display:flex;flex-direction:column;gap:4px;width:100%;margin-top:24px}
.button{display:flex;align-items:center;justify-content:center;min-height:48px;padding:0 24px;border:0;border-radius:12px;background:var(--primary);color:var(--on-primary);font:inherit;font-weight:500;text-decoration:none;cursor:pointer;transition:background-color .1s,transform .1s}
.button.quiet{background:transparent;color:var(--text)}
@media (hover:hover){.button:hover{background:var(--primary-hover)}.button.quiet:hover{background:var(--hover)}}
.button:active{transform:scale(.98)}
.button:focus-visible{outline:2px solid var(--title);outline-offset:2px}
.account+.actions{margin-top:12px}
@keyframes rise{from{opacity:0;transform:translateY(8px)}}
@keyframes pop{from{opacity:0;transform:scale(.6)}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

const BADGE = {
  done: `<svg class="badge" viewBox="0 0 22 22"><circle cx="11" cy="11" r="11" fill="#00865f"/><path d="M6.5 11.3l3 3 6-6.3" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  failed: `<svg class="badge" viewBox="0 0 22 22"><circle cx="11" cy="11" r="11" fill="#c2410c"/><path d="M11 6v5.6M11 15.4v.1" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>`,
};

const tile = (result?: keyof typeof BADGE) =>
  `<div class="tile" aria-hidden="true"><svg width="40" height="40" viewBox="0 0 64 64" fill="none"><path d="M20 8.5V55.5" stroke="#f6f0ec" stroke-width="5" stroke-linecap="round"/><path d="M20 11H50L41.5 22.5L50 34H20Z" fill="#d9a441" stroke="#d9a441" stroke-width="4" stroke-linejoin="round"/><circle cx="30.5" cy="22.5" r="3.8" fill="#1d1d1c"/></svg>${result ? BADGE[result] : ""}</div>`;

export interface OAuthPage {
  title: string;
  detail: string;
  result?: keyof typeof BADGE;
  /** Where "返回 Bosun" leads. */
  link?: string;
  /** Follow `link` without waiting for a click. */
  follow?: boolean;
  /** Ask before going on. `field` and `value` name the attempt; `next` is the other origin that the answer leads to. */
  confirm?: { email: string; action: string; field: string; value: string; label: string; next?: string };
  status?: number;
}

export function oauthPage({ title, detail, result, link, follow, confirm, status = 200 }: OAuthPage): Response {
  const refresh = link && follow ? `<meta http-equiv="refresh" content="0;url=${escape(link)}">` : "";
  const account = confirm ? `<p class="account">${escape(confirm.email)}</p>` : "";
  const actions = confirm
    ? `<form class="actions" method="post" action="${escape(confirm.action)}"><input type="hidden" name="${escape(confirm.field)}" value="${escape(confirm.value)}"><button class="button" name="decision" value="allow">${escape(confirm.label)}</button><button class="button quiet" name="decision" value="cancel">取消</button></form>`
    : link ? `<div class="actions"><a class="button" href="${escape(link)}">返回 Bosun</a></div>` : "";
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${tile(result)}<h1>${escape(title)}</h1><p>${escape(detail)}</p>${account}${actions}</main></body></html>`,
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        // `same-origin` for the form, not `no-referrer`: the latter makes browsers send `Origin: null`, which the POST must refuse.
        "Referrer-Policy": confirm ? "same-origin" : "no-referrer",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${confirm ? `'self'${confirm.next ? ` ${confirm.next}` : ""}` : "'none'"}; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}
