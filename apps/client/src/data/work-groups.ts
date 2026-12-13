// Consecutive commands, tool calls and reasoning of a run are one collapsed line in the thread,
// "工作记录 · 3 步（读取日志、grep、创建子任务）" (Desktop-Thread). The line takes the id of the first
// record it holds, so its row stays put as the run adds steps; opened, it lists the steps as the
// tool-call rows of Desktop-Interactions.
import type { ApprovalItem, TimelineItem, ToolCall, TurnRollup, WorkLogItem } from "./types";

const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Keep the signed decision inside its call's disclosure. Missing, ambiguous,
 * actionable and directly navigated receipts retain their own timeline row. */
export function executionReceipts() {
  const cache = new WeakMap<WorkLogItem, WorkLogItem>();
  return (items: TimelineItem[], reveal?: string | null): TimelineItem[] => {
    const operations = new Map<string, WorkLogItem | null>();
    const receipts = new Map<string, ApprovalItem | null>();
    for (const item of items) {
      if (item.kind === "worklog" && item.executionKey && item.call && !item.call.generatedImage) {
        operations.set(item.executionKey, operations.has(item.executionKey) ? null : item);
      } else if (item.kind === "approval" && item.executionKey) {
        const fold = item.state === "approved" && item.decision?.decision === "approve_once" &&
          !item.rule && !item.feedback && !item.profile && !item.networkHost &&
          !item.decision.remembered && item.id !== reveal && !receipts.has(item.executionKey);
        receipts.set(item.executionKey, fold ? item : null);
      }
    }
    if (!receipts.size) return items;
    const out: TimelineItem[] = [];
    for (const item of items) {
      if (item.kind === "approval" && item.executionKey && receipts.get(item.executionKey) === item &&
          operations.get(item.executionKey)) continue;
      if (item.kind === "worklog" && item.executionKey && item.call && operations.get(item.executionKey) === item) {
        const receipt = receipts.get(item.executionKey);
        if (receipt) {
          let linked = cache.get(item);
          if (linked?.call?.receipt !== receipt) {
            const call = { ...item.call, receipt };
            if (item.executionPreview?.code && item.executionPreview.digest === receipt.executionDigest) {
              call.kind = "shell";
              call.summary = "运行 ";
              call.code = item.executionPreview.code;
              delete call.after;
            }
            linked = { ...item, members: [item.id, receipt.id], call };
            cache.set(item, linked);
          }
          out.push(linked);
          continue;
        }
      }
      out.push(item);
    }
    return out;
  };
}

/** A reasoning row the runtime is still streaming has no record yet; the store knows it by id. */
type IsThought = (item: WorkLogItem) => boolean;

/** A row that carries nothing of its own: the 思考 placeholder of a frame that has no record yet. */
const placeholder = (item: TimelineItem) =>
  item.kind === "worklog" && !item.call && item.reasoning === undefined && !item.steps.length && !item.diffs && !item.files;

/** The window a thread's items come from, for the end-of-turn rollup: not while the turn is still going, and partial where
 * the turn reaches outside the loaded window. Omitted, no rollup is made (a subagent's transcript has none). */
export type RollupContext = { working: boolean; older: boolean; newer: boolean };

/** What the turn changed, by path: only changes that completed count, a repeated path is one entry with its edits in order. */
function rollupOf(parts: readonly WorkLogItem[], partial: boolean): TurnRollup | undefined {
  const byPath = new Map<string, TurnRollup["files"][number]>();
  for (const part of parts) {
    for (const row of part.files ?? []) {
      if (!row.path || row.status !== "ok") continue;
      const file = byPath.get(row.path) ?? { path: row.path, added: 0, removed: 0, partial: false, rows: [] };
      byPath.set(row.path, file);
      file.rows.push(row);
      if (row.added === undefined || row.removed === undefined || row.truncated) file.partial = true;
      else {
        file.added += row.added;
        file.removed += row.removed;
      }
    }
  }
  const files = [...byPath.values()];
  // One file is already its own card in the thread; the rollup is for a turn that touched several.
  if (files.length < 2) return;
  return {
    files, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0),
    partial: partial || files.some(file => file.partial),
  };
}

/**
 * A folded line (and a rollup) takes the id of the first record it holds, so its row and its open state stay put as the run
 * grows at the end; paging an older window in that extends a run at the front gives it a new id, which closes it again.
 * Returns a function that folds runs of calls and thoughts into one line each. Runs without a
 * command or tool call stay as they are (a lone 思考 row). A folded line is reused while its
 * records are the same objects, so a streaming frame does not make every row draw again.
 */
export function workGrouper() {
  const cache = new Map<string, { parts: TimelineItem[]; item: WorkLogItem }>();
  const fileCache = new Map<string, { parts: TimelineItem[]; item: WorkLogItem }>();
  const rollupCache = new Map<string, { parts: TimelineItem[]; partial: boolean; item: WorkLogItem | undefined }>();
  const same = (a: TimelineItem[], b: TimelineItem[]) =>
    a.length === b.length && a.every((part, i) => part.id === b[i]!.id && (part === b[i] || placeholder(part) && placeholder(b[i]!)));

  // Consecutive thoughts with nothing visible between them are one row at the first one's place. A thought the thread does
  // not draw is invisible: it does not keep two thoughts apart, but it has no duration to trust, so the row it joins shows
  // none. A run whose row would be nothing at all (`hidden`) is no row. The merged row is reused while its parts are the same.
  const thoughtCache = new Map<string, { parts: TimelineItem[]; item: WorkLogItem }>();
  const mergeThoughts = (items: readonly TimelineItem[], isThought: IsThought, hidden: ((parts: WorkLogItem[]) => boolean) | undefined): TimelineItem[] => {
    const out: TimelineItem[] = [];
    const seen = new Set<string>();
    let run: WorkLogItem[] = [];
    const flush = () => {
      if (!run.length) return;
      const parts = run;
      run = [];
      if (hidden?.(parts)) return;
      if (parts.length === 1) {
        out.push(parts[0]!);
        return;
      }
      const id = parts[0]!.id;
      seen.add(id);
      const cached = thoughtCache.get(id);
      if (cached && same(cached.parts, parts)) {
        out.push(cached.item);
        return;
      }
      const item: WorkLogItem = {
        kind: "worklog", id, summary: "思考过程", steps: [], members: parts.map(part => part.id),
        // Recorded text only; a live frame is read by part id where the row is drawn, so a streamed chunk does not rebuild it.
        reasoning: parts.map(part => part.reasoning?.trim() ?? "").filter(Boolean).join("\n\n"),
        thoughtParts: parts.map(part => ({
          id: part.id, ...(part.reasoning !== undefined && { text: part.reasoning }), ...(part.reasoningMs !== undefined && { ms: part.reasoningMs }),
        })),
      };
      thoughtCache.set(id, { parts, item });
      out.push(item);
    };
    for (const item of items) {
      const alone = item.kind === "worklog" && !item.call && !item.calls && !item.toolCall && !item.files && !item.diffs && !item.steps.length && isThought(item);
      if (alone) run.push(item as WorkLogItem);
      else {
        flush();
        out.push(item);
      }
    }
    flush();
    for (const id of thoughtCache.keys()) if (!seen.has(id)) thoughtCache.delete(id);
    return out;
  };

  return (source: readonly TimelineItem[], isThought: IsThought, rollup?: RollupContext, hidden?: (parts: WorkLogItem[]) => boolean): TimelineItem[] => {
    const items = mergeThoughts(source, isThought, hidden);
    const out: TimelineItem[] = [];
    const seen = new Set<string>();
    const seenFiles = new Set<string>();
    // Consecutive file changes are one "修改了 N 个文件" line; a lone record keeps its own rows.
    const foldFiles = (records: WorkLogItem[]) => {
      if (records.length === 1) {
        out.push(records[0]!);
        return;
      }
      const id = records[0]!.id;
      seenFiles.add(id);
      const cached = fileCache.get(id);
      if (cached && same(cached.parts, records)) {
        out.push(cached.item);
        return;
      }
      const files = records.flatMap(record => record.files ?? []);
      const item: WorkLogItem = {
        kind: "worklog", id, steps: [], files, members: records.map(record => record.id),
        summary: `修改了 ${files.length} 个文件`,
      };
      fileCache.set(id, { parts: records, item });
      out.push(item);
    };
    const fold = (run: WorkLogItem[]) => {
      if (!run.some(part => part.call)) {
        out.push(...run);
        return;
      }
      const id = run[0]!.id;
      seen.add(id);
      const cached = cache.get(id);
      if (cached && same(cached.parts, run)) {
        out.push(cached.item);
        return;
      }
      const calls: ToolCall[] = run.map(part => part.call ?? {
        id: part.id, status: "ok", summary: "思考过程", duration: "", thought: true,
        ...(part.reasoning && { output: part.reasoning }),
        ...(part.reasoningMs !== undefined && { thoughtMs: part.reasoningMs }),
        ...(part.thoughtParts && { thoughtParts: part.thoughtParts }),
      });
      const names = calls.map(call => call.thought ? "思考" : clip((call.description ?? call.code ?? call.summary).trim(), 24));
      const item: WorkLogItem = {
        kind: "worklog", id, toolCall: true, steps: [], calls, members: run.flatMap(part => part.members ?? [part.id]),
        summary: `工作记录 · ${calls.length} 步（${names.slice(0, 3).join("、")}${names.length > 3 ? "…" : ""}）`,
      };
      cache.set(id, { parts: run, item });
      out.push(item);
    };

    let run: WorkLogItem[] = [];
    let changes: WorkLogItem[] = [];
    for (const item of items) {
      const change = item.kind === "worklog" && !!item.files;
      // A generated image is a block of its own, never folded into a run of tool rows.
      const call = item.kind === "worklog" && !change && ((!!item.call && !item.call.generatedImage) || isThought(item));
      if (!change && changes.length) {
        foldFiles(changes);
        changes = [];
      }
      if (!call && run.length) {
        fold(run);
        run = [];
      }
      if (change) changes.push(item as WorkLogItem);
      else if (call) run.push(item as WorkLogItem);
      else out.push(item);
    }
    if (changes.length) foldFiles(changes);
    if (run.length) fold(run);
    for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
    for (const id of fileCache.keys()) if (!seenFiles.has(id)) fileCache.delete(id);
    return rollup ? withRollups(out, rollup) : out;
  };

  // A turn is what lies between two messages of the user. Its rollup stands just before the next one, or last when the
  // thread is idle; a turn that is still working has none yet.
  function withRollups(rows: TimelineItem[], context: RollupContext): TimelineItem[] {
    const result: TimelineItem[] = [];
    const seenRollups = new Set<string>();
    let parts: WorkLogItem[] = [];
    let first = true;
    const close = (last: boolean) => {
      const file = parts[0];
      if (file && !(last && context.working)) {
        const id = `rollup:${file.id}`;
        const partial = (first && context.older) || (last && context.newer);
        seenRollups.add(id);
        let cached = rollupCache.get(id);
        if (!cached || cached.partial !== partial || !same(cached.parts, parts)) {
          const found = rollupOf(parts, partial);
          cached = { parts, partial, item: found && { kind: "worklog", id, steps: [], summary: `${found.files.length} 个文件已修改`, rollup: found } };
          rollupCache.set(id, cached);
        }
        if (cached.item) result.push(cached.item);
      }
      parts = [];
      first = false;
    };
    for (const item of rows) {
      if (item.kind === "user" || item.kind === "task_result") close(false);
      result.push(item);
      if (item.kind === "worklog" && item.files) parts.push(item);
    }
    close(true);
    for (const id of rollupCache.keys()) if (!seenRollups.has(id)) rollupCache.delete(id);
    return result;
  }
}

/** The same approval request twice (a retry or a re-written item) is one card: the latest record of a request wins. */
export function dedupeApprovals<T extends TimelineItem>(items: readonly T[]): T[] {
  const last = new Map<string, number>();
  items.forEach((item, index) => { if (item.kind === "approval" && item.request) last.set(item.request, index); });
  return last.size ? items.filter((item, index) => item.kind !== "approval" || !item.request || last.get(item.request) === index) : [...items];
}
