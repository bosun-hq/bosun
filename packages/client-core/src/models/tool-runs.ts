import type { RecordBody } from "@bosun/protocol";

import type { ToolCallKind, ToolRunItem, ToolStep, ToolStepKind } from "../types.ts";
import { formatCommandValue } from "./diff-parser.ts";
import { clipText, plainValue } from "./plain-text.ts";
import { messageAttachments } from "./thread-messages.ts";
import { BUILTIN_SERVER, builtinTool, handsImageOn, innerTool, isImageGeneration, toolLabel } from "./tool-labels.ts";
import { mcpText, redact, stepApp, stepAppOf, stepArgs, stepFailure, stepResult, stepTitle } from "./tool-steps.ts";

function stepStatus(status: unknown): ToolStep["status"] {
  if (status === "completed") return "ok";
  if (status === "running" || status === "pending" || status === "waiting") return "running";
  if (status === "declined") return "declined";
  return status === "interrupted" || status === "cancelled" ? "interrupted" : "failed";
}

/** "40ms", "0.4s", "12s", "2m 3s"; empty when the machine did not say. */
export function formatDuration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 100) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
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

const text = (value: unknown) => (typeof value === "string" ? value : "");
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const scalar = (value: unknown) =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "";

const builtinKinds: Record<string, ToolCallKind> = {
  Read: "read",
  Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit",
  Bash: "shell",
  Grep: "search", Glob: "search",
  LS: "list",
  WebFetch: "web", WebSearch: "web",
  Task: "agent", Agent: "agent",
  TodoWrite: "todo",
};

function toolKind(server: string, name: string): ToolCallKind {
  if (server === BUILTIN_SERVER) return Object.hasOwn(builtinKinds, name) ? builtinKinds[name]! : "other";
  if (stepApp(server, name)) return "step";
  return server ? "mcp" : "other";
}

const stepKinds: Partial<Record<ToolCallKind, ToolStepKind>> = {
  read: "read", edit: "edit", shell: "shell", search: "search", web: "web", mcp: "mcp", step: "mcp",
};

const LINE = 120;

/** What the runtime itself says a command does: Claude's `description`, or what Codex parsed the command to. */
function commandDescription(data: Record<string, unknown>): string | undefined {
  const given = text(data.description).trim();
  if (given) return clipText(plainValue(given), LINE) || undefined;
  const actions = Array.isArray(data.commandActions) ? data.commandActions : [];
  if (actions.length !== 1) return undefined;
  const only = record(actions[0]);
  const base = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
  if (only.type === "read") {
    const name = clipText(plainValue(text(only.name) || base(text(only.path))), 60);
    return name ? `读取 ${name}` : undefined;
  }
  if (only.type === "search") return text(only.query) ? `搜索「${clipText(plainValue(text(only.query)), 60)}」` : "搜索";
  if (only.type === "listFiles") return `列出 ${clipText(plainValue(base(text(only.path)) || "当前目录"), 60)}`;
  return undefined;
}

/** One ripgrep that exits with 1 found nothing. In a pipeline the 1 can mean anything. */
function foundNothing(data: Record<string, unknown>): boolean {
  const actions = Array.isArray(data.commandActions) ? data.commandActions : [];
  const only = record(actions.length === 1 ? actions[0] : null);
  const search = text(only.command);
  return data.exitCode === 1 && only.type === "search" && /^(?:[\w./-]+\/)?rg\s/.test(search) &&
    !/[|;&`$<>\r\n]/.test(search.replace(/'[^']*'/g, "")) &&
    data.outputBytes === 0 && !data.output && !data.outputTruncated;
}

/** The text of a tool's result: what an MCP tool wrote, or the whole value. */
const resultText = (value: unknown): string =>
  typeof value === "string" ? value : value == null ? "" : mcpText(value) ?? JSON.stringify(value, null, 2);

const TASK_KEYS = ["subagentId", "agentId", "taskId", "conversationId"];

/** The subtask that a call of Antigravity names: what it wrote to, or what its result says it started. */
function agentTaskOf(server: string, name: string, input: Record<string, unknown>, output: unknown): string | undefined {
  if (server !== "agy") return undefined;
  if (name === "send_message") return text(input.Recipient) || undefined;
  let result = output;
  if (typeof output === "string" && output.trimStart().startsWith("{")) {
    try { result = JSON.parse(output); } catch { /* Only text. */ }
  }
  const said = Object.entries(record(result)).find(([key, value]) =>
    typeof value === "string" && value && TASK_KEYS.some(known => known.toLowerCase() === key.replace(/_/g, "").toLowerCase()));
  return said && text(said[1]);
}

/** The record that a step of `toolRunOf` comes from. Its files are kept under that name. */
export const itemOfStep = (step: string): string => step.replace(/:0$/, "");

/** What an agent ran: a command, or a tool of an MCP server. */
export function toolRunOf(body: Pick<RecordBody, "kind" | "item" | "status" | "data">, ts: number): ToolRunItem | null {
  const data = (body.data ?? {}) as Record<string, unknown>;
  // A subagent has a card of its own.
  if (typeof data.subagent === "string") return null;
  const status = stepStatus(body.status);
  const step = { id: `${body.item}:0`, status, duration: formatDuration(data.durationMs) };
  const cut = data.outputTruncated ? { outputTruncated: true } : {};
  if (body.kind === "command") {
    const command = formatCommandValue(data.command);
    if (!command) return null;
    const code = withoutShell(command);
    const title = code.split("\n", 1)[0]!;
    const exitCode = typeof data.exitCode === "number" ? data.exitCode : undefined;
    const noMatches = foundNothing(data);
    const description = commandDescription(data);
    return {
      kind: "tool_run",
      id: body.item,
      summary: title,
      quiet: true,
      steps: [{
        ...step,
        // An agent can end a command well that failed.
        status: noMatches ? "ok" : status === "ok" && exitCode ? "failed" : status,
        kind: "shell",
        title,
        code,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...messageAttachments(data.attachments),
        ...(noMatches ? { output: "未找到匹配项 · 退出码 1" } : text(data.output) ? { output: text(data.output), ...cut } : {}),
        call: {
          kind: "shell",
          summary: "",
          ...(description ? { description } : {}),
          ...(noMatches ? { noMatches } : {}),
        },
      }],
      ts,
    };
  }
  const server = text(data.server);
  const name = text(data.name);
  // What Bosun's own tools do has cards of its own, such as a subtask or an artifact.
  if (!name || server === "bosun") return null;
  const input = record(data.input);
  const inner = innerTool(server, name, data.input);
  const kind = inner?.kind ?? toolKind(server, name);
  const app = stepApp(server, name);
  const built = builtinTool(server, name, data.input);
  const path = built ? text(input.file_path) || text(input.path) || text(input.notebook_path) : "";
  const summary = (app && stepTitle(server, name, data.input)) || toolLabel(server, name, data.input);
  const progress = status === "running" ? clipText(plainValue(text(data.progress)), LINE) : "";
  const after = [
    ...(built || app || inner
      ? []
      : Object.entries(input).flatMap(([key, value]) => {
          const shown = scalar(value).replace(/\s+/g, " ").trim();
          return shown ? [redact(`${key}: ${clipText(shown, 32)}`, 80)] : [];
        }).slice(0, 2)),
    ...(progress && !app ? [progress] : []),
  ].join("，");
  const args = app ? stepArgs(data.input) : [];
  const output = app
    ? status === "failed" || status === "declined" ? stepFailure(data.error ?? data.output) : stepResult(name, data.output) ?? ""
    : inner
      // Why it failed can help. What it returned is for the agent.
      ? status === "failed" ? redact(resultText(data.error ?? data.output), 300) : ""
      : resultText(data.error ?? data.output);
  const handedOn = handsImageOn(server, name, data.input);
  const generated = handedOn || isImageGeneration(server, name);
  // What Antigravity writes to its subagent is an instruction of its own, not what the person asked for.
  const prompt = generated && !handedOn ? clipText(plainValue(text(input.prompt) || text(input.Prompt)), 2_000) : "";
  const agentTask = agentTaskOf(server, name, input, data.output);
  // The line shows a built-in tool's own argument, and a step hides what was typed.
  const code = built?.target || app || inner || data.input == null ? "" : JSON.stringify(data.input);
  return {
    kind: "tool_run",
    id: body.item,
    summary,
    quiet: true,
    steps: [{
      ...step,
      kind: stepKinds[kind] ?? "other",
      title: summary,
      ...(code ? { code } : {}),
      ...(output ? { output, ...cut } : {}),
      ...messageAttachments(data.attachments),
      ...(generated ? { generatedImage: { ...(prompt && { prompt }), ...(handedOn && { handedOn }) } } : {}),
      ...(agentTask ? { agentTask } : {}),
      call: {
        kind,
        summary,
        ...(app ? { app: stepAppOf(data.output) ?? app } : {}),
        ...(built?.target ? { verb: built.verb, target: built.target } : {}),
        ...(progress && app ? { description: progress } : {}),
        ...(after ? { after: ` · ${after}` } : {}),
        ...(args.length ? { args } : {}),
        ...(path ? { path } : {}),
      },
    }],
    ts,
  };
}
