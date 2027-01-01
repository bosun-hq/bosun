import { isRelayLoopback } from "@bosun/protocol";

/** The parts of the Berth API that Bosun uses: sandboxes of one project. */
export interface BerthConnection {
  /** Origin of the Berth panel. */
  url: string;
  org: string;
  project: string;
  /** A machine token of that project with `sandboxes:read` and `sandboxes:write`. */
  token: string;
}
export interface BerthSandbox {
  id: string;
  status: string;
  image?: string;
  memory_mb: number;
  storage_mode?: string;
  lifecycle_mode?: string;
  idle_action?: string;
  external_user_id?: string;
}
export type BerthFetch = (url: string, init: RequestInit) => Promise<Response>;

export class BerthError extends Error {
  /** `status` is 0 when Berth did not answer. */
  constructor(readonly step: string, readonly status: number, readonly code?: string) {
    super(`Berth ${step} failed (${status}${code ? ` ${code}` : ""})`);
    this.name = "BerthError";
  }
}

const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The token goes there, so it must be HTTPS. HTTP is for a stand-in on this computer. */
export function berthOrigin(raw: unknown): string | null {
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  if (!url || url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  return url.protocol === "https:" || (url.protocol === "http:" && isRelayLoopback(url.hostname)) ? url.origin : null;
}
export const isBerthId = (value: unknown): value is string => typeof value === "string" && ID.test(value);

export class Berth {
  private readonly base: string;

  constructor(private readonly connection: BerthConnection, private readonly fetcher: BerthFetch, private readonly signal: AbortSignal) {
    this.base = `${connection.url}/api/v1/orgs/${connection.org}/projects/${connection.project}/sandboxes`;
  }

  private async call(step: string, method: string, path: string, body?: object, timeoutMs = 30_000): Promise<unknown> {
    let response: Response, text: string;
    try {
      response = await this.fetcher(this.base + path, {
        // A redirect could take the token to another host.
        method, redirect: "error", signal: AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]),
        headers: { Authorization: `Bearer ${this.connection.token}`, ...(body && { "Content-Type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
      });
      text = await response.text();
    } catch { throw new BerthError(step, 0); }
    let parsed: unknown;
    try { parsed = text && text.length <= MAX_REPLY_BYTES ? JSON.parse(text) : undefined; } catch { /* Handled below. */ }
    if (!response.ok) {
      const code = isObj(parsed) && isObj(parsed.error) && typeof parsed.error.code === "string" ? parsed.error.code.slice(0, 64) : undefined;
      throw new BerthError(step, response.status, code);
    }
    return parsed;
  }

  private sandbox(step: string, raw: unknown): BerthSandbox {
    if (!isObj(raw) || !isBerthId(raw.id) || typeof raw.status !== "string") throw new BerthError(step, 502, "invalid_reply");
    return raw as unknown as BerthSandbox;
  }

  async create(input: object): Promise<BerthSandbox> {
    // Berth answers when the sandbox runs, which takes as long as the first download of the image.
    return this.sandbox("create", await this.call("create", "POST", "", input, 300_000));
  }
  async find(externalUserId: string): Promise<BerthSandbox | undefined> {
    const raw = await this.call("find", "GET", `?external_user_id=${encodeURIComponent(externalUserId)}`);
    const items = isObj(raw) && Array.isArray(raw.items) ? raw.items : [];
    // An older sandbox with the same name that ended cannot come back.
    const found = items.find(item => isObj(item) && item.external_user_id === externalUserId && item.status !== "failed" && item.status !== "expired");
    return found && this.sandbox("find", found);
  }
  async get(id: string): Promise<BerthSandbox> { return this.sandbox("get", await this.call("get", "GET", `/${id}`, undefined, 10_000)); }
  async start(id: string): Promise<BerthSandbox> { return this.sandbox("start", await this.call("start", "POST", `/${id}/start`, undefined, 300_000)); }
  /**
   * Starts a sleeping sandbox with the image that its template has now. The disk stays. Without the newer image, or when the
   * sandbox does not start with it, it runs with the one it had.
   */
  async wake(id: string, template: string): Promise<BerthSandbox> {
    const change = (body: object) => this.call("image", "PATCH", `/${id}`, body);
    const { image, status } = await this.get(id);
    let changed = false;
    if (status === "stopped") {
      try { changed = this.sandbox("image", await change({ template })).image !== image; }
      catch (error) { if (!(error instanceof BerthError)) throw error; }
    }
    try { return await this.start(id); }
    catch (error) {
      if (!changed || !image || !(error instanceof BerthError) || error.status === 409 || error.status === 0) throw error;
      await change({ image });
      return await this.start(id);
    }
  }
  async stop(id: string): Promise<BerthSandbox> { return this.sandbox("stop", await this.call("stop", "POST", `/${id}/stop`, undefined, 90_000)); }
  async keepAwake(id: string, seconds: number): Promise<void> { await this.call("keep_awake", "PATCH", `/${id}/timeout`, { idle_timeout_seconds: seconds }); }
  /** A sandbox that is gone already counts as deleted. */
  async delete(id: string): Promise<void> {
    try { await this.call("delete", "DELETE", `/${id}`, undefined, 90_000); }
    catch (error) { if (!(error instanceof BerthError && error.status === 404)) throw error; }
  }
  /** Runs a program in the sandbox and returns its exit code. `stdin` is in neither its arguments nor its environment. */
  async exec(id: string, argv: string[], stdin: string, timeoutMs: number): Promise<number> {
    const raw = await this.call("exec", "POST", `/${id}/exec`, { argv, stdin, timeout_ms: timeoutMs }, timeoutMs + 30_000);
    if (!isObj(raw) || typeof raw.exit_code !== "number") throw new BerthError("exec", 502, "invalid_reply");
    return raw.timed_out === true ? -1 : raw.exit_code;
  }
}
