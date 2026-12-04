// Parallel subagents: the siblings of one parent run are one row in the thread (after Orca's roster row,
// in Bosun's words). This is the data of that row and of a card's lines: the fold, the order of the
// children, the headline / verdict / early alert, the clock and the token total, and the facts line.
// Every number is the record's own; what a record does not carry is left out, never filled in.
import type { ApprovalItem, SubagentGroupItem, SubagentItem, SubagentState, TimelineItem } from "./types";

/** What a subagent was doing, for a one-line row: markdown marks and line breaks removed. */
export function activityLine(markdown: string): string {
  return markdown
    .replace(/^\s*```.*$/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, "")
    .replace(/[`*~]|__/g, "")
    .replace(/\s*\n\s*/g, " · ")
    .replace(/\s+/g, " ")
    .trim();
}

/** `general-purpose` reads as `General purpose`; a bare `default` says nothing. */
function roleLabel(role: string | undefined): string {
  const words = role?.replace(/[-_]+/g, " ").trim();
  return words && words !== "default" ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

/** "12k", "1.2M": the scale, not an exact ledger. */
export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens));
  const scaled = tokens < 1_000_000 ? tokens / 1_000 : tokens / 1_000_000;
  return `${scaled.toFixed(1).replace(/\.0$/, "")}${tokens < 1_000_000 ? "k" : "M"}`;
}

/** A result of more than four short lines is clamped to four with 显示更多; a short one is shown whole. */
export function resultNeedsClamp(markdown: string): boolean {
  return markdown.length > 220 || markdown.split("\n").length > 4;
}

/** The facts line under a card: `role · model · tokens`, each only when the record carries it. */
export function subagentFacts(item: SubagentItem): string {
  return [roleLabel(item.role), item.model, item.tokens !== undefined ? `${formatTokens(item.tokens)} tokens` : ""]
    .filter(Boolean).join(" · ");
}

/**
 * Folds consecutive subagent cards of one parent run (two or more) into one group at the first sibling's
 * place. Cards with no run, tagged transcript items and anything between two cards keep the siblings apart,
 * except the decided approval of the call that spawned a sibling (same tool-use id as its card; it belongs to
 * the parent run, so it is a loose row between the cards): it moves into that child's card as its receipt and
 * the group lists it. A pending spawn approval is never moved: it ends the fold, so the request stays a row of
 * its own where it is decided. A group is reused while its members and receipts are the same, so its row does
 * not redraw when a child changes.
 */
export function subagentGrouper() {
  const cache = new Map<string, SubagentGroupItem>();
  return (items: readonly TimelineItem[]): TimelineItem[] => {
    const out: TimelineItem[] = [];
    const seen = new Set<string>();
    for (let at = 0; at < items.length;) {
      const first = items[at]!;
      if (first.kind !== "subagent" || first.subagent || !first.run) {
        out.push(first);
        at++;
        continue;
      }
      const sibling = (item: TimelineItem): item is SubagentItem => item.kind === "subagent" && !item.subagent && item.run === first.run;
      const spawns = new Set(items.flatMap(item => sibling(item) && item.toolUse ? [item.toolUse] : []));
      const cards: SubagentItem[] = [first];
      const between: ApprovalItem[] = [];
      let scan = at + 1;
      while (scan < items.length) {
        const next = items[scan]!;
        if (sibling(next)) cards.push(next);
        else if (next.kind === "approval" && next.state !== "pending" && next.toolUse && spawns.has(next.toolUse)) between.push(next);
        else break;
        scan++;
      }
      if (cards.length < 2) {
        out.push(first);
        at++;
        continue;
      }
      const tools = new Set(cards.flatMap(card => card.toolUse ? [card.toolUse] : []));
      const receipts = between.filter(approval => tools.has(approval.toolUse!)).map(approval => approval.id);
      const members = cards.map(card => card.id);
      const id = `agents:${first.id}`;
      const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
      const held = cache.get(id);
      const group = held && same(held.members, members) && same(held.receipts, receipts)
        ? held : { kind: "subagent_group" as const, id, members, run: first.run, receipts };
      cache.set(id, group);
      seen.add(id);
      out.push(group);
      // A spawn approval of a card outside the group keeps its row, after the group.
      for (const approval of between) if (!receipts.includes(approval.id)) out.push(approval);
      at = scan;
    }
    for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
    return out;
  };
}

/** Children in the order a group lists them: what needs the user, what runs, what failed, what is done. */
export function sortSubagents<T extends { state: SubagentState }>(children: readonly T[], waiting: (child: T) => boolean): T[] {
  const rank = (child: T) => waiting(child) ? 0 : child.state === "running" ? 1 : child.state === "done" ? 3 : 2;
  return children.map((child, index) => ({ child, index, rank: rank(child) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index).map(entry => entry.child);
}

/** The worst settled outcome wins; done shows only when nothing else is left. */
const SETTLED_ORDER = ["failed", "cancelled", "unknown", "done"] as const;
/** What is reported while siblings still run. */
const ADVERSE_ORDER = ["failed", "cancelled", "unknown"] as const;
type Settled = typeof SETTLED_ORDER[number];

const outcome = (state: Settled) => state === "failed" ? "失败" : state === "cancelled" ? "已取消" : state === "unknown" ? "状态未知" : "完成";
const verdictText = (state: Settled, count: number) => state === "done" ? "全部完成" : `${count} 个${outcome(state)}`;

export type SubagentGroupSummary = {
  total: number;
  /** Children still running (including the ones that wait for the user). */
  working: number;
  /** "启动了 3 个子智能体" while any child runs, else "运行了 3 个子智能体". */
  headline: string;
  /** "2 个运行中", or the worst settled outcome: "1 个失败", "全部完成". */
  verdict: string;
  /** An adverse outcome already recorded while siblings run: "+1 个失败". */
  alert: string | null;
  /** The group's outcome: running while any child runs, else the worst settled state. */
  state: SubagentState;
  /** Where the group's clock starts; null when the run length is not really known. */
  clockStartedAt: number | null;
  /** When the last child settled, once none runs. */
  settledAt: number | null;
  /** "12k tokens"; null while any child runs, and unless every child reports its tokens. */
  tokens: string | null;
};

/**
 * The clock needs `startedAt` on every child and `endedAt` on every settled one (a missing one makes the
 * length unknown: never measured to now, never borrowed from a sibling); tokens only once none runs and every
 * child reports them. The clock is one span over the runs: overlaps count once and idle gaps between runs do not.
 */
export function summarizeSubagents(children: readonly SubagentItem[]): SubagentGroupSummary {
  const counts = new Map<SubagentState, number>();
  for (const child of children) counts.set(child.state, (counts.get(child.state) ?? 0) + 1);
  const working = counts.get("running") ?? 0;
  const total = children.length;
  const worst = SETTLED_ORDER.find(state => counts.has(state));
  const adverse = ADVERSE_ORDER.find(state => counts.has(state));

  const known = total > 0 && children.every(child => child.startedAt !== undefined &&
    (child.state === "running" || child.endedAt !== undefined));
  let clockStartedAt: number | null = null;
  let settledAt: number | null = null;
  if (known) {
    const ends = children.flatMap(child => child.state !== "running" ? [child.endedAt!] : []);
    settledAt = working === 0 && ends.length ? Math.max(...ends) : null;
    if (working > 0 || settledAt !== null) {
      const runs: [number, number][] = [];
      let liveFrom: number | null = null;
      for (const child of children) {
        const start = child.startedAt!;
        if (child.state === "running") liveFrom = liveFrom === null ? start : Math.min(liveFrom, start);
        else runs.push([start, Math.max(start, child.endedAt!)]);
      }
      // Every running child ends at now, so together they cover one span from the earliest of them; only
      // settled time before that span adds to it.
      const cutoff = liveFrom ?? Infinity;
      let covered = 0;
      let reach = -Infinity;
      for (const [start, end] of runs.sort((a, b) => a[0] - b[0])) {
        covered += Math.max(0, Math.min(end, cutoff) - Math.max(start, reach));
        reach = Math.max(reach, end);
      }
      clockStartedAt = liveFrom !== null ? liveFrom - covered : settledAt! - covered;
    }
  }
  // A running child's count is still growing: a total is shown once none is, and only if every child reports it.
  const tokens = total > 0 && working === 0 && children.every(child => child.tokens !== undefined)
    ? `${formatTokens(children.reduce((sum, child) => sum + child.tokens!, 0))} tokens` : null;
  return {
    total, working,
    headline: `${working > 0 ? "启动了" : "运行了"} ${total} 个子智能体`,
    verdict: working > 0 ? `${working} 个运行中` : worst ? verdictText(worst, counts.get(worst) ?? 0) : "",
    alert: working > 0 && adverse ? `+${counts.get(adverse)} 个${outcome(adverse)}` : null,
    state: working > 0 ? "running" : worst ?? "unknown",
    clockStartedAt, settledAt, tokens,
  };
}
