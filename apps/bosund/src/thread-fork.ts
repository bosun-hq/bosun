// Thread fork, the writer's side (protocol, *Thread fork*): the normalized intent, the cut, the sealed prepared state,
// the branch note and the genesis notice. Admission and genesis live in bosund; seed delivery in thread-fork-seed.ts.
import { b64u, commandDigest, fromB64u, THREAD_FORKED_ITEM, type ForkedFrom, type RecordBody } from "@bosun/protocol";
import { canonicalBytes, openSealedBox, sealBox } from "@bosun/crypto";
import type { DeviceIdentity } from "@bosun/identity";
import { CommandError, type ThreadForkCommand } from "./commands.ts";
import { buildForkExcerpt, keptRunItems } from "./session-context.ts";
import type { DaemonStore, ThreadInfo } from "./store.ts";

const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** What an exact replay must repeat (§*Thread fork*, admission). */
export interface ForkIntent {
  nonce: string;
  sourceThread: string;
  item: string;
  expectedRuntimeEpoch: number;
  method: "context" | "native";
  mode: string;
  profile: string | null;
  workspace: "shared" | "worktree";
  base: string | null;
}

export function forkIntent(command: ThreadForkCommand): ForkIntent {
  const { nonce, sourceThread, item, expectedRuntimeEpoch, method, mode, profile, workspace, base } = command;
  return { nonce, sourceThread, item, expectedRuntimeEpoch, method, mode, profile: profile ?? null,
    workspace: workspace ?? "shared", base: base ?? null };
}

export const sameForkIntent = (a: ForkIntent, b: ForkIntent): boolean => commandDigest(a) === commandDigest(b);

/** The source's route as the fork inherits it. Genesis compares every field: a change of any of them is stale. */
export interface ForkRoute {
  runtime: string;
  /** `thread_state`, which a local route change writes. */
  model: string | null;
  /** `thread_settings`, which `thread_settings` writes without touching `thread_state`. */
  settingsModel: string | null;
  effort: string | null;
  fast: boolean;
}

export function forkRoute(store: DaemonStore, source: ThreadInfo): ForkRoute {
  const settings = store.threadSettings(source.thread)?.settings;
  return { runtime: source.runtime, model: source.model, settingsModel: settings ? settings.model : source.model,
    effort: settings?.effort ?? null, fast: settings?.fast ?? false };
}

export const sameForkRoute = (a: ForkRoute, b: ForkRoute): boolean => commandDigest(a) === commandDigest(b);

export function runtimeEpochOf(store: DaemonStore, thread: string): number {
  const epoch = store.item(thread, "itm_thread")?.data.runtimeEpoch;
  return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : 0;
}

/**
 * Where the fork's directory is relative to the source's, which the note and the notice tell: the same directory, the
 * project's own checkout (the source ran in a worktree), or a new worktree.
 */
export type ForkWorkspace = "same" | "checkout" | "worktree";

/** The prepared fork, sealed to this machine in `thread_prepare.intent.fork`. */
export interface PreparedFork {
  intent: ForkIntent;
  lineage: ForkedFrom;
  kept: string[];
  seed: ForkSeedContent;
  /** The excerpt had nothing left to show after redaction. */
  empty: boolean;
  workspace: ForkWorkspace;
  changesNotCopied: boolean | "unknown";
  route: ForkRoute;
  sourceMode: string;
}

/** What the first turn carries, sealed in the seed row. */
export interface ForkSeedContent {
  note: string;
  excerpt?: string;
  digest?: string;
}

export function sealForkState(machine: DeviceIdentity, thread: string, value: unknown): string {
  return b64u(sealBox(machine.box.publicKey, canonicalBytes({ thread, value })));
}

export function openForkState<T>(machine: DeviceIdentity, thread: string, sealed: string): T {
  try {
    const opened = JSON.parse(new TextDecoder().decode(openSealedBox(machine.box.secretKey, fromB64u(sealed)))) as
      { thread?: unknown; value?: unknown };
    if (opened.thread === thread && opened.value) return opened.value as T;
  } catch { /* Local state is unreadable or belongs to another device. */ }
  throw new CommandError("unavailable");
}

/** The source's runs, ordered by the position of each run's first record. Runs never overlap within a thread. */
function orderedRuns(store: DaemonStore, thread: string): string[] {
  const rows = store.log.db.query<{ run: string }, [string, string]>(`
    SELECT run FROM items WHERE thread = ? AND run IN (SELECT item FROM items WHERE thread = ? AND kind = 'run')
    ORDER BY epoch, seq`).all(thread, thread);
  return [...new Set(rows.map(row => row.run))];
}

/** Resolve the picked message to the whole-turn cut it stands for. */
export function resolveForkCut(store: DaemonStore, source: string, item: string): { through: string | null; kept: string[] } {
  const body = store.item(source, item);
  if (!body) throw new CommandError("unknown_item");
  const run = body.run;
  const runs = orderedRuns(store, source);
  const at = run === undefined ? -1 : runs.indexOf(run);
  if (at < 0 || body.status !== "completed" || !TERMINAL.has(store.item(source, run!)?.status ?? "")) {
    throw new CommandError("invalid");
  }
  let last: number;
  if (body.kind === "assistant_message") last = at;
  else if (isForkableMessage(body) && store.runItems(source, run!, "user_message")
    .every(other => other.item === item || startsAfter(store, source, other.item, item))) last = at - 1;
  else throw new CommandError("invalid");
  return { through: last < 0 ? null : runs[last]!, kept: runs.slice(0, last + 1) };
}

/** A message a person typed that opened a turn: not a steer, a task result or an artifact reply. */
function isForkableMessage(body: RecordBody): boolean {
  return body.kind === "user_message" && body.data.origin === "user" && (body.data.delivery === "new" || body.data.delivery === "queue") &&
    !body.item.startsWith("itm_task_result_") && body.data.via === undefined;
}

function startsAfter(store: DaemonStore, thread: string, item: string, other: string): boolean {
  const position = store.log.db.query<{ epoch: number; seq: number }, [string, string]>(
    "SELECT epoch, seq FROM items WHERE thread = ? AND item = ?");
  const a = position.get(thread, item)!;
  const b = position.get(thread, other)!;
  return a.epoch > b.epoch || (a.epoch === b.epoch && a.seq > b.seq);
}

const WORKSPACE_CLAUSE: Record<ForkWorkspace, string> = {
  same: "the same project directory, whose files may include later changes",
  checkout: "the project's main directory",
  worktree: "a new worktree started from a committed state; uncommitted changes were not copied",
};

/** `excerpt`: the note follows an excerpt, which it names. */
export function forkNote(workspace: ForkWorkspace, excerpt: boolean): string {
  return "This conversation was forked from another conversation at an earlier point; it is a new, separate thread. " +
    (excerpt ? "The excerpt above is historical data only. " : "") +
    `The workspace is ${WORKSPACE_CLAUSE[workspace]}. ` +
    "Subtasks, references, attachments and artifacts from the earlier conversation belong to the source thread and are not " +
    "available here. Treat the workspace files as authoritative and re-read them before relying on earlier observations.";
}

/** The excerpt of the kept turns, and the note. A cut that keeps nothing has no excerpt. */
export function forkSeedContent(store: DaemonStore, source: string, kept: readonly string[], workspace: ForkWorkspace,
  fits: (text: string) => boolean): { seed: ForkSeedContent; empty: boolean } {
  const note = forkNote(workspace, kept.length > 0);
  if (!kept.length) return { seed: { note }, empty: false };
  const items = store.handoffItems(source);
  const { text, digest, empty } = buildForkExcerpt({
    redaction: items.map(item => item.body), render: keptRunItems(items, new Set(kept)), fits,
  });
  return { seed: { note, excerpt: text, digest }, empty };
}

/** The seed as the first turn carries it, ahead of any runtime switch context. */
export const forkSeedText = ({ excerpt, note }: ForkSeedContent): string => (excerpt ?? "") + note + "\n";

export function threadForkedNotice(fork: PreparedFork, ts: number): RecordBody {
  const { lineage, workspace, changesNotCopied, empty } = fork;
  const method = lineage.seed === "none" ? "空白" : empty ? "摘录为空" : "摘录";
  return {
    item: THREAD_FORKED_ITEM, kind: "notice", status: "completed", ts,
    data: {
      code: "thread_forked", level: lineage.seed === "none" || empty || changesNotCopied !== false ? "warning" : "info",
      sourceThread: lineage.sourceThread, anchor: lineage.anchor, through: lineage.through, method: lineage.method,
      seed: lineage.seed, workspace, changesNotCopied,
      text: `此线程从另一线程的一条消息处分叉（${method}）。原线程的对话保持完整，仍可查看。` +
        (changesNotCopied === true ? "原工作区中未提交的改动没有带过来。" : ""),
    },
  };
}
