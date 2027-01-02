import { join } from "node:path";

/**
 * The pages under /admin. `apps/admin` draws them in the browser; this file sends the document, with what the page has to
 * show as JSON in it, and the script and styles.
 */

export interface AdminDevice {
  device: string;
  role: string;
  addedAt?: number;
  revokedAt?: number;
  online: boolean;
  lastSeen?: number;
}

export type AdminPage =
  | { page: "sign-in"; machine: boolean; email: boolean; github: boolean; google: boolean }
  | { page: "home"; email: string; admin: boolean; account?: string; devices: AdminDevice[] }
  | { page: "machine"; result?: "approved" | "invalid" | "rate_limit" | "no_account" };

/** `invited` has not signed in yet, and `signed_in` has not set up Bosun yet. Neither has an account to disable. */
export const adminUserStatuses = ["active", "signed_in", "invited", "disabled"] as const;
export type AdminUserStatus = (typeof adminUserStatuses)[number];

export interface AdminUser {
  email: string;
  account: string | null;
  admin: boolean;
  status: AdminUserStatus;
  createdAt: number | null;
}

export interface AdminUsers {
  total: number;
  users: AdminUser[];
}

const titles = { "sign-in": "登录", home: "管理后台", machine: "批准命令行登录" };

export function adminPage(page: AdminPage, status = 200): Response {
  const data = JSON.stringify(page).replaceAll("<", "\\u003c");
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${titles[page.page]} · Bosun</title><link rel="stylesheet" href="/admin/client.css"></head><body><div id="root"></div><script type="application/json" id="page">${data}</script><noscript>请打开浏览器的 JavaScript 后再试。</noscript><script type="module" src="/admin/client.js"></script></body></html>`,
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
        // Menus and dialogs put a style element in the page while they are open.
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      },
    },
  );
}

const assets = {
  "/admin/client.js": { file: "client.js", type: "text/javascript; charset=utf-8" },
  "/admin/client.css": { file: "client.css", type: "text/css; charset=utf-8" },
};
type AssetPath = keyof typeof assets;
export const isAdminAsset = (path: string): path is AssetPath => Object.hasOwn(assets, path);

const source = join(import.meta.dir, "../../admin");
interface Asset { body: Uint8Array<ArrayBuffer>; gzip: Uint8Array<ArrayBuffer>; etag: string }
let loaded: Promise<Record<string, Asset>> | undefined;

/** An image of the API has the built files. A checkout has the source, and builds it on the first request. */
async function load() {
  const names = Object.values(assets).map(asset => asset.file);
  const built = join(source, "dist");
  const files = await Bun.file(join(built, "client.js")).exists()
    ? Object.fromEntries(await Promise.all(names.map(async name => [name, await Bun.file(join(built, name)).bytes()] as const)))
    : await ((await import(join(source, "build.ts"))) as { buildAdmin(): Promise<Record<string, Uint8Array<ArrayBuffer>>> }).buildAdmin();
  return Object.fromEntries(names.map(name => {
    const body = files[name];
    if (!body) throw new Error(`The admin pages have no ${name}`);
    return [name, { body, gzip: Bun.gzipSync(body), etag: `"${Bun.hash(body).toString(36)}"` }];
  }));
}

export async function adminAsset(req: Request, path: AssetPath): Promise<Response> {
  const { file, type } = assets[path];
  loaded ??= load().catch(error => { loaded = undefined; throw error; });
  const asset = (await loaded)[file]!;
  const headers = { "Cache-Control": "no-cache", "Content-Type": type, ETag: asset.etag, Vary: "Accept-Encoding", "X-Content-Type-Options": "nosniff" };
  if (req.headers.get("If-None-Match")?.replace(/^W\//, "") === asset.etag) return new Response(null, { status: 304, headers });
  return req.headers.get("Accept-Encoding")?.includes("gzip")
    ? new Response(asset.gzip, { headers: { ...headers, "Content-Encoding": "gzip" } })
    : new Response(asset.body, { headers });
}
