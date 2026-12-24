export type TriggerKind = "file" | "command";

export interface ComposerTrigger {
  kind: TriggerKind;
  start: number;
  end: number;
  query: string;
}

export type LocalCommandId = "model" | "mode" | "new" | "stop" | "terminal";

export interface LocalCommand {
  id: LocalCommandId;
  name: string;
  command: string;
  description: string;
  disabled?: boolean;
}

export interface LocalCommandCapabilities {
  canModel: boolean;
  canMode: boolean;
  canNew: boolean;
  stopState: "running" | "idle" | "omit";
  canTerminal: boolean;
}

export interface MatchRange {
  start: number;
  end: number;
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export interface FilteredCommand {
  command: LocalCommand;
  score: number;
  ranges: MatchRange[];
}

export interface FileMenuEntry {
  path: string;
  name: string;
  score: number;
  ranges: MatchRange[];
}

export interface MentionToken {
  path: string;
  start: number;
  end: number;
}

export function buildLocalCommands(caps: LocalCommandCapabilities): LocalCommand[] {
  const list: LocalCommand[] = [];
  if (caps.canModel) {
    list.push({ id: "model", name: "model", command: "/model", description: "切换模型或推理强度" });
  }
  if (caps.canMode) {
    list.push({ id: "mode", name: "mode", command: "/mode", description: "切换权限模式" });
  }
  if (caps.canNew) {
    list.push({ id: "new", name: "new", command: "/new", description: "新建线程" });
  }
  if (caps.stopState === "running") {
    list.push({ id: "stop", name: "stop", command: "/stop", description: "中断当前正在生成的回复" });
  } else if (caps.stopState === "idle") {
    list.push({
      id: "stop",
      name: "stop",
      command: "/stop",
      description: "当前没有正在运行的任务",
      disabled: true,
    });
  }
  if (caps.canTerminal) {
    list.push({ id: "terminal", name: "terminal", command: "/terminal", description: "打开或关闭底部终端" });
  }
  return list;
}

export function isInsideCodeContext(text: string, cursor: number): boolean {
  const end = Math.max(0, Math.min(cursor, text.length));
  let i = 0;
  let fence = false;
  let inline = false;
  while (i < end) {
    if (text.startsWith("```", i) && (i === 0 || text[i - 1] === "\n")) {
      fence = !fence;
      const nl = text.indexOf("\n", i + 3);
      i = nl === -1 ? end : Math.min(nl + 1, end);
      continue;
    }
    if (!fence && text[i] === "`") {
      inline = !inline;
    }
    i++;
  }
  return fence || inline;
}

export function detectComposerTrigger(
  text: string,
  cursor: number,
  options?: { allowFiles?: boolean; allowCommands?: boolean; mentions?: readonly MentionToken[] },
): ComposerTrigger | null {
  const allowFiles = options?.allowFiles !== false;
  const allowCommands = options?.allowCommands !== false;
  const end = Math.max(0, Math.min(cursor, text.length));
  if (end === 0 || isInsideCodeContext(text, end)) return null;

  const before = text.slice(0, end);
  let afterEnd = end;
  while (afterEnd < text.length && !/\s/.test(text[afterEnd]!)) afterEnd++;
  const afterToken = text.slice(end, afterEnd);

  if (allowCommands) {
    const slash = /^([ \t]*)\/([^\s]*)$/.exec(before);
    if (slash) {
      const query = slash[2]!;
      if (!query.includes("/") && afterToken.length === 0) {
        return { kind: "command", start: slash[1]!.length, end, query };
      }
      return null;
    }
  }

  if (allowFiles) {
    if (options?.mentions?.some(t => end > t.start && end <= t.end)) return null;
    if (afterToken.includes("@")) return null;
    let tokenStart = end;
    while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1]!)) tokenStart--;
    const token = before.slice(tokenStart, end);
    if (token.startsWith("@")) {
      const query = token.slice(1);
      if (!query.includes("@") && !isInsideCodeContext(text, tokenStart)) {
        return { kind: "file", start: tokenStart, end, query };
      }
    }
  }

  return null;
}

export function fuzzyMatchSimple(query: string, target: string): { score: number; ranges: MatchRange[] } | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, ranges: [] };
  const lower = target.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx >= 0) {
    return {
      score: (idx === 0 ? 500 : 300) + q.length * 10 - target.length * 0.25,
      ranges: [{ start: idx, end: idx + q.length }],
    };
  }
  const ranges: MatchRange[] = [];
  let pos = 0;
  for (let i = 0; i < q.length; i++) {
    const found = lower.indexOf(q[i]!, pos);
    if (found < 0) return null;
    const prev = ranges[ranges.length - 1];
    if (prev && prev.end === found) prev.end = found + 1;
    else ranges.push({ start: found, end: found + 1 });
    pos = found + 1;
  }
  return { score: 80 + q.length * 5 - target.length * 0.5, ranges };
}

export function splitHighlightSegments(text: string, ranges: readonly MatchRange[]): HighlightSegment[] {
  if (!text) return [];
  if (!ranges.length) return [{ text, match: false }];
  const out: HighlightSegment[] = [];
  let cursor = 0;
  for (const r of ranges) {
    const start = Math.max(cursor, Math.min(r.start, text.length));
    const end = Math.max(start, Math.min(r.end, text.length));
    if (start > cursor) out.push({ text: text.slice(cursor, start), match: false });
    if (end > start) out.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), match: false });
  return out;
}

export function filterLocalCommands(commands: readonly LocalCommand[], query: string): FilteredCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return commands.map((command, idx) => ({ command, score: 100 - idx, ranges: [] }));
  }
  const out: (FilteredCommand & { order: number })[] = [];
  for (let i = 0; i < commands.length; i++) {
    const command = commands[i]!;
    const m = fuzzyMatchSimple(q, command.name);
    if (m) {
      out.push({
        command,
        score: m.score + (command.disabled ? -200 : 100),
        ranges: m.ranges.map(r => ({ start: r.start + 1, end: r.end + 1 })),
        order: i,
      });
    } else if (command.description.toLowerCase().includes(q)) {
      out.push({ command, score: command.disabled ? -200 : 10, ranges: [], order: i });
    }
  }
  out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.map(({ order: _order, ...entry }) => entry);
}

export function filterFileMenuEntries(paths: readonly string[], query: string, maxResults = 30): FileMenuEntry[] {
  const unique = [...new Set(paths.filter(p => p && !p.startsWith("/") && !p.includes("..")))];
  const scored: FileMenuEntry[] = [];
  for (const path of unique) {
    const m = fuzzyMatchSimple(query, path);
    if (!m) continue;
    const name = path.split("/").pop() ?? path;
    scored.push({ path, name, score: m.score, ranges: m.ranges });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, maxResults);
}

export function insertFileMention(
  text: string,
  trigger: Pick<ComposerTrigger, "start" | "end">,
  relPath: string,
  prevTokens: readonly MentionToken[],
): { text: string; cursor: number; tokens: MentionToken[] } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const mention = `@${relPath}`;
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = needsSpace ? `${mention} ` : mention;
  const nextText = `${before}${inserted}${after}`;
  const delta = inserted.length - (trigger.end - trigger.start);
  const retained = prevTokens
    .filter(t => t.end <= trigger.start || t.start >= trigger.end)
    .map(t => (t.start >= trigger.end ? { ...t, start: t.start + delta, end: t.end + delta } : t));
  const created: MentionToken = {
    path: relPath,
    start: trigger.start,
    end: trigger.start + mention.length,
  };
  return {
    text: nextText,
    cursor: trigger.start + inserted.length,
    tokens: [...retained, created].sort((a, b) => a.start - b.start),
  };
}

export function clearCommandTrigger(
  text: string,
  trigger: Pick<ComposerTrigger, "start" | "end">,
): { text: string; cursor: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end).replace(/^[ \t]+/, "");
  return { text: `${before}${after}`, cursor: before.length };
}
