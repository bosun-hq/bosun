import { artifactStorageBytes, MAX_ARTIFACT_STORAGE_BYTES, type ArtifactItem, type ArtifactReply, type ArtifactReplyReceipt } from "@bosun/client-core";
import { checkArtifactReplyPayload } from "@bosun/protocol";
import { ANNOTATION_KIND, readAnnotationEvent, type AnnotationEvent } from "./annotation.ts";
import { parseWebUrl } from "../markdown/web-url.ts";

const REPLIES_PER_WINDOW = 5;
const REPLY_WINDOW_MS = 60_000;
/** A page can't open one site after the other. */
const LINK_COOLDOWN_MS = 5_000;

export type ReplyStatus =
  | { state: "sending" }
  | { state: "sent"; disposition: ArtifactReplyReceipt["disposition"] }
  | { state: "error"; message: string };

export function artifactReplyFailure(reason: string): string {
  switch (reason) {
    case "needs_press": return "在产物里点一下才能发送回复";
    case "busy": return "上一条回复正在发送，请稍候";
    case "rate_limited": return "回复过于频繁（每分钟最多 5 次）";
    case "artifact_deleted": return "该产物已被删除，无法回复";
    case "thread_archived": return "原会话已归档，取消归档后可回复";
    case "read_only_thread": return "只读会话不支持回复";
    case "too_large": return "回复内容超出 64 KiB 限制";
    case "invalid": return "回复格式无效或该产物不支持回复";
    case "not_found": case "unknown_thread": return "未找到对应的产物或会话";
    case "target_offline": case "offline": return "机器离线，恢复在线后可回复";
    case "delivery_unknown": return "发送状态待确认，请在会话中查看";
    default: return "回复发送失败，请稍后重试";
  }
}

/** This machine and its network. A page must not reach them through the browser either. */
export function isPrivateHost(name: string): boolean {
  const host = name.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.includes(":")) return /^(?:::|::1|fe[89ab].*|f[cd].*|::ffff:.*)$/.test(host);
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return false;
  const [a, b] = parts as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export interface ArtifactBridgePort {
  item: ArtifactItem;
  /** Only a message that carries it came after a press in the page. */
  pass: string;
  /** Absent where the thread takes no messages. */
  reply?: ((reply: ArtifactReply) => Promise<ArtifactReplyReceipt>) | undefined;
  post(message: Record<string, unknown>): void;
  /** What the page kept so far. */
  kept: Record<string, string>;
  onKept(values: Record<string, string>): void;
  onReply(status: ReplyStatus): void;
  onReady(): void;
  /** `network`: it asked for something outside itself. `page`: it wanted to go to another page. */
  onBlocked(what: "network" | "page"): void;
  onStorageFull(): void;
  /** A link to another page of the same site. */
  onOpenPage(address: string): void;
  /** Where the person points, and where the parts are that they pointed at. */
  onAnnotation?(event: AnnotationEvent): void;
  /** Returns whether it was opened. */
  onOpenLink(url: string): boolean;
  now?: () => number;
}

/**
 * The app's side of an artifact's page. Everything in a message was written by the page, so nothing in it is trusted: it can
 * keep text, open a public site and send a message to its own thread, all within limits.
 */
export class ArtifactBridge {
  private kept: Record<string, string>;
  private sending = false;
  private readonly sentAt: number[] = [];
  private linkAt = -Infinity;
  private readonly now: () => number;

  constructor(private readonly port: ArtifactBridgePort) {
    this.kept = port.kept;
    this.now = port.now ?? Date.now;
  }

  handle(message: unknown): void {
    if (!message || typeof message !== "object") return;
    const { type, ...rest } = message as Record<string, unknown>;
    if (type === "bosun.ready") this.port.onReady();
    else if (type === "bosun.blocked") this.port.onBlocked(rest.what === "page" ? "page" : "network");
    else if (type === "bosun.storageWrite") this.keep(rest);
    else if (type === "bosun.openLink") { if (rest.pass === this.port.pass) this.openLink(rest.url); }
    else if (type === "bosun.openPage") { if (rest.pass === this.port.pass && typeof rest.address === "string" && rest.address.length <= 2048) this.port.onOpenPage(rest.address); }
    else if (typeof type === "string" && type.startsWith("bosun.annotation.")) {
      const event = rest.pass === this.port.pass ? readAnnotationEvent(type.slice("bosun.annotation.".length), rest) : undefined;
      if (event) this.port.onAnnotation?.(event);
    }
    else if (type === "bosun.reply" && typeof rest.requestId === "string") void this.reply(rest.requestId, rest);
  }

  private keep({ op, key, value }: Record<string, unknown>): void {
    let next: Record<string, string>;
    if (op === "clear") next = {};
    else if (typeof key !== "string") return;
    else if (op === "remove") next = Object.fromEntries(Object.entries(this.kept).filter(([name]) => name !== key));
    else if (op === "set" && typeof value === "string") next = Object.fromEntries([...Object.entries(this.kept).filter(([name]) => name !== key), [key, value]]);
    else return;
    if (op === "set" && artifactStorageBytes(next) > MAX_ARTIFACT_STORAGE_BYTES) return this.port.onStorageFull();
    this.kept = next;
    this.port.onKept(next);
  }

  private openLink(url: unknown): void {
    const web = typeof url === "string" ? parseWebUrl(url) : undefined;
    if (!web?.ok || isPrivateHost(new URL(web.href).hostname) || this.now() - this.linkAt < LINK_COOLDOWN_MS) return;
    if (this.port.onOpenLink(web.href)) this.linkAt = this.now();
  }

  private async reply(requestId: string, input: Record<string, unknown>): Promise<void> {
    const { item, reply, post, onReply } = this.port;
    const answer = (result: Record<string, unknown>) => post({ type: "bosun.replyResult", requestId, ...result });
    const fail = (reason: string) => {
      const message = artifactReplyFailure(reason);
      onReply({ state: "error", message });
      answer({ ok: false, reason, message });
    };
    if (!item.replies || !reply) return fail("invalid");
    if (input.pass !== this.port.pass) return fail("needs_press");
    // Only the person writes these, and never through the page.
    if ((input.data as { kind?: unknown } | null | undefined)?.kind === ANNOTATION_KIND) return fail("invalid");
    let payload: { text?: string; data?: unknown };
    try {
      payload = checkArtifactReplyPayload({ text: input.text, data: input.data });
    } catch (error) {
      return fail(codeOf(error, "invalid"));
    }
    if (this.sending) return fail("busy");
    const now = this.now();
    while (this.sentAt.length > 0 && this.sentAt[0]! <= now - REPLY_WINDOW_MS) this.sentAt.shift();
    if (this.sentAt.length >= REPLIES_PER_WINDOW) return fail("rate_limited");
    this.sentAt.push(now);
    this.sending = true;
    onReply({ state: "sending" });
    try {
      const { disposition } = await reply({ artifact: item.id, version: item.version, ...payload });
      onReply({ state: "sent", disposition });
      answer({ ok: true, disposition });
    } catch (error) {
      fail(codeOf(error, "unavailable"));
    } finally {
      this.sending = false;
    }
  }
}

const codeOf = (error: unknown, otherwise: string): string =>
  error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : otherwise;
