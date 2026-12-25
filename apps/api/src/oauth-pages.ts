/**
 * The few pages a browser shows during a GitHub or Google sign-in. They follow the client's sign-in
 * screen (`apps/web/src/screens/SignInScreen.tsx`), and stay free of scripts and external files
 * because the account origin serves them under `default-src 'none'`.
 */

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfaf9;--title:#161616;--text:#554f4c;--muted:#7a6f6b;--line:#49150031;--hover:#60000008;--primary:#1d1d1c;--on-primary:#fff;--primary-hover:#333130;--poster:#1d1d1c;--poster-line:transparent;--ease:cubic-bezier(.23,1,.32,1)}
@media (prefers-color-scheme:dark){:root{--bg:#1d1d1c;--title:#e5dcd9;--text:#d0c4c0;--muted:#ab9e9a;--line:#ffe8dc38;--hover:#ffdbc917;--primary:#faf7f7;--on-primary:#000;--primary-hover:#f6f0ec;--poster:#161616;--poster-line:#ffdcc61f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/24px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif;-webkit-font-smoothing:antialiased}
.shell{display:grid;grid-template-columns:minmax(0,clamp(320px,38vw,520px)) minmax(0,1fr);gap:12px;min-height:100vh;min-height:100dvh;padding:12px}
.poster{display:flex;flex-direction:column;justify-content:space-between;gap:24px;padding:32px;border:1px solid var(--poster-line);border-radius:20px;background:var(--poster);color:#f6f0ec;overflow:hidden}
.mark{display:flex;align-items:center;gap:6px;font-size:16px;font-weight:600;letter-spacing:-.02em}
.flags{display:block;height:clamp(200px,46vh,400px);aspect-ratio:260/400;overflow:visible}
.flags g{transform-box:fill-box;transform-origin:0 50%;animation:unfurl .8s var(--ease) both}
.poster p{margin:0;color:#ab9e9a;font-size:13px;line-height:18px}
main{display:flex;align-items:center;justify-content:center;padding:32px 24px}
.col{width:100%;max-width:400px;animation:rise .4s var(--ease) both}
h1{margin:0 0 8px;color:var(--title);font-size:28px;line-height:36px;font-weight:500;letter-spacing:-.01em}
.col p{margin:0;overflow-wrap:anywhere}
.col .account{margin:24px 0 0;padding:16px 0;border:solid var(--line);border-width:1px 0;color:var(--title);font-weight:500;overflow-wrap:anywhere}
.account span{display:block;color:var(--muted);font-size:13px;line-height:18px;font-weight:400}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:24px}
.button{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 24px;border:1px solid var(--primary);border-radius:999px;background:var(--primary);color:var(--on-primary);font:inherit;font-weight:500;text-decoration:none;cursor:pointer;transition:background-color .1s,transform .1s}
.button.quiet{border-color:var(--line);background:transparent;color:var(--title)}
@media (hover:hover){.button:hover{background:var(--primary-hover)}.button.quiet:hover{background:var(--hover)}}
.button:active{transform:scale(.98)}
.button:focus-visible{outline:2px solid var(--title);outline-offset:2px}
@keyframes rise{from{opacity:0;transform:translateY(10px)}}
@keyframes unfurl{from{transform:scaleX(.4);opacity:0}}
@media (max-width:760px){.shell{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 1fr}.poster{flex-direction:row;align-items:center;padding:20px 24px}.poster p{display:none}.flags{height:88px}main{align-items:flex-start;padding:40px 12px 24px}.button{flex:1 1 100%}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

const POSTER = `<aside class="poster" aria-hidden="true"><div class="mark"><svg width="22" height="22" viewBox="0 0 64 64" fill="none"><path d="M20 8.5V55.5" stroke="#f6f0ec" stroke-width="5" stroke-linecap="round"/><path d="M20 11H50L41.5 22.5L50 34H20Z" fill="#d9a441" stroke="#d9a441" stroke-width="4" stroke-linejoin="round"/><circle cx="30.5" cy="22.5" r="3.8" fill="#1d1d1c"/></svg>Bosun</div><svg class="flags" viewBox="0 0 260 400"><rect x="37" y="8" width="6" height="384" rx="3" fill="#f6f0ec"/><g><path fill="#d9a441" d="M40 20C110 12 180 30 250 24L212 76L250 128C180 134 110 116 40 124Z"/><circle cx="88" cy="72" r="12" fill="#1d1d1c"/></g><g><path fill="#e96834" d="M40 156C90 150 140 164 190 159L190 211C140 216 90 202 40 208Z"/></g><g><path fill="#2a78d6" d="M40 224C97 224 153 242 210 243L210 263C153 272 97 266 40 276Z"/></g><g><path fill="#d6409f" d="M40 292C93 286 147 300 200 295L176 321L200 347C147 352 93 338 40 344Z"/></g></svg><p>本机优先 · 端到端加密</p></aside>`;

export interface OAuthPage {
  title: string;
  detail: string;
  /** Where "返回 Bosun" leads. */
  link?: string;
  /** Follow `link` without waiting for a click. */
  follow?: boolean;
  /** Ask before releasing the session to whoever started this attempt. */
  confirm?: { state: string; email: string };
  status?: number;
}

export function oauthPage({ title, detail, link, follow, confirm, status = 200 }: OAuthPage): Response {
  const refresh = link && follow ? `<meta http-equiv="refresh" content="0;url=${escape(link)}">` : "";
  const account = confirm ? `<p class="account"><span>登录账号</span>${escape(confirm.email)}</p>` : "";
  const actions = confirm
    ? `<form class="actions" method="post" action="/v0/auth/oauth/complete"><input type="hidden" name="state" value="${escape(confirm.state)}"><button class="button" name="decision" value="allow">确认登录</button><button class="button quiet" name="decision" value="cancel">取消</button></form>`
    : link ? `<div class="actions"><a class="button" href="${escape(link)}">返回 Bosun</a></div>` : "";
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${escape(title)}</title><style>${STYLE}</style></head><body><div class="shell">${POSTER}<main><div class="col"><h1>${escape(title)}</h1><p>${escape(detail)}</p>${account}${actions}</div></main></div></body></html>`,
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        // `same-origin` for the form, not `no-referrer`: the latter makes browsers send `Origin: null`, which the POST must refuse.
        "Referrer-Policy": confirm ? "same-origin" : "no-referrer",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${confirm ? "'self'" : "'none'"}; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}
