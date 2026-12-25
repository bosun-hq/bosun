import type { RecordBody } from "@bosun/protocol";

import type { TimelineItem, ToolRunItem, ToolStep } from "../types.ts";
import { formatCommandValue } from "./diff-parser.ts";

function stepStatus(status: unknown): ToolStep["status"] {
  if (status === "completed") return "ok";
  if (status === "running" || status === "pending" || status === "waiting") return "running";
  return status === "interrupted" || status === "cancelled" ? "interrupted" : "failed";
}

function stepDuration(ms: unknown): string {
  return typeof ms !== "number" || ms <= 0 ? "" : ms < 100 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Codex reports a command inside the shell that runs it. The person wants to see the command. */
function withoutShell(command: string): string {
  const script = /^(?:\/\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]+)$/.exec(command)?.[1]?.trim();
  if (!script) return command;
  const quote = script[0];
  if (quote !== "'" && quote !== '"') return /\s/.test(script) ? command : script;
  const inner = script.slice(1, -1);
  // With quotes inside, taking off the outer ones could show another command.
  return script.length > 1 && script.endsWith(quote) && !inner.includes(quote) && !inner.includes("\\") ? inner : command;
}

/** What an agent ran: a command, or a tool of an MCP server. */
export function toolRunOf(body: RecordBody, ts: number): ToolRunItem | null {
  const data = (body.data ?? {}) as Record<string, unknown>;
  // A subagent has a card of its own.
  if (typeof data.subagent === "string") return null;
  const step = { id: `${body.item}:0`, status: stepStatus(body.status), duration: stepDuration(data.durationMs) };
  if (body.kind === "command") {
    const command = formatCommandValue(data.command);
    if (!command) return null;
    const code = withoutShell(command);
    const title = code.split("\n", 1)[0]!;
    return {
      kind: "tool_run",
      id: body.item,
      summary: title,
      quiet: true,
      steps: [{
        ...step,
        kind: "shell",
        title,
        code,
        ...(typeof data.exitCode === "number" ? { exitCode: data.exitCode } : {}),
        ...(typeof data.output === "string" && data.output ? { output: data.output } : {}),
      }],
      ts,
    };
  }
  const { server, name } = data;
  // What Bosun's own tools do has cards of its own, such as a subtask or an artifact.
  if (typeof name !== "string" || !name || server === "bosun") return null;
  const result = data.error ?? data.output;
  const output = typeof result === "string" ? result : result == null ? "" : JSON.stringify(result, null, 2);
  const title = typeof server === "string" && server ? `${server} · ${name}` : name;
  return {
    kind: "tool_run",
    id: body.item,
    summary: title,
    quiet: true,
    steps: [{
      ...step,
      kind: "mcp",
      title,
      ...(data.input == null ? {} : { code: JSON.stringify(data.input) }),
      ...(output ? { output } : {}),
    }],
    ts,
  };
}

/**
 * Puts the commands and tools that ran one after another into one card, and leaves out thinking without a text.
 * In a thread at rest nothing still runs, also when the machine stopped before it could say so.
 */
export function groupToolRuns(items: readonly TimelineItem[], running: boolean): TimelineItem[] {
  const out: TimelineItem[] = [];
  // The card that still grows. Its steps are its own array, so adding to it does not touch `items`.
  let group: ToolRunItem | null = null;
  for (const item of items) {
    if (item.kind === "reasoning" && !item.text.trim()) continue;
    if (item.kind !== "tool_run" || !item.quiet) {
      out.push(item);
      group = null;
      continue;
    }
    const steps = running ? item.steps : item.steps.map(s => (s.status === "running" ? { ...s, status: "interrupted" as const } : s));
    if (group) {
      group.steps.push(...steps);
      group.summary = `执行了 ${group.steps.length} 步`;
    } else {
      group = { ...item, steps: [...steps] };
      out.push(group);
    }
  }
  return out;
}
