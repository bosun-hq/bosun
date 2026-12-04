import type { DataSource } from "../data/source";
import { nestedPendingByRoot } from "../data/pending-approvals";
import { threadDisplayTitle } from "../data/threadTitle";
import type { ClientIdentity } from "../identity";
import { formatLink, parseLink, threadLink } from "./deeplink";
import type { ActivityCounts } from "./live-activity";

export const ANDROID_ACTIVITY_CHANNEL = "bosun.android.activity";
const MAX_AGE = 5 * 60_000;
const REFRESH = 60_000;
const SCHEDULE = 150;
const MAX_ROWS = 8;
const encoder = new TextEncoder();

export type AndroidProgressState = "approval" | "waiting" | "running";
export type AndroidActivityRow = { state: AndroidProgressState; link: string; title?: string };
export type AndroidActivitySnapshot = ActivityCounts & {
  expiresAt: number;
  partial: boolean;
  rows: AndroidActivityRow[];
};
export type AndroidActivityPreferences = { enabled: boolean; showContent: boolean; requestPromotion?: boolean };
type AndroidActivityCommand =
  | { command: "start"; account: string; preferences: AndroidActivityPreferences }
  | { command: "clear" | "disconnect"; session: number }
  | { command: "preferences"; session: number; preferences: AndroidActivityPreferences }
  | { command: "publish"; session: number; snapshot: AndroidActivitySnapshot };

const priority = { approval: 0, waiting: 1, running: 2 } satisfies Record<AndroidProgressState, number>;

function displayTitle(value: string): string {
  let title = "";
  let bytes = 0;
  for (const character of value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim()) {
    bytes += encoder.encode(character).byteLength;
    if (bytes > 80) break;
    title += character;
  }
  return title;
}

/** Only the signed session's verified projections enter the Android system surfaces. */
export async function readAndroidActivity(
  source: Pick<DataSource, "threads" | "thread">, expiresAt: number,
): Promise<AndroidActivitySnapshot> {
  const rows: (AndroidActivityRow & { updatedAt: number })[] = [];
  let running = 0;
  let waiting = 0;
  let approvals = 0;
  const seen = new Set<string>();
  const index = await source.threads();
  for (const entry of index) {
    if (seen.has(entry.id) || entry.parentThreadId || entry.archived || entry.writerRevoked || entry.historyUnavailable ||
        (entry.badge !== "running" && entry.badge !== "waiting_approval")) continue;
    seen.add(entry.id);
    const { summary, progress, run } = await source.thread(entry.id);
    if (summary.id !== entry.id || summary.parentThreadId || summary.archived || summary.writerRevoked ||
        summary.historyUnavailable || !progress?.runId || run !== progress.runId || progress.endedAt !== undefined ||
        !Number.isSafeInteger(progress.startedAt) || progress.startedAt <= 0) continue;
    let state: AndroidProgressState;
    if (progress.status === "running") {
      running++;
      state = "running";
    } else if (progress.status === "waiting" && progress.waitingFor) {
      waiting++;
      state = progress.waitingFor === "approval" ? "approval" : "waiting";
      if (state === "approval") approvals++;
    } else continue;
    const link = formatLink(threadLink(summary.id));
    if (!parseLink(link)) continue;
    const title = displayTitle(threadDisplayTitle({ title: summary.promptTitled ? undefined : summary.title, id: summary.id }));
    rows.push({ state, link, updatedAt: summary.updatedAt, ...(title && { title }) });
  }
  // An approval below a thread (a subtask's, or its child's own) waits for the person while the root's run may still run: each
  // counts once, under the root thread whose link opens it.
  for (const { root, entries } of nestedPendingByRoot(index)) {
    const link = formatLink(threadLink(root.id));
    if (!parseLink(link)) continue;
    waiting += entries.length;
    approvals += entries.length;
    const existing = rows.find(row => row.link === link);
    if (existing) {
      existing.state = "approval";
      continue;
    }
    const title = displayTitle(threadDisplayTitle({ title: root.promptTitled ? undefined : root.title, id: root.id }));
    rows.push({ state: "approval", link, updatedAt: root.updatedAt, ...(title && { title }) });
  }
  rows.sort((a, b) => priority[a.state] - priority[b.state] || b.updatedAt - a.updatedAt || a.link.localeCompare(b.link));
  return { running, waiting, approvals, expiresAt, partial: running + waiting > Math.min(rows.length, MAX_ROWS),
    rows: rows.slice(0, MAX_ROWS).map(({ state, link, title }) => ({ state, link, ...(title && { title }) })) };
}

let preferences: AndroidActivityPreferences = { enabled: false, showContent: false };
const preferenceListeners = new Set<() => void>();

export function setAndroidActivityPreferences(value: AndroidActivityPreferences): void {
  // The channel is silent. Promotion is opt-in and the OS may deny it independently.
  preferences = { enabled: value.enabled, showContent: value.showContent,
    requestPromotion: value.requestPromotion ?? false };
  for (const listener of preferenceListeners) listener();
}

export function bindAndroidActivity(
  source: Pick<DataSource, "connection" | "subscribe" | "threads" | "thread">,
  identity: Pick<ClientIdentity, "account" | "status" | "activityWriters" | "onChange">,
  call: (command: AndroidActivityCommand) => Promise<unknown>,
) {
  let closed = false;
  let version = 0;
  let dirty = false;
  let session: number | undefined;
  let roster: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = 0;
  let busy: Promise<void> | undefined;

  async function reset(): Promise<void> {
    if (session === undefined) return;
    const previous = session;
    session = undefined;
    roster = undefined;
    await call({ command: "clear", session: previous });
  }

  async function refresh(): Promise<void> {
    const currentVersion = version;
    if (identity.status === "fork" || source.connection() === "needs_recovery") {
      await reset();
      return;
    }
    let writers: string;
    try { writers = JSON.stringify(identity.activityWriters()); }
    catch { await reset(); return; }
    if (roster !== writers) await reset();
    if (closed || version !== currentVersion) return;
    if (session === undefined) {
      if (identity.status !== "ready") return;
      const started = await call({ command: "start", account: identity.account, preferences });
      if (typeof started !== "number" || !Number.isSafeInteger(started)) return;
      session = started;
      roster = writers;
    } else await call({ command: "preferences", session, preferences });
    if (closed || version !== currentVersion) return;
    if (!preferences.enabled) return;
    if (identity.status !== "ready" || source.connection() !== "connected") {
      await call({ command: "disconnect", session });
      return;
    }
    const snapshot = await readAndroidActivity(source, Date.now() + MAX_AGE);
    if (closed || version !== currentVersion || identity.status !== "ready" || source.connection() !== "connected") return;
    await call({ command: "publish", session, snapshot });
  }

  function schedule(delay = SCHEDULE): void {
    const at = Date.now() + delay;
    if (closed || busy || (timer && scheduledAt <= at)) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      dirty = false;
      busy = refresh().catch(() => {}).finally(() => {
        busy = undefined;
        schedule(dirty ? SCHEDULE : REFRESH);
      });
    }, delay);
  }

  function invalidate(): void {
    version++;
    reschedule();
  }

  function reschedule(): void {
    dirty = true;
    schedule();
  }

  const unsubscribe = source.subscribe(event => {
    if (event.type === "connection") invalidate();
    else if (event.type === "thread" || event.type === "thread-meta" || event.type === "progress" || event.type === "turn") reschedule();
  });
  const unobserve = identity.onChange(invalidate);
  preferenceListeners.add(invalidate);
  schedule();
  return async () => {
    closed = true;
    clearTimeout(timer);
    unsubscribe();
    unobserve();
    preferenceListeners.delete(invalidate);
    await busy;
    await reset().catch(() => {});
  };
}
