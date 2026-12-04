// Hybrid logical clock and last-writer-wins merge for multi-writer meta (§6).
import { canonicalize } from "@bosun/crypto";
import type { MetaUpdate, ReadPosition } from "./meta.ts";

export interface Hlc { wall: number; n: number; dev: string }

export function compareHlc(a: Hlc, b: Hlc): number {
  if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
  if (a.n !== b.n) return a.n < b.n ? -1 : 1;
  return a.dev < b.dev ? -1 : a.dev > b.dev ? 1 : 0;
}

export class HlcClock {
  private last: Hlc;
  constructor(readonly dev: string, private now: () => number = Date.now) { this.last = { wall: 0, n: 0, dev }; }

  /** A new local timestamp, strictly greater than anything seen. */
  tick(): Hlc {
    const wall = Math.max(this.now(), this.last.wall);
    this.last = { wall, n: wall === this.last.wall ? this.last.n + 1 : 0, dev: this.dev };
    return this.last;
  }

  /** Observe a remote timestamp so later ticks sort after it. */
  observe(remote: Hlc): void {
    const wall = Math.max(this.now(), this.last.wall, remote.wall);
    const n = wall === this.last.wall && wall === remote.wall ? Math.max(this.last.n, remote.n) + 1
      : wall === this.last.wall ? this.last.n + 1 : wall === remote.wall ? remote.n + 1 : 0;
    this.last = { wall, n, dev: this.dev };
  }
}

export type MetaState = Partial<Record<MetaUpdate["field"], { value: MetaUpdate["value"]; hlc: Hlc }>>;

export function compareReadPosition(a: ReadPosition, b: ReadPosition): number {
  return a.epoch - b.epoch || a.seq - b.seq;
}

/** Merge validated updates only. Canonical value order resolves a reused HLC from the same author. */
export function mergeMeta(state: MetaState, update: MetaUpdate): MetaState {
  const cur = state[update.field];
  if (cur) {
    const order = (update.field === "readUpTo" ? compareReadPosition(update.value, cur.value as ReadPosition) : 0)
      || compareHlc(update.hlc, cur.hlc);
    if (order < 0 || (order === 0 && canonicalize(update.value) <= canonicalize(cur.value))) return state;
  }
  return { ...state, [update.field]: { value: update.value, hlc: update.hlc } };
}
