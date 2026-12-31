import { timingSafeEqual } from "node:crypto";
import { b64u } from "@bosun/protocol";
import { readBoundedRequestBytes } from "./better-upload.ts";
import type { DeviceHttpAuthenticator } from "./blobs.ts";

/**
 * Websites on here.now with the key of this server. A machine asks for upload links, sends the files straight to the
 * storage of here.now and asks for the site to go live. The key stays here and the files never pass through.
 */
export const WEBSITES_PATH = "/v0/websites";
export const WEBSITES_FINALIZE_PATH = "/v0/websites/finalize";
export const WEBSITES_DELETE_PATH = "/v0/websites/delete";

const ORIGIN = "https://here.now";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 2_000;
const MAX_SITE_BYTES = 52 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const SLUG = /^[a-z0-9-]{1,100}$/;
const VERSION = /^[A-Za-z0-9_.:-]{1,200}$/;
const HASH = /^[0-9a-f]{64}$/;
const CONTENT_TYPE = /^[a-z0-9.+-]{1,64}\/[a-z0-9.+-]{1,64}(; charset=utf-8)?$/;

export interface WebsiteOptions {
  apiKey: string;
  /** A stand-in for here.now in tests. */
  origin?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (entry: Record<string, unknown>) => void;
}
interface SiteFile { path: string; size: number; contentType: string; hash: string }

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const answer = (status: number, body: object) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (status: number, code: string) => answer(status, { code });

function parseFiles(raw: unknown): SiteFile[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FILES) return null;
  const files = new Map<string, SiteFile>();
  let total = 0;
  for (const file of raw) {
    if (!isObj(file) || Object.keys(file).length !== 4) return null;
    const { path, size, contentType, hash } = file;
    if (typeof path !== "string" || path.length > 1024 || /[\u0000-\u001f\u007f\\?#%:]/.test(path) ||
        path.split("/").some(part => part === "" || part.startsWith("."))) return null;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
    if (typeof contentType !== "string" || !CONTENT_TYPE.test(contentType) || typeof hash !== "string" || !HASH.test(hash)) return null;
    if (files.has(path)) return null;
    files.set(path, { path, size, contentType, hash });
    total += size;
  }
  return total <= MAX_SITE_BYTES && files.has("index.html") ? [...files.values()] : null;
}

export class Websites {
  private readonly origin: string;
  private readonly fetch: NonNullable<WebsiteOptions["fetch"]>;

  constructor(private readonly opts: WebsiteOptions, private readonly budget: (account: string) => boolean | Promise<boolean>) {
    this.origin = opts.origin ?? ORIGIN;
    this.fetch = opts.fetch ?? fetch;
  }

  /** Names a site for the account that made it, so that no other account can change it. Nothing about it is stored here. */
  private handle(account: string, slug: string): string {
    const mac = new Bun.CryptoHasher("sha256", this.opts.apiKey).update(`bosun/website/v0\0${account}\0${slug}`).digest();
    return `${slug}.${b64u(new Uint8Array(mac))}`;
  }

  private slugOf(account: string, site: unknown): string | null {
    if (typeof site !== "string" || site.length > 200) return null;
    const slug = site.slice(0, site.lastIndexOf("."));
    if (!SLUG.test(slug)) return null;
    const [given, own] = [Buffer.from(site), Buffer.from(this.handle(account, slug))];
    return given.length === own.length && timingSafeEqual(given, own) ? slug : null;
  }

  private address(raw: unknown, suffix: string): string | null {
    const url = typeof raw === "string" ? URL.parse(raw) : null;
    if (!url || url.username || url.password || url.hash) return null;
    if (url.origin === this.opts.origin) return url.href;
    return url.protocol === "https:" && !url.port && url.hostname.endsWith(suffix) ? url.href : null;
  }

  private async call(method: string, path: string, body?: object): Promise<{ status: number; body: Record<string, unknown> }> {
    let response: Response;
    try {
      response = await this.fetch(`${this.origin}/api/v1/publish${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json", "X-HereNow-Client": "bosun/api" },
        ...(body && { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      const parsed: unknown = text.length <= MAX_REPLY_BYTES && text ? JSON.parse(text) : {};
      return { status: response.status, body: isObj(parsed) ? parsed : {} };
    } catch {
      return { status: 0, body: {} };
    }
  }

  /** The code for the machine. What here.now said about the key or the plan is only for the log of this server. */
  private failed(account: string, step: string, { status, body }: { status: number; body: Record<string, unknown> }): Response {
    const reason = typeof body.error === "string" ? body.error.slice(0, 100) : undefined;
    this.opts.log?.({ ev: "website_failed", account, step, http: status, ...(reason && { reason }) });
    return status === 429 ? refuse(429, "rate_limited") : refuse(502, "unavailable");
  }

  async handleRequest(req: Request, path: string, authenticate: DeviceHttpAuthenticator): Promise<Response> {
    if (req.method !== "POST") return refuse(405, "method_not_allowed");
    const raw = await readBoundedRequestBytes(req, MAX_REQUEST_BYTES);
    if (!raw) return refuse(413, "too_large");
    const verified = await authenticate(req, raw, path);
    if (!verified.ok) return refuse(verified.status, verified.code);
    const { account } = verified.member;
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { return refuse(400, "invalid"); }
    if (!isObj(body)) return refuse(400, "invalid");
    if (path === WEBSITES_PATH) {
      if (!await this.budget(account)) return refuse(429, "rate_limited");
      return this.prepare(account, body);
    }
    const slug = this.slugOf(account, body.site);
    if (!slug) return refuse(404, "not_found");
    return path === WEBSITES_FINALIZE_PATH ? this.finalize(account, slug, body.version) : this.remove(account, slug);
  }

  private async prepare(account: string, body: Record<string, unknown>): Promise<Response> {
    const files = parseFiles(body.files);
    const { title, site } = body;
    if (!files || (title !== undefined && (typeof title !== "string" || title.length > 80))) return refuse(400, "invalid");
    const wanted = { files, ...(title && { displayName: title }) };
    const known = site === undefined ? null : this.slugOf(account, site);
    let reply = known ? await this.call("PUT", `/${known}`, wanted) : undefined;
    // The site was removed on here.now, or it was made with an earlier key.
    if (!reply || reply.status === 404 || reply.status === 403) reply = await this.call("POST", "", wanted);
    if (reply.status < 200 || reply.status > 299) return this.failed(account, "prepare", reply);
    const { slug, upload } = reply.body;
    if (typeof slug !== "string" || !SLUG.test(slug) || !isObj(upload) || typeof upload.versionId !== "string" ||
        !VERSION.test(upload.versionId) || !Array.isArray(upload.uploads)) return this.failed(account, "prepare", reply);
    const paths = new Set(files.map(file => file.path));
    const uploads = [];
    for (const item of upload.uploads) {
      const url = isObj(item) && typeof item.path === "string" && paths.has(item.path) ? this.address(item.url, ".r2.cloudflarestorage.com") : null;
      if (!url) return this.failed(account, "prepare", reply);
      uploads.push({ path: (item as { path: string }).path, url });
    }
    return answer(200, { site: this.handle(account, slug), version: upload.versionId, uploads });
  }

  private async finalize(account: string, slug: string, version: unknown): Promise<Response> {
    if (typeof version !== "string" || !VERSION.test(version)) return refuse(400, "invalid");
    const reply = await this.call("POST", `/${slug}/finalize`, { versionId: version });
    const url = this.address(reply.body.siteUrl, ".here.now");
    if (reply.status < 200 || reply.status > 299 || reply.body.success !== true || !url) return this.failed(account, "finalize", reply);
    this.opts.log?.({ ev: "website_published", account, slug });
    return answer(200, { url });
  }

  private async remove(account: string, slug: string): Promise<Response> {
    const reply = await this.call("DELETE", `/${slug}`);
    if (reply.status !== 404 && (reply.status < 200 || reply.status > 299)) return this.failed(account, "delete", reply);
    this.opts.log?.({ ev: "website_deleted", account, slug });
    return answer(200, { deleted: true });
  }
}
