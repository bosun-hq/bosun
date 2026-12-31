import { useEffect, useRef, useState } from "react";
import type { PendingAttachment, ThreadId, ThreadSnapshot } from "@bosun/client-core";
import { keepSentPictures } from "../state/pictures.ts";
import { FileCard } from "./FileCard.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { ThinkingLine } from "./ToolCalls.tsx";

/** How long a delivered message may take to come back from its machine before it is no longer shown as sending. */
const ECHO_MS = 10_000;
/** A machine that has the message and still says nothing after this time is not called busy with it. */
const PREPARING_MS = 30_000;
/** A message that leaves faster than this never says that it is being sent. */
const SLOW_MS = 1000;
/** A start that is over sooner is not told step by step. */
const LONG_START_MS = 3000;

interface SendingMessage {
  id: number;
  text: string;
  files: readonly PendingAttachment[];
  /** What the thread held when the message was sent. */
  before: ReadonlySet<string>;
  /** The service keeps it, so it is sent, whatever the machine does. */
  stored?: boolean;
  /** The machine has it. */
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
const firstMessages = new Map<ThreadId, { text: string; files: readonly PendingAttachment[] }>();
export function keepFirstMessage(threadId: ThreadId, text: string, files: readonly PendingAttachment[]): void {
  keepSentPictures(files);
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

  const track = async (text: string, files: readonly PendingAttachment[], send: (onStored: () => void) => Promise<void>): Promise<void> => {
    const id = next.current++;
    keepSentPictures(files);
    setMessages(list => [...list, { id, text, files, before: new Set(there.keys()), delivered: false }]);
    try {
      await send(() => setMessages(list => list.map(message => (message.id === id ? { ...message, stored: true } : message))));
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

/** What to say about a message that the thread does not have yet. Undefined while it is on its way. */
export const sendingState = ({ stored, delivered }: Pick<SendingMessage, "stored" | "delivered">): string | undefined =>
  stored ? "已发送" : delivered ? "已送达" : undefined;

/** What stands under a message from the moment it is sent until the agent shows something. `step` is what it waits for, if the agent does not think yet. */
export function StartingLine({ step, words }: { step?: string | undefined; words: string }) {
  const [long, setLong] = useState(false);
  const waits = step !== undefined;
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setLong(true), LONG_START_MS);
    return () => clearTimeout(timer);
  }, [waits]);
  return <ThinkingLine label={long && step ? step : words} />;
}

export function SendingBubble({ text, files, state }: { text: string; files: readonly PendingAttachment[]; state?: string | undefined }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  const pictures = files.filter(file => file.kind === "image" && file.previewUrl);
  const others = files.filter(file => !pictures.includes(file));
  return (
    <div className="msg--user" data-testid="sending-message" style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
      {text && (
        <div className="user-bubble" style={{ fontSize: 14 }}>
          <MarkdownBody markdown={text} typed />
        </div>
      )}
      {pictures.length > 0 && (
        <div className="pics" data-several={pictures.length > 1 || undefined}>{pictures.map(file => <span key={file.id} className="pic pic--sending"><img src={file.previewUrl} alt={file.name} /></span>)}</div>
      )}
      {others.length > 0 && <div className="msg-chips">{others.map(file => <FileCard key={file.id} name={file.name} bytes={file.bytes} />)}</div>}
      <span role="status" style={{ fontSize: 11, minHeight: "1.5em", color: "var(--helper)" }}>{state ?? (slow && "正在发送…")}</span>
    </div>
  );
}
