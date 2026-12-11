import { openThreadRecord, type Keyring, type ThreadDeletionHead } from "@bosun/identity";
import { b64u, genesisHash, MAX_ENVELOPE_BYTES, type RecordBody } from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import type { RelaySettings } from "../relay-client.ts";
import type { DaemonStore } from "../store.ts";
import { cutUtf8 } from "../writer.ts";
import { clearRecallKeys, RemoteRecall } from "./remote.ts";
import type { RecallPage, RecallPosition } from "./session.ts";
import type { RecallRequest } from "./tools.ts";

interface HistoryOptions {
  identity: IdentityProvider;
  store: DaemonStore;
  relay?: RelaySettings;
  isolated(thread: string): boolean;
  hidden(thread: string): boolean;
}

interface Message {
  item: string;
  role: "user" | "assistant";
  text: string;
}

const TEXT_BYTES = 4_096;
const recalledKinds = new Set(["thread", "user_message", "assistant_message", "secret_request", "approval_request", "plan_review", "question"]);
const genesis = b64u(genesisHash());
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function messageOf(body: RecordBody): Message | undefined {
  if (body.status !== "completed" || (body.kind !== "user_message" && body.kind !== "assistant_message") ||
      typeof body.data.text !== "string") return;
  return { item: body.item, role: body.kind === "user_message" ? "user" : "assistant", text: body.data.text };
}

/** The best-effort secret screen of remote recall, also applied to carried context (§8.8). */
export function screen(text: string, binds: ReadonlySet<string>): string {
  let result = text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\bBearer[ \t]+[^\s,;]+/gi, "[redacted]")
    .replace(/["']?\b(?:api[_ -]?key|token|password|secret)["']?[ \t]*[:=][ \t]*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;]+)/gi, "[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/g, "[redacted]");
  for (const bind of binds) result = result.replaceAll(bind, "[redacted]");
  return result;
}

const object = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : undefined;

interface History {
  thread: string;
  header: RecordBody;
  secret: boolean;
  binds: Set<string>;
  messages(): Iterable<Message>;
}

function rememberBind(body: RecordBody, binds: Set<string>): void {
  if (typeof body.data.bind === "string" && body.data.bind.length >= 16) binds.add(body.data.bind);
}

export class RecallHistory {
  constructor(private readonly options: HistoryOptions) {}

  private local(thread: string): History | undefined {
    const { identity, store } = this.options;
    if (store.deletionFenced(thread)) return;
    const first = store.envelopeAt(thread, 0, 1);
    const last = store.lastEnvelope(thread);
    if (!first || first.prev !== genesis || !last || last.author !== identity.machine.device ||
        !identity.keyForRecord(thread, last.key, last.epoch)) return;
    const context = identity.threadMetaContext(thread);
    const open = (epoch: number, seq: number) => {
      const envelope = store.envelopeAt(thread, epoch, seq);
      if (!envelope) throw new Error("Recall record unavailable");
      const opened = openThreadRecord(envelope, context);
      return opened.supported ? opened.body : undefined;
    };
    const header = open(0, 1);
    if (!header || header.kind !== "thread" || header.data.machine !== identity.machine.device) return;
    const secret = store.items(thread, "secret_request").length > 0;
    const binds = new Set<string>();
    for (const kind of ["approval_request", "plan_review", "question"]) {
      for (const body of store.items(thread, kind)) rememberBind(body, binds);
    }
    return { thread, header, secret, binds, *messages() {
      const locations = store.log.db.prepare<{ epoch: number; seq: number }, [string]>(`
        SELECT epoch, seq FROM items WHERE thread = ? AND status = 'completed'
        AND kind IN ('user_message', 'assistant_message') ORDER BY epoch, seq
      `);
      try {
        for (const { epoch, seq } of locations.iterate(thread)) {
          const body = open(epoch, seq);
          const message = body && messageOf(body);
          if (message) yield message;
        }
      } finally {
        locations.finalize();
      }
    } };
  }

  private visible(caller: string, history: History, scope: RecallRequest["scope"]): boolean {
    const { thread, header } = history;
    if (this.options.hidden(thread) || this.options.store.deletionFenced(thread)) return false;
    if (thread === caller) return true;
    if (this.options.store.item(caller, "itm_thread")?.data.parent) return false;
    const parent = object(header.data.parent);
    if (parent && parent.thread !== caller) return false;
    if (scope !== "project") return true;
    if (this.options.isolated(caller) || this.options.isolated(thread)) return false;
    const source = this.options.store.item(caller, "itm_thread");
    const project = object(source?.data.project);
    const target = object(header.data.project);
    return typeof project?.id === "string" && !!project.id && project.id === target?.id;
  }

  async page(caller: string, request: RecallRequest, after: RecallPosition | undefined, signal: AbortSignal): Promise<RecallPage | null> {
    const { store, relay, identity } = this.options;
    const target = request.tool === "bosun_thread_read" ? request.thread : undefined;
    if (store.deletionFenced(caller) || (target && store.deletionFenced(target))) return null;
    let remote: RemoteRecall | undefined;
    const heads = new Map<string, { head: ThreadDeletionHead; writer: string }>();
    const visiblePage = async (page: RecallPage): Promise<RecallPage | null> => {
      const returned = new Set([
        ...(page.next ? [page.next.thread] : []),
        ...page.items.flatMap(item => "thread" in item && typeof item.thread === "string" ? [item.thread] : []),
      ]);
      for (const thread of returned) {
        const proof = heads.get(thread);
        if (proof) await remote!.assertLive(thread, proof.writer, proof.head);
      }
      signal.throwIfAborted();
      remote?.signal.throwIfAborted();
      if (store.deletionFenced(caller) || (target && store.deletionFenced(target)) ||
          (page.next && store.deletionFenced(page.next.thread)) || page.items.some(item => {
            const thread = "thread" in item ? item.thread : undefined;
            return typeof thread === "string" && store.deletionFenced(thread);
          })) return null;
      return page;
    };
    const callerHeader = store.item(caller, "itm_thread");
    const callerProject = object(callerHeader?.data.project)?.id;
    const candidates = (target ? [target] : store.threads().map(info => info.thread)).filter(thread => {
      if (this.options.hidden(thread) || store.deletionFenced(thread) || !store.thread(thread)) return false;
      if (thread === caller) return true;
      if (callerHeader?.data.parent) return false;
      const header = store.item(thread, "itm_thread");
      const parent = object(header?.data.parent);
      if (parent && parent.thread !== caller) return false;
      return request.scope !== "project" || (typeof callerProject === "string" && !!callerProject &&
        !this.options.isolated(caller) && !this.options.isolated(thread) && object(header?.data.project)?.id === callerProject);
    });
    const local = new Set(candidates);
    remote = request.scope === "account" && relay && relay.token === undefined && (!target || !local.has(target))
      ? await RemoteRecall.connect(relay, identity, signal) : undefined;
    let rings = new Map<string, Keyring>();
    try {
      if (remote) rings = await remote.grants(target);
      const ids = [...new Set([...local, ...rings.keys()])].sort(order);
      const items: object[] = [];
      let bytes = 0;
      const query = request.tool === "bosun_search" ? request.query.toLowerCase() : undefined;
      let scanned = 0;
      let accessible = false;

      for (const thread of ids) {
        signal.throwIfAborted();
        if (after && order(thread, after.thread) < 0) continue;
        let history: History | undefined;
        if (local.has(thread)) {
          history = this.local(thread);
        } else if (remote) {
          const keyring = rings.get(thread)!;
          let header: RecordBody | undefined;
          let secret = false;
          const binds = new Set<string>();
          const messages = new Map<string, Message>();
          const found = await remote.history(keyring, (body, offset) => {
            if (!recalledKinds.has(body.kind)) return;
            if (offset === 1 && body.kind === "thread" && body.data.machine === keyring.writer) header = body;
            if (body.kind === "secret_request") {
              secret = true;
              messages.clear();
            }
            rememberBind(body, binds);
            if (secret || request.tool === "bosun_thread_list") return;
            const message = messageOf(body);
            messages.delete(body.item);
            if (message) messages.set(body.item, message);
          });
          if (found && header && keyring.writer) {
            heads.set(thread, { head: found, writer: keyring.writer });
            history = { thread, header, secret, binds, messages: () => messages.values() };
          }
        }
        if (!history || !this.visible(caller, history, request.scope)) continue;
        accessible = true;

        if (request.tool === "bosun_thread_list") {
          if (items.length === request.limit) return await visiblePage({ items, next: { thread, offset: 0 } });
          const { data } = history.header;
          items.push({
            thread, machine: data.machine, imported: Object.hasOwn(data, "importedFrom"),
            ...(!history.secret && typeof data.title === "string" && { title: cutUtf8(screen(data.title, history.binds), 256) }),
          });
          continue;
        }
        // Once the runtime has handled a secret, its messages may quote it without a recognizable marker.
        // Keep the entire transcript out of recall when a secret card exists.
        if (history.secret) continue;
        let offset = 0;
        const start = request.tool === "bosun_thread_read" ? request.start : (after?.thread === thread ? after?.offset ?? 0 : 0);
        for (const message of history.messages()) {
          if (++scanned % 128 === 0) {
            await Bun.sleep(0);
            signal.throwIfAborted();
          }
          const position = offset++;
          if (position < start) continue;
          const text = screen(message.text, history.binds);
          const match = query === undefined ? 0 : text.toLowerCase().indexOf(query);
          if (match < 0) continue;
          const excerpt = query === undefined ? text : text.slice(Math.max(0, match - 128));
          const item = { thread, ...message, text: cutUtf8(excerpt, TEXT_BYTES) };
          // The MCP content block encodes each JSON item inside another JSON string.
          bytes += Buffer.byteLength(JSON.stringify(JSON.stringify(item))) + 1;
          if (items.length === request.limit || bytes > MAX_ENVELOPE_BYTES - 512) {
            return await visiblePage({ items, next: { thread, offset: position } });
          }
          items.push(item);
        }
      }
      return target && !accessible ? null : await visiblePage({ items });
    } finally {
      clearRecallKeys(rings);
      remote?.close();
    }
  }
}
