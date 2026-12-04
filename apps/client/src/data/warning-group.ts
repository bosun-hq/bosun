// Runtime-origin warning noise (`notice` records with `level: warning` and one of the runtime's own codes, docs/protocol.md §3.3)
// never competes with the conversation: consecutive ones are ONE quiet, collapsed row ("2 条配置警告") whose lines are the
// warnings' own text. A text that repeats (a runtime can report the same configuration warning at startup and again per
// thread) is one line with a count. Errors (`level: error`, the `error` record) and every other warning keep their own card:
// a warning the writer raises for something the person may need to act on (plan_changed, native_secret_unsupported, ...)
// is not noise. Only consecutive rows fold; a later change could also hide a group whose texts already showed earlier.
import type { NoticeItem, TimelineItem, WarningGroupItem } from "./types";

/** The codes a runtime's own warning carries (the Codex adapter names a notice after the app-server method). Only these fold. */
const RUNTIME_CODES = new Set(["configWarning", "deprecationNotice", "warning", "guardianWarning"]);

/** A warning that can be folded: a runtime's own warning line, with no button of its own. Any other warning keeps its card. */
export const isWarning = (item: TimelineItem): item is NoticeItem & { subagent?: string } =>
  item.kind === "notice" && item.tone === "warning" && !item.action && !!item.code && RUNTIME_CODES.has(item.code);

/** The text of a warning line: its title, and the notice's own text when the title came from the code. */
const lineText = (item: NoticeItem) => [item.title, item.body].filter(part => part.trim()).join(" · ");

/** The group's row text: "2 条配置警告" / "3 条警告"; the one line itself when there is only one. */
export function warningSummary(group: Pick<WarningGroupItem, "lines" | "config">): string {
  const [only] = group.lines;
  if (group.lines.length === 1 && only) return only.text;
  return `${group.lines.length} 条${group.config ? "配置" : ""}警告`;
}

/**
 * Folds runs of consecutive warnings into one `warning_group` at the first warning's place (a lone warning too: it is the
 * same quiet row). A group is reused while its lines are the same, so its row does not redraw.
 */
export function warningGrouper() {
  const cache = new Map<string, WarningGroupItem>();
  return (items: readonly TimelineItem[]): TimelineItem[] => {
    const out: TimelineItem[] = [];
    const seen = new Set<string>();
    for (let at = 0; at < items.length;) {
      const first = items[at]!;
      if (!isWarning(first)) {
        out.push(first);
        at++;
        continue;
      }
      const run: NoticeItem[] = [];
      for (; at < items.length; at++) {
        const next = items[at]!;
        if (!isWarning(next)) break;
        run.push(next);
      }
      const lines: WarningGroupItem["lines"] = [];
      for (const warning of run) {
        const text = lineText(warning);
        const line = lines.find(l => l.text === text);
        if (line) line.count++;
        else lines.push({ id: warning.id, text, count: 1 });
      }
      const id = `warnings:${first.id}`;
      const members = run.map(w => w.id);
      const config = run.every(w => w.code === "configWarning");
      const same = (a: WarningGroupItem) => a.config === config && a.members.length === members.length &&
        a.members.every((m, i) => m === members[i]) && a.lines.length === lines.length &&
        a.lines.every((l, i) => l.text === lines[i]!.text && l.count === lines[i]!.count && l.id === lines[i]!.id);
      const held = cache.get(id);
      const group = held && same(held) ? held : { kind: "warning_group" as const, id, members, lines, config };
      cache.set(id, group);
      seen.add(id);
      out.push(group);
    }
    for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
    return out;
  };
}
