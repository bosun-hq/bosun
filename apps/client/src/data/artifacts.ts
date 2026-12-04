// Client-side Artifacts data helpers: record projection, verified blob loading, theme variable mapping,
// storage shim persistence, reply rate limiting (1 in-flight, 5 per 60s), and authenticated WebView bridge.
import { sha256 } from "@bosun/crypto";
import {
  b64u,
  checkArtifactReplyPayload,
  parseArtifactRecord,
  ProtocolError,
  type RecordBody,
} from "@bosun/protocol";
import type { ArtifactItem, ThreadId, TimelineRecord } from "./types";

export const MAX_STORAGE_AREA_BYTES = 5 * 1024 * 1024;
export const MAX_REPLIES_PER_WINDOW = 5;
export const REPLY_RATE_WINDOW_MS = 60_000;
export const OPEN_LINK_COOLDOWN_MS = 5_000;
const STORAGE_FLUSH_DEBOUNCE_MS = 120;

export type ArtifactReplyOutcome =
  | {
      ok: true;
      outcome: "accepted";
      disposition: "dispatched" | "queued" | "applied";
      item?: string;
      run?: string;
    }
  | {
      ok: false;
      reason: string;
      message?: string;
    };

export type ArtifactReplyStatus =
  | { state: "idle" }
  | { state: "sending"; at: number }
  | {
      state: "sent";
      disposition: "dispatched" | "queued" | "applied";
      item?: string;
      at: number;
    }
  | { state: "error"; reason: string; message: string; at: number };

export interface ArtifactSourcePort {
  /** Downloads, decrypts, and verifies the plaintext SHA-256 of an active artifact blob. */
  loadBytes(
    threadId: ThreadId,
    artifact: Pick<ArtifactItem, "artifact" | "version" | "bytes" | "sha256" | "blob" | "fileKey" | "storageId">,
  ): Promise<Uint8Array>;
  /** Sends a client-signed `artifact_reply` command to the thread's writer machine. */
  reply(
    threadId: ThreadId,
    input: { artifact: string; version: number; text?: string; data?: unknown },
  ): Promise<ArtifactReplyOutcome>;
  /** Sends a client-signed `artifact_delete` command to the thread's writer machine. */
  delete(threadId: ThreadId, artifactId: string): Promise<void>;
  /** Optional account identifier used to scope local storage persistence & cache files. */
  account?: string;
  /** Optional native loopback host module (`bosun/artifact-host`) for HTML/site rendering. */
  readonly host?: ArtifactHostModule;
  /** Optional persistent SQLite storage adapter (`bosun/local-store`) for artifact localStorage/sessionStorage. */
  readonly storage?: ArtifactStorageStore;
}

/** Structural interface matching Rust native module `bosun/artifact-host`. */
export interface ArtifactHostModule {
  available(): boolean;
  writeCache(
    account: string,
    artifactId: string,
    version: number,
    sha256B64u: string,
    bytes: Uint8Array | number[],
  ): string;
  clearCache(account?: string | null): void;
  deleteCacheEntry?(account: string, artifactId: string): void;
  start(options: {
    filePath: string;
    kind: "html" | "site";
    entry?: string;
    artifactId: string;
    title?: string;
    themeCss: string;
    colorScheme: "light" | "dark";
    storageSeedJson: string;
  }): {
    id: number;
    origin: string;
    shellUrl: string;
    hostToken: string;
    channelToken: string;
  };
  updateTheme(id: number, themeCss: string, colorScheme: "light" | "dark"): void;
  updateStorageSeed?(id: number, storageSeedJson: string): void;
  stop(id: number): void;
}

/** Structural interface matching Rust `bosun/local-store` artifact storage methods. */
export interface ArtifactStorageStore {
  getArtifactStorage(
    account: string,
    artifactId: string,
    now: number,
  ): Promise<{ local: Record<string, string>; session: Record<string, string> }>;
  setArtifactStorage(
    account: string,
    artifactId: string,
    area: "local" | "session",
    dataJson: string,
    now: number,
  ): Promise<{ evicted: string[]; bytes: number }>;
  deleteArtifactStorage(account: string, artifactId: string): Promise<void>;
}

/** Maps a validated `artifact` record body into a timeline `ArtifactItem`. */
export function projectArtifactRecord(body: RecordBody): ArtifactItem | undefined {
  if (body.kind !== "artifact") return undefined;
  let parsed: ReturnType<typeof parseArtifactRecord>;
  try {
    parsed = parseArtifactRecord(body);
  } catch {
    return undefined;
  }
  const d = parsed.data;
  if (d.state === "deleted") {
    return {
      kind: "artifact",
      id: body.item,
      artifact: d.artifact,
      version: d.version,
      state: "deleted",
      title: d.title,
      artifactKind: d.artifactKind,
      replies: false,
      ...(d.deletedBy !== undefined && { deletedBy: d.deletedBy }),
      updatedAt: d.updatedAt,
    };
  }
  return {
    kind: "artifact",
    id: body.item,
    artifact: d.artifact,
    version: d.version,
    state: "active",
    title: d.title,
    artifactKind: d.artifactKind,
    ...(d.entry !== undefined && { entry: d.entry }),
    ...(d.files !== undefined && { files: d.files }),
    bytes: d.bytes,
    sha256: d.sha256,
    blob: d.blob,
    fileKey: d.fileKey,
    ...(d.storageId !== undefined && { storageId: d.storageId }),
    replies: d.replies,
    updatedAt: d.updatedAt,
  };
}

/** Collects all active artifacts from a thread's timeline records, sorted newest first. */
export function collectThreadArtifacts(records: readonly TimelineRecord[]): ArtifactItem[] {
  const byId = new Map<string, ArtifactItem>();
  for (const row of records) {
    if (row.item.kind !== "artifact") continue;
    const prev = byId.get(row.item.artifact);
    if (
      !prev ||
      row.item.version > prev.version ||
      (row.item.version === prev.version &&
        (row.item.state === "deleted" || (prev.state !== "deleted" && row.item.updatedAt >= prev.updatedAt)))
    ) {
      byId.set(row.item.artifact, row.item);
    }
  }
  return [...byId.values()]
    .filter((a) => a.state === "active")
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.artifact < b.artifact ? -1 : 1));
}

/** Verifies decrypted artifact plaintext against the signed record's SHA-256 digest. */
export function verifyArtifactPlaintext(bytes: Uint8Array, expectedSha256B64u: string): boolean {
  return b64u(sha256(bytes)) === expectedSha256B64u;
}

/** Formats byte counts into compact human-readable strings for artifact cards and headers. */
export function formatArtifactBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Maps structured artifact reply error codes to concise user-facing Chinese messages. */
export function artifactReplyErrorMessage(reason: string): string {
  switch (reason) {
    case "busy":
      return "上一条回复正在发送，请稍候";
    case "rate_limited":
      return "回复过于频繁（每分钟最多 5 次）";
    case "artifact_deleted":
      return "该产物已被删除，无法回复";
    case "thread_archived":
      return "原会话已归档，取消归档后可回复";
    case "read_only_thread":
      return "只读会话不支持回复";
    case "too_large":
      return "回复内容超出 64 KiB 限制";
    case "invalid":
      return "回复格式无效或该产物不支持回复";
    case "not_found":
      return "未找到对应的产物或会话";
    case "delivery_unknown":
      return "发送状态待确认，请在会话中查看";
    default:
      return "回复发送失败，请稍后重试";
  }
}

/** Semantic theme token subset mapped from Bosun `theme.json` into sandboxed HTML artifacts. */
export interface ArtifactThemeTokens {
  background: string;
  surface: string;
  border: string;
  textTitle: string;
  textBody: string;
  textSubtitle: string;
  textDescription: string;
  primary: string;
  success: string;
  warning: string;
  danger: string;
  info: string;
}

const SAFE_CSS_COLOR = /^[#A-Za-z0-9(),.%\s/-]{1,64}$/;

function cssVal(value: string, fallback: string): string {
  return SAFE_CSS_COLOR.test(value) ? value : fallback;
}

/** Builds the CSS variable sheet injected into `<style id="bosun-theme-vars">` inside artifact WebViews. */
export function buildArtifactThemeCss(tokens: ArtifactThemeTokens, dark: boolean): string {
  const scheme = dark ? "dark" : "light";
  return `:root{color-scheme:${scheme};--background:${cssVal(tokens.background, dark ? "#1d1d1c" : "#fbfaf9")};--surface:${cssVal(tokens.surface, dark ? "#242423" : "#ffffff")};--border:${cssVal(tokens.border, dark ? "#333332" : "#e5e3de")};--text-title:${cssVal(tokens.textTitle, dark ? "#faf7f7" : "#1d1d1c")};--text-body:${cssVal(tokens.textBody, dark ? "#e5e3de" : "#2c2b29")};--text-subtitle:${cssVal(tokens.textSubtitle, dark ? "#a8a5a0" : "#5c5955")};--text-description:${cssVal(tokens.textDescription, dark ? "#7c7975" : "#7c7975")};--primary:${cssVal(tokens.primary, dark ? "#faf7f7" : "#1d1d1c")};--success:${cssVal(tokens.success, dark ? "#34d399" : "#10b981")};--warning:${cssVal(tokens.warning, dark ? "#fbbf24" : "#f59e0b")};--danger:${cssVal(tokens.danger, dark ? "#f87171" : "#ef4444")};--info:${cssVal(tokens.info, dark ? "#38bdf8" : "#0ea5e9")};--font-sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;}`;
}

/** Navigation guard for `<WebView onLoadStart / onNavigationStateChange>`: restricts top-level URLs to the loopback host. */
export function allowsArtifactNavigation(url: string, hostOrigin: string): boolean {
  if (!url || url === "about:blank") return true;
  try {
    return new URL(url).origin === new URL(hostOrigin).origin;
  } catch {
    return false;
  }
}

/** Per-artifact rate limiter enforcing at most 1 in-flight reply and 5 replies per 60-second sliding window. */
export class ArtifactReplyRateLimiter {
  private inFlight = false;
  private readonly timestamps: number[] = [];

  constructor(
    private readonly maxPerWindow = MAX_REPLIES_PER_WINDOW,
    private readonly windowMs = REPLY_RATE_WINDOW_MS,
  ) {}

  tryAcquire(now: number): { ok: true; release(): void } | { ok: false; reason: "busy" | "rate_limited" } {
    if (this.inFlight) return { ok: false, reason: "busy" };
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxPerWindow) {
      return { ok: false, reason: "rate_limited" };
    }
    this.inFlight = true;
    this.timestamps.push(now);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.inFlight = false;
      },
    };
  }
}

export interface ArtifactBridgeOptions {
  account: string;
  threadId: ThreadId;
  artifact: ArtifactItem;
  hostToken: string;
  initialStorage?: { local: Record<string, string>; session: Record<string, string> };
  storage?: ArtifactStorageStore;
  replyPort?: Pick<ArtifactSourcePort, "reply">;
  postToWebView(payload: string): void;
  onReplyStatus?(status: ArtifactReplyStatus): void;
  onStorageNotice?(message: string): void;
  onStorageChange?(seedJson: string): void;
  onReady?(): void;
  onOpenExternalLink?(url: string): void;
  now?: () => number;
  storageDebounceMs?: number;
}

const utf8Encoder = new TextEncoder();

function nullProtoStringMap(input?: Record<string, string>): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (!input) return out;
  for (const key of Object.keys(input)) {
    const val = input[key];
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  if (host.includes(":")) {
    return (
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:")
    );
  }
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const [a, b] = parts.map(Number) as [number, number, number, number];
    if (a === 127 || a === 0 || a === 10) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * Authenticated host-side bridge for one open artifact `<WebView>`.
 * Validates closure-private `hostToken` on every message, mediates storage persistence + LRU notices,
 * enforces reply rate limits & payload checks, and throttles external link opening.
 */
export class ArtifactBridge {
  private readonly local: Record<string, string>;
  private readonly session: Record<string, string>;
  private readonly rateLimiter = new ArtifactReplyRateLimiter();
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly flushTimers = new Map<"local" | "session", ReturnType<typeof setTimeout>>();
  private readonly flushChains = new Map<"local" | "session", Promise<void>>();
  private readonly dirtyAreas = new Set<"local" | "session">();
  private lastOpenLinkAt = -Infinity;
  private disposed = false;

  constructor(private readonly opts: ArtifactBridgeOptions) {
    this.local = nullProtoStringMap(opts.initialStorage?.local);
    this.session = nullProtoStringMap(opts.initialStorage?.session);
    this.now = opts.now ?? Date.now;
    this.debounceMs = opts.storageDebounceMs ?? STORAGE_FLUSH_DEBOUNCE_MS;
  }

  /** Serialized storage seed embedded into the sandboxed iframe's `name` attribute. */
  storageSeedJson(): string {
    return JSON.stringify({
      v: 1,
      id: this.opts.artifact.artifact,
      local: this.local,
      session: this.session,
    });
  }

  /** Pushes updated Bosun theme variables into the live artifact without reloading the page. */
  sendTheme(css: string, colorScheme: "light" | "dark"): void {
    if (this.disposed) return;
    this.opts.postToWebView(
      JSON.stringify({
        hostToken: this.opts.hostToken,
        type: "bosun.theme",
        css,
        colorScheme,
      }),
    );
  }

  /** Handles one raw message received from `<WebView onMessage>`. Drops anything lacking exact `hostToken`. */
  async handleMessage(raw: unknown): Promise<void> {
    if (this.disposed) return;
    let msg: Record<string, unknown> | null = null;
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          msg = parsed as Record<string, unknown>;
        }
      } catch {
        return;
      }
    } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      msg = raw as Record<string, unknown>;
    }
    if (!msg || msg.hostToken !== this.opts.hostToken) return;

    switch (msg.type) {
      case "bosun.ready":
      case "bosun.shellReady":
        this.opts.onReady?.();
        return;
      case "bosun.storageWrite":
        this.handleStorageWrite(msg);
        return;
      case "bosun.reply":
        await this.handleReply(msg);
        return;
      case "bosun.openLink":
        this.handleOpenLink(msg);
        return;
      default:
        return;
    }
  }

  private handleStorageWrite(msg: Record<string, unknown>): void {
    const area = msg.area;
    if (area !== "local" && area !== "session") return;
    const store = area === "local" ? this.local : this.session;
    const op = msg.op;

    if (op === "set") {
      if (typeof msg.key !== "string" || typeof msg.value !== "string") return;
      if (msg.key.length + msg.value.length > MAX_STORAGE_AREA_BYTES) {
        this.opts.onStorageNotice?.("产物本地存储已达 5 MiB 上限");
        return;
      }
      const candidate = Object.assign(Object.create(null) as Record<string, string>, store);
      candidate[msg.key] = msg.value;
      const encoded = JSON.stringify(candidate);
      if (utf8Encoder.encode(encoded).byteLength > MAX_STORAGE_AREA_BYTES) {
        this.opts.onStorageNotice?.("产物本地存储已达 5 MiB 上限");
        return;
      }
      store[msg.key] = msg.value;
    } else if (op === "remove") {
      if (typeof msg.key !== "string") return;
      delete store[msg.key];
    } else if (op === "clear") {
      for (const k of Object.keys(store)) delete store[k];
    } else {
      return;
    }

    this.opts.onStorageChange?.(this.storageSeedJson());
    this.dirtyAreas.add(area);
    this.scheduleStorageFlush(area);
  }

  private scheduleStorageFlush(area: "local" | "session"): void {
    if (!this.opts.storage || this.disposed) return;
    const prev = this.flushTimers.get(area);
    if (prev !== undefined) clearTimeout(prev);
    const run = () => {
      this.flushTimers.delete(area);
      void this.flushStorageArea(area);
    };
    if (this.debounceMs <= 0) {
      run();
    } else {
      const timer = setTimeout(run, this.debounceMs);
      this.flushTimers.set(area, timer);
    }
  }

  flushStorageArea(area: "local" | "session"): Promise<void> {
    if (!this.opts.storage) return Promise.resolve();
    const prev = this.flushChains.get(area) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      this.dirtyAreas.delete(area);
      const store = area === "local" ? this.local : this.session;
      const json = JSON.stringify(store);
      try {
        const res = await this.opts.storage!.setArtifactStorage(
          this.opts.account,
          this.opts.artifact.artifact,
          area,
          json,
          this.now(),
        );
        if (!this.disposed && res.evicted.length > 0) {
          this.opts.onStorageNotice?.(`本地存储超出 20 MiB 预算，已清理 ${res.evicted.length} 个较早产物的缓存状态`);
        }
      } catch (err) {
        if (!this.disposed) {
          const msg = err instanceof Error && err.message.includes("QUOTA")
            ? "产物本地存储已达 5 MiB 上限"
            : "产物本地状态保存失败";
          this.opts.onStorageNotice?.(msg);
        }
      }
    });
    const tracked = run.finally(() => {
      if (this.flushChains.get(area) === tracked) this.flushChains.delete(area);
    });
    this.flushChains.set(area, tracked);
    return tracked;
  }

  private async handleReply(msg: Record<string, unknown>): Promise<void> {
    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    if (!requestId) return;

    const replyBack = (result: Record<string, unknown>) => {
      if (this.disposed) return;
      this.opts.postToWebView(
        JSON.stringify({
          hostToken: this.opts.hostToken,
          type: "bosun.replyResult",
          requestId,
          ...result,
        }),
      );
    };

    const fail = (reason: string) => {
      const message = artifactReplyErrorMessage(reason);
      if (!this.disposed) this.opts.onReplyStatus?.({ state: "error", reason, message, at: this.now() });
      replyBack({ ok: false, reason, message });
    };

    if (this.opts.artifact.state !== "active") {
      fail("artifact_deleted");
      return;
    }
    if (!this.opts.artifact.replies || !this.opts.replyPort) {
      fail("invalid");
      return;
    }

    let validated: { text?: string; data?: unknown };
    try {
      validated = checkArtifactReplyPayload({ text: msg.text, data: msg.data });
    } catch (err) {
      fail(err instanceof ProtocolError ? err.code : "invalid");
      return;
    }

    const lease = this.rateLimiter.tryAcquire(this.now());
    if (!lease.ok) {
      fail(lease.reason);
      return;
    }

    this.opts.onReplyStatus?.({ state: "sending", at: this.now() });
    try {
      const outcome = await this.opts.replyPort.reply(this.opts.threadId, {
        artifact: this.opts.artifact.artifact,
        version: this.opts.artifact.version,
        ...(validated.text !== undefined && { text: validated.text }),
        ...(validated.data !== undefined && { data: validated.data }),
      });
      if (outcome.ok) {
        if (!this.disposed) {
          this.opts.onReplyStatus?.({
            state: "sent",
            disposition: outcome.disposition,
            ...(outcome.item && { item: outcome.item }),
            at: this.now(),
          });
        }
        replyBack({
          ok: true,
          outcome: outcome.outcome,
          disposition: outcome.disposition,
          ...(outcome.item && { item: outcome.item }),
        });
      } else {
        fail(outcome.reason);
      }
    } catch (err) {
      fail(err instanceof ProtocolError ? err.code : "unavailable");
    } finally {
      lease.release();
    }
  }

  private handleOpenLink(msg: Record<string, unknown>): void {
    if (typeof msg.url !== "string" || !this.opts.onOpenExternalLink) return;
    let parsed: URL;
    try {
      parsed = new URL(msg.url);
    } catch {
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    if (parsed.username || parsed.password || isPrivateOrLoopbackHost(parsed.hostname)) return;
    const now = this.now();
    if (now - this.lastOpenLinkAt < OPEN_LINK_COOLDOWN_MS) return;
    this.lastOpenLinkAt = now;
    this.opts.onOpenExternalLink(parsed.href);
  }

  /** Stops pending timers and optionally flushes dirty storage writes before shutdown. */
  dispose(options: { flush?: boolean } = {}): void {
    this.disposed = true;
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    if (options.flush !== false && this.opts.storage) {
      for (const area of [...this.dirtyAreas]) {
        void this.flushStorageArea(area);
      }
    }
    this.dirtyAreas.clear();
  }
}
