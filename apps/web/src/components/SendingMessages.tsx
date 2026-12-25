import { useEffect, useRef, useState } from "react";
import type { PendingAttachment, ThreadId, ThreadSnapshot } from "@bosun/client-core";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { StatusDot } from "./Primitives.tsx";

/** How long a delivered message may take to come back from its machine before it is no longer shown as sending. */
const ECHO_MS = 10_000;
/** A machine that has the message and still says nothing after this time is not called busy with it. */
const PREPARING_MS = 30_000;

interface SendingMessage {
  id: number;
  text: string;
  files: number;
  /** What the thread held when the message was sent. */
  before: ReadonlySet<string>;
  delivered: boolean;
  /** The message of the thread that this one became. */
  shownAs?: string;
}

/** The IDs of the messages that people sent to the thread, with the text of each. */
function messagesOf(snapshot: ThreadSnapshot): Map<string, string> {
  return new Map([
    ...snapshot.items.flatMap(item => (item.kind === "user" ? [[item.id, item.md] as const] : [])),
    ...snapshot.queued.map(message => [message.id, message.text] as const),
  ]);
}

/** First messages of threads that were just created. The thread opens before it has them. */
const firstMessages = new Map<ThreadId, { text: string; files: number }>();
export function keepFirstMessage(threadId: ThreadId, text: string, files: number): void {
  firstMessages.set(threadId, { text, files });
  setTimeout(() => firstMessages.delete(threadId), ECHO_MS);
}

/** Keeps what the person sent on the screen until the thread itself has it. */
export function useSendingMessages(threadId: ThreadId, snapshot: ThreadSnapshot | undefined) {
  const [messages, setMessages] = useState<readonly SendingMessage[]>(() => {
    const first = firstMessages.get(threadId);
    return first ? [{ id: 0, ...first, before: new Set(), delivered: true }] : [];
  });
  const next = useRef(1);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const drop = (id: number) => setMessages(list => list.filter(message => message.id !== id));
  const dropLater = (id: number) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      drop(id);
    }, ECHO_MS);
    timers.current.add(timer);
  };
  useEffect(() => {
    dropLater(0);
    return () => timers.current.forEach(clearTimeout);
  }, []);

  const there = snapshot ? messagesOf(snapshot) : new Map<string, string>();
  const shown = new Map(messages.flatMap(({ id, shownAs }) => (shownAs ? [[shownAs, id] as const] : [])));
  const waiting = () => messages.filter(message => !message.shownAs && ![...shown.values()].includes(message.id));
  const claim = (message: SendingMessage, matches: (text: string) => boolean) => {
    const found = [...there].find(([id, text]) => !message.before.has(id) && !shown.has(id) && matches(text));
    if (found) shown.set(found[0], message.id);
  };
  for (const message of waiting()) claim(message, text => text.trim() === message.text.trim());
  // The machine may have changed the text of one that it took.
  for (const message of waiting()) if (message.delivered) claim(message, () => true);
  const sending = waiting();
  // A queued message can go away again, and must not come back as one that is being sent.
  const found = messages.filter(message => !message.shownAs).length - sending.length;
  useEffect(() => {
    if (found === 0) return;
    const became = new Map([...shown].map(([shownAs, id]) => [id, shownAs]));
    setMessages(list => list.map(message => {
      const shownAs = became.get(message.id);
      return shownAs ? { ...message, shownAs } : message;
    }));
  }, [found]);

  const track = async (text: string, files: readonly PendingAttachment[], send: () => Promise<void>): Promise<void> => {
    const id = next.current++;
    setMessages(list => [...list, { id, text, files: files.length, before: new Set(there.keys()), delivered: false }]);
    try {
      await send();
    } catch (err) {
      drop(id);
      throw err;
    }
    setMessages(list => list.map(message => (message.id === id ? { ...message, delivered: true } : message)));
    dropLater(id);
  };
  return { sending, track };
}

/** Whether the machine has the newest message and has not started on it yet. */
export function usePreparing(snapshot: ThreadSnapshot | undefined): boolean {
  const last = snapshot?.items.at(-1);
  const message = last?.kind === "user" ? last : undefined;
  const running = Boolean(snapshot?.summary.running);
  // After a reply that was stopped at once, the message is still the last item.
  const started = useRef<string | undefined>(undefined);
  if (running && message) started.current = message.id;
  const left = message ? message.ts + PREPARING_MS - Date.now() : 0;
  const waits = Boolean(message) && !running && started.current !== message?.id && left > 0;
  const [, expire] = useState(0);
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => expire(n => n + 1), Math.min(left, PREPARING_MS));
    return () => clearTimeout(timer);
  }, [waits, message?.id]);
  return waits;
}

export function SendingBubble({ text, files, state = "正在发送…" }: { text: string; files: number; state?: string }) {
  return (
    <div data-testid="sending-message" style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
      <div className="user-bubble">
        <div style={{ fontSize: 14 }}>
          <MarkdownBody markdown={text} />
        </div>
        {files > 0 && <div className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>{files} 个附件</div>}
      </div>
      <span role="status" style={{ fontSize: 11, color: "var(--helper)" }}>{state}</span>
    </div>
  );
}

export function RunStageLine({ text }: { text: string }) {
  return (
    <div
      data-testid="thread-running-indicator"
      role="status"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        fontSize: 12,
        color: "var(--description)",
        padding: "4px 2px",
      }}
    >
      <StatusDot tone="info" pulse />
      <span>{text}</span>
    </div>
  );
}
