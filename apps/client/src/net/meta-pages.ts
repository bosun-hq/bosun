import {
  equalMetaCursor, extendMetaCursor, isMetaDigest, isMetaSubscriptionId, META_PAGE_BYTES, META_PAGE_ROWS, metaEnvelopeDigest,
  parseMetaEnvelope, parseMetaStreamCursor, type MetaEnvelope, type MetaStreamCursor,
} from "@bosun/protocol";
import { isId, isSequence, RelayIssue, type RelayMessage } from "./relay-pages";

export type MetaReceipt = { digest: string; at: MetaStreamCursor };
export type MetaRejection = { digest: string; reason: "stale_key" | "outcome_unknown" };
type MetaRow = { digest: string; at: MetaStreamCursor; envelope: MetaEnvelope };
export type VerifiedMetaPage = {
  after: MetaStreamCursor; next: MetaStreamCursor; head: MetaStreamCursor; rows: readonly MetaRow[];
};
const encoder = new TextEncoder();

export function readMetaReceipt(message: RelayMessage): MetaReceipt {
  const { digest, duplicate } = message;
  const at = parseMetaStreamCursor(message.at);
  if (Object.keys(message).length !== 6 || typeof duplicate !== "boolean" || !isMetaDigest(digest) || !at.seq) {
    throw new RelayIssue("invalid_message");
  }
  return { digest, at };
}

export function readMetaRejection(message: RelayMessage): MetaRejection {
  const { thread, id, digest, reason } = message;
  if (Object.keys(message).length !== 6 || !isId(thread) || !isMetaSubscriptionId(id) ||
      !isMetaDigest(digest) || (reason !== "stale_key" && reason !== "outcome_unknown")) throw new RelayIssue("invalid_message");
  return { digest, reason };
}

export class MetaPages {
  live = false;
  readonly publications = new Map<string, "sent" | "stored">();
  private rows: MetaRow[] = [];
  private bytes = 0;
  private verifiedPage = false;
  private observedHead: MetaStreamCursor;

  constructor(readonly id: string, private readonly account: string, private readonly thread: string,
    private cursor: MetaStreamCursor, readonly acceptsRejection: boolean, readonly compact = false) { this.observedHead = cursor; }

  get hasRows(): boolean { return this.rows.length > 0; }

  push(message: RelayMessage): void {
    const envelope = parseMetaEnvelope(message);
    const bytes = encoder.encode(JSON.stringify(message));
    if (envelope.thread !== this.thread || this.rows.length >= (this.live ? 1 : META_PAGE_ROWS) ||
        this.bytes + bytes.length > META_PAGE_BYTES) {
      throw new RelayIssue("invalid_message", this.thread);
    }
    const digest = metaEnvelopeDigest(bytes);
    const at = extendMetaCursor(this.account, this.thread, this.rows.at(-1)?.at ?? this.cursor, digest);
    this.rows.push({ digest, at, envelope });
    this.bytes += bytes.length;
  }

  end(message: RelayMessage): VerifiedMetaPage {
    const { count, thread, id } = message;
    const after = parseMetaStreamCursor(message.after);
    const next = parseMetaStreamCursor(message.next);
    const head = parseMetaStreamCursor(message.head);
    if (Object.keys(message).length !== 8 || thread !== this.thread || id !== this.id ||
        !isSequence(count) || count !== this.rows.length || (this.live && count !== 1) ||
        !equalMetaCursor(after, this.cursor)) throw new RelayIssue("invalid_message", this.thread);
    const calculated = this.rows.at(-1)?.at ?? after;
    if (!equalMetaCursor(calculated, next) || head.seq < next.seq ||
        (head.seq === next.seq && !equalMetaCursor(head, next)) ||
        head.seq < this.observedHead.seq ||
        (head.seq === this.observedHead.seq && !equalMetaCursor(head, this.observedHead))) {
      throw new RelayIssue("meta_recovery", this.thread);
    }
    if ((!count || this.live) && !equalMetaCursor(head, next)) throw new RelayIssue("invalid_message", this.thread);
    return { after, next, head, rows: this.rows };
  }

  applied(page: VerifiedMetaPage): void {
    this.cursor = page.next;
    this.observedHead = page.head;
    this.rows = [];
    this.bytes = 0;
    this.verifiedPage = true;
  }

  handoff(message: RelayMessage): void {
    if (Object.keys(message).length !== 6 || message.thread !== this.thread || message.id !== this.id ||
        this.live || this.hasRows || !this.verifiedPage) throw new RelayIssue("invalid_message", this.thread);
    if (!equalMetaCursor(parseMetaStreamCursor(message.meta), this.cursor) ||
        !equalMetaCursor(this.observedHead, this.cursor)) throw new RelayIssue("meta_recovery", this.thread);
    this.live = true;
  }
}
