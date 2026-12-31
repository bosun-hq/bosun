import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { canRetryRead, validateRasterBytes, type BosunDataSource, type PendingAttachment, type ThreadId } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";

/** Reads the pictures of a thread, and what its messages say about where they are. */
export interface PictureSource {
  source: BosunDataSource;
  threadId: ThreadId;
  projectRoot: string;
  /** The folder in the project that relative addresses start from. */
  folder?: string;
  /** The thread has no project folder. */
  scratch: boolean;
  machine: string;
  /** What is in reach now. Whatever could not be read is tried again when this changes. */
  reach?: string;
}

/** Content that was read and checked. Nothing else is ever drawn. */
export interface Picture { url: string; blob: Blob; width: number; height: number }

export type PictureState =
  | { phase: "loading" }
  | { phase: "ready"; picture: Picture }
  | { phase: "error"; message: string; retry: boolean; /** It is tried again without a press. */ waits: boolean };

type Entry = { picture: Picture; users: number };

const KEEP_BYTES = 128 * 1024 * 1024;
const AT_ONCE = 3;

let kept = new Map<string, Entry>();
let reading = new Map<string, Promise<Entry>>();
let running = 0;
const queue: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>(go => queue.push(go));
  else running++;
  try {
    return await work();
  } finally {
    const next = queue.shift();
    // The place goes to the next one.
    if (next) next();
    else running--;
  }
}

/** How much memory the pictures take, with and without those that something draws. */
export function pictureBytes(): { all: number; unused: number } {
  let all = 0, unused = 0;
  for (const { picture, users } of kept.values()) {
    all += picture.blob.size;
    if (!users) unused += picture.blob.size;
  }
  return { all, unused };
}

/** Lets go of the pictures that nothing draws, the ones that were read first before the others. */
export function trimPictures(keep = KEEP_BYTES): void {
  let bytes = pictureBytes().all;
  for (const [key, entry] of kept) {
    if (bytes <= keep) return;
    if (entry.users) continue;
    kept.delete(key);
    URL.revokeObjectURL(entry.picture.url);
    bytes -= entry.picture.blob.size;
  }
}

function read(key: string, name: string, load: () => Promise<Uint8Array>): Promise<Entry> {
  const known = reading.get(key);
  if (known) return known;
  const mine = reading;
  const started = inTurn(async () => {
    const bytes = await load();
    const checked = validateRasterBytes(bytes, name);
    if (!checked.ok) throw new ProtocolError("unsupported_picture", checked.message);
    // The account signed out in the meantime.
    if (mine !== reading) throw new ProtocolError("cancelled", "已取消读取");
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: checked.mime });
    const entry = { picture: { url: URL.createObjectURL(blob), blob, width: checked.width, height: checked.height }, users: 0 };
    kept.set(key, entry);
    return entry;
  }).finally(() => mine.delete(key));
  mine.set(key, started);
  return started;
}

/** The picture that is kept under `key`, if it is still kept. */
export function keptPicture(key: string): Picture | undefined {
  return kept.get(key)?.picture;
}

/**
 * Lets go of one picture that nothing draws, for content that has a newer read.
 * A read that is still going is let go when it is over, so a late answer does not stay behind.
 */
export function forgetPicture(key: string): void {
  const pending = reading.get(key);
  if (pending) {
    void pending.then(() => forgetPicture(key), () => {});
    return;
  }
  const entry = kept.get(key);
  if (!entry || entry.users) return;
  kept.delete(key);
  URL.revokeObjectURL(entry.picture.url);
}

/** The sizes of pictures that the message box showed, so that their places in the thread have them from the start. */
const sizes = new Map<string, { width: number; height: number }>();
export function noteSize(id: string, width: number, height: number): void {
  if (width > 0 && height > 0) sizes.set(id, { width, height });
}

interface SentPicture { blob: Blob; url: string; size?: { width: number; height: number } }

/** Pictures that were just sent from here. The thread shows them at once instead of reading them back. */
const sentFromHere = new Map<string, SentPicture>();
const SENT_KEPT = 24;

function forgetSent(id: string): void {
  const sent = sentFromHere.get(id);
  if (!sent) return;
  sentFromHere.delete(id);
  sizes.delete(id);
  URL.revokeObjectURL(sent.url);
}

export function keepSentPictures(files: readonly PendingAttachment[]): void {
  for (const { id, kind, blob } of files) {
    if (kind !== "image" || !blob || sentFromHere.has(id)) continue;
    const size = sizes.get(id);
    sentFromHere.set(id, { blob, url: URL.createObjectURL(blob), ...(size ? { size } : {}) });
  }
  for (const id of sentFromHere.keys()) {
    if (sentFromHere.size <= SENT_KEPT) break;
    forgetSent(id);
  }
}

export function sentPicture(id: string): Pick<SentPicture, "url" | "size"> | undefined {
  return sentFromHere.get(id);
}

export function localPicture(id: string): Promise<Uint8Array> | undefined {
  return sentFromHere.get(id)?.blob.arrayBuffer().then(bytes => new Uint8Array(bytes));
}

/** Pictures belong to the account's threads, so they go when it signs out. */
export function clearPictures(): void {
  for (const { picture } of kept.values()) URL.revokeObjectURL(picture.url);
  kept = new Map();
  reading = new Map();
  for (const id of [...sentFromHere.keys()]) forgetSent(id);
  sizes.clear();
}

/** Without another reason to try, a failed read is repeated after these times, and then no more. */
const TRY_AGAIN = [5_000, 15_000, 45_000, 120_000, 300_000, 600_000];

const FINAL = new Set(["unsupported_picture", "too_large", "not_found", "forbidden", "not_allowed"]);

function failure(error: unknown): PictureState {
  const message = error instanceof ProtocolError && error.message ? error.message : "暂时读不到，请重试";
  return { phase: "error", message, retry: canRetryRead(error) && !(error instanceof ProtocolError && FINAL.has(error.code)), waits: false };
}

/** Reads a picture when `place` comes near the visible part of the page. */
export function usePicture(place: RefObject<HTMLElement | null>, key: string, name: string, load: () => Promise<Uint8Array>, reach = ""): PictureState & { again: () => void } {
  const [state, setState] = useState<PictureState & { key: string }>(() => {
    const known = kept.get(key);
    return { key, ...(known ? { phase: "ready", picture: known.picture } : { phase: "loading" }) };
  });
  const [near, setNear] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  /** The reads that failed since the person asked, or since something came into reach. */
  const failed = useRef({ reach, key, times: 0 });
  /** The next read replaces a message, not a picture, so the message stays until it is over. */
  const quiet = useRef(false);

  useEffect(() => {
    if (near || !place.current) return;
    if (typeof IntersectionObserver === "undefined") return setNear(true);
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setNear(true); }, {
      // The margin counts only for the box that scrolls.
      root: place.current.closest(".scroll-body"), rootMargin: "400px",
    });
    observer.observe(place.current);
    return () => observer.disconnect();
  }, [near, place]);

  useEffect(() => {
    if (!near) return;
    let held: Entry | undefined;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (failed.current.reach !== reach || failed.current.key !== key) failed.current = { reach, key, times: 0 };
    const show = (entry: Entry) => {
      held = entry;
      entry.users++;
      setState({ key, phase: "ready", picture: entry.picture });
      trimPictures();
    };
    const known = kept.get(key);
    if (known) show(known);
    else {
      if (!quiet.current) setState({ key, phase: "loading" });
      quiet.current = false;
      read(key, name, () => latest.current()).then(
        entry => { if (!left) show(entry); },
        (error: unknown) => {
          if (left) return;
          const why = failure(error) as Extract<PictureState, { phase: "error" }>;
          const wait = why.retry ? TRY_AGAIN[failed.current.times++] : undefined;
          if (wait !== undefined) timer = setTimeout(() => { quiet.current = true; setAttempt(n => n + 1); }, wait);
          setState({ key, ...why, waits: wait !== undefined });
        },
      );
    }
    return () => {
      left = true;
      clearTimeout(timer);
      if (held) held.users--;
    };
  }, [near, key, name, attempt, reach]);

  const again = useCallback(() => {
    failed.current.times = 0;
    setAttempt(n => n + 1);
  }, []);
  return { ...(state.key === key ? state : { phase: "loading" as const }), again };
}
