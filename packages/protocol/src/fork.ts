// Thread fork (protocol, *Thread fork*): the genesis header field, the notice codes and the ids both sides share.

export const FORK_CLIENT_OPS: ReadonlySet<string> = new Set(["thread_fork", "thread_fork_seed_settle"]);

/** One submission of a fork's first-turn excerpt. */
export const FORK_SEED_ATTEMPT = /^fsa_[a-z2-7]{26}$/;
export const FORK_SEED_CHOICES = ["resend", "without"] as const;
export type ForkSeedChoice = typeof FORK_SEED_CHOICES[number];

export const THREAD_FORKED_ITEM = "itm_thread_forked";
export const forkSeedUncertainItem = (attempt: string): string => `itm_fork_seed_u_${attempt}`;
export const forkSeedSettledItem = (attempt: string): string => `itm_fork_seed_s_${attempt}`;

/** The writer's own notices about a fork. Their `text` is what a reader without a structured card shows. */
export const FORK_NOTICE_CODES: ReadonlySet<string> = new Set(["thread_forked", "fork_seed_uncertain", "fork_seed_settled"]);

/** The closed genesis header field `forkedFrom`. `method: "native"` is reserved and never written. */
export interface ForkedFrom {
  sourceThread: string;
  /** The message the fork was made from. */
  anchor: string;
  /** The last kept run, or null when the cut keeps nothing. */
  through: string | null;
  method: "context";
  seed: "excerpt" | "none";
}

const THREAD = /^thr_[a-z2-7]{26}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const FIELDS = ["sourceThread", "anchor", "through", "method", "seed"] as const;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function parseForkedFrom(value: unknown): ForkedFrom | undefined {
  const raw = object(value);
  const { sourceThread, anchor, through, method, seed } = raw;
  if (Object.keys(raw).length !== FIELDS.length || FIELDS.some(field => !Object.hasOwn(raw, field)) ||
      typeof sourceThread !== "string" || !THREAD.test(sourceThread) || typeof anchor !== "string" || !ID.test(anchor) ||
      method !== "context" || !(seed === "excerpt" ? typeof through === "string" && ID.test(through) : seed === "none" && through === null)) return;
  return { sourceThread, anchor, through: through as string | null, method, seed: seed as ForkedFrom["seed"] };
}

/**
 * Read a fork's lineage from its genesis header, accepted only when `writer` authored it for itself. A reader that also
 * holds the source must check that the source has the same writer.
 */
export function readForkedFrom(header: unknown, thread: string, writer: string): ForkedFrom | undefined {
  const body = object(header);
  const data = object(body.data);
  if (body.item !== "itm_thread" || body.kind !== "thread" || body.status !== "completed" || !writer || data.machine !== writer ||
      ["continuedFrom", "importedFrom", "parent"].some(field => Object.hasOwn(data, field))) return;
  const origin = parseForkedFrom(data.forkedFrom);
  return origin && origin.sourceThread !== thread ? origin : undefined;
}

/** Whether a `thread_forked` notice's lineage is the header's. Only then does it get the structured card. */
export function matchesForkNotice(data: unknown, origin: ForkedFrom): boolean {
  const notice = object(data);
  return notice.code === "thread_forked" && FIELDS.every(field => notice[field] === origin[field]);
}
