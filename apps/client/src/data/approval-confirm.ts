// What the approval card's remembered scopes (the items of its 本会话都允许 dropdown: 本会话, 此项目, 这台机器) remember,
// and the confirmation that guards them. Bosun exact rules remember the bound action. For a native Codex patch session grant, the confirmation names the covered files.
// Each grant is pinned to the current request, its bind and the scopes offered.
// Pure text and checks: the app never logs a command, a path or an argument.
import { SESSION_PATCH_TEXT } from "./runtime-registry";
import { BUILTIN_SERVER } from "./tool-labels";
import type { AllowScope, ApprovalItem } from "./types";

export const STOP_TURN_LABEL = "停止这一轮";

/** What an approval asks to do: its bound action as the signed item states it. */
export type ActionTarget =
  | { kind: "command"; command: string }
  | { kind: "edit"; paths: string[] }
  | { kind: "read"; path: string }
  | { kind: "mcp"; server: string; name: string }
  | { kind: "network"; hosts: string[] };

export type DurableScope = "session" | "project" | "machine" | "server_readonly";

/** "本会话" / "此项目" / "这台机器": where a remembered approval applies, as the card says it. A server's read-only
 * trust is a machine rule. */
export const SCOPE_LABEL: Record<DurableScope, string> = {
  session: "本会话", project: "此项目", machine: "这台机器", server_readonly: "这台机器",
};

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** An argv as one line a person can read back exactly: an argument with a space or a quote is single-quoted. */
export function argvText(argv: readonly string[]): string {
  return argv.map((arg) => arg !== "" && SHELL_SAFE.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`).join(" ");
}

/** A value as compact JSON with its keys sorted: the same input always reads the same, and nothing is cut. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** What the request does: the record's own target, else what the card's fields still say. */
export function actionTarget(item: ApprovalItem): ActionTarget | undefined {
  if (item.target) return item.target;
  if (item.type === "file_change") return item.diff?.file ? { kind: "edit", paths: [item.diff.file] } : undefined;
  if (item.type === "network") return item.hosts?.length ? { kind: "network", hosts: item.hosts } : undefined;
  if (item.type === "tool") return item.tool && item.tool.server !== BUILTIN_SERVER ? { kind: "mcp", server: item.tool.server, name: item.tool.name } : undefined;
  return item.command ? { kind: "command", command: item.command } : undefined;
}

/**
 * The exact bound action, as the grant stores it: the command with its working directory, the files with the
 * change kind, the file read, the MCP tool with its arguments. `undefined` when the card cannot say exactly what
 * it would remember (a network grant is never remembered), so no durable choice is offered.
 */
export function exactAction(item: ApprovalItem): string | undefined {
  const target = actionTarget(item);
  if (!target) return;
  switch (target.kind) {
    case "command": {
      const cwd = item.cwd && item.cwd !== "." ? `（目录：${item.cwd}）` : "";
      return target.command.trim() ? `运行 ${target.command.trim()}${cwd}` : undefined;
    }
    case "edit": {
      if (!target.paths.length) return;
      const verb = item.actionKind === "create" ? "新建" : target.paths.length > 1 ? "修改" : "编辑";
      return `${verb} ${target.paths.join("、")}`;
    }
    case "read": return target.path ? `读取 ${target.path}` : undefined;
    case "mcp": {
      // The complete bound input as canonical JSON; the readable rows are only the fallback of a record without it.
      const input = item.toolInput;
      const args = input !== undefined ? canonicalJson(input) : (item.tool?.args ?? []).map(([key, value]) => `${key}=${value}`).join("，");
      return `调用 ${target.server}.${target.name}${args && args !== "{}" ? ` ${args}` : ""}`;
    }
    case "network": return;
  }
}

/** A read-only child session decides its approvals for this one request only (§5.3: neither remembered scope carries into child
 * threads): whatever the record offers, the card offers `once`. A writer that offers more cannot yield a durable grant there. */
export function onceOnly<T extends ApprovalItem>(item: T): T {
  if (!item.offeredScopes && !item.scopes?.length) return item;
  return { ...item, offeredScopes: item.offeredScopes?.filter((scope) => scope === "once"), scopes: [] };
}

/** The decisions that carry a scope beyond once (`approve_session`, `approve_machine`, `trust_server_readonly`). */
export const durableDecision = (decision: string): boolean =>
  decision === "approve_session" || decision === "approve_machine" || decision === "trust_server_readonly";

/** The scopes the bound request offers, as a stable list. */
export function offeredList(item: ApprovalItem): string[] {
  return [...(item.offeredScopes ?? item.scopes ?? [])].sort();
}

/** Scopes the signed request offers besides once (`offeredScopes`, from the record's `choices` and `scope`; the demo
 * source lists `scopes`), minus "trust the server" for tools that write. */
export function offeredScopes(item: ApprovalItem): AllowScope[] {
  const offered = offeredList(item);
  return (["session", "project", "machine", "server_readonly"] as const)
    .filter((x) => offered.includes(x) && (x !== "server_readonly" || (item.tool && !item.tool.writes)));
}

export type RememberScope = "project" | "machine";

export interface ApprovalChoices {
  /** The session scope: the bound request offers `approve_session` with scope session, and the card can say what it remembers. */
  session: boolean;
  /** The remembered scopes: the project and machine scopes the bound request offers (narrower first). */
  remember: RememberScope[];
  /** A managed read-only MCP tool may be trusted by server. */
  serverReadonly: boolean;
}

/** The durable choices of a card. A grant is exact and pinned: without an exact action to show, or without the request
 * id and bind to pin it to, nothing durable is offered. */
export function durableChoices(item: ApprovalItem): ApprovalChoices {
  const offered = offeredScopes(item);
  const exact = exactAction(item) !== undefined;
  const bound = !!item.request && !!item.approvalBind;
  return {
    session: bound && exact && offered.includes("session"),
    remember: bound && exact ? (["project", "machine"] as const).filter((scope) => offered.includes(scope)) : [],
    serverReadonly: bound && offered.includes("server_readonly"),
  };
}

/** What a confirmation is pinned to: the request, its bind, the scope chosen and the scopes the person saw offered. */
export interface ConfirmPin {
  item: string;
  request: string;
  bind: string;
  scope: DurableScope;
  offered: string[];
}

export const pinOf = (item: ApprovalItem, scope: DurableScope): ConfirmPin => ({
  item: item.id, request: item.request ?? "", bind: item.approvalBind ?? "", scope, offered: offeredList(item),
});

export type PinVerdict = { ok: true } | { ok: false; reason: "gone" | "resolved" | "changed" | "scope" };

/**
 * Whether a pinned confirmation still holds against the CURRENT record: the same pending request with the same bind
 * (the bind covers the action, choices, scope and runtime generation), the same offered scopes, and the confirmed
 * scope still among them. Anything else cancels the confirmation; nothing is sent.
 */
export function checkPin(pin: ConfirmPin, current: ApprovalItem | undefined): PinVerdict {
  if (!current || current.id !== pin.item) return { ok: false, reason: "gone" };
  if (current.state !== "pending") return { ok: false, reason: "resolved" };
  if ((current.request ?? "") !== pin.request || (current.approvalBind ?? "") !== pin.bind) return { ok: false, reason: "changed" };
  const offered = offeredList(current);
  if (!offered.includes(pin.scope)) return { ok: false, reason: "scope" };
  if (offered.length !== pin.offered.length || offered.some((scope, i) => scope !== pin.offered[i])) return { ok: false, reason: "changed" };
  return { ok: true };
}

export const CHANGED_NOTICE = "选项已变化，请重新选择";

/** "将记住这一个精确操作：运行 bun test src/a.test.ts · 范围：此项目" */
export function confirmText(item: ApprovalItem, scope: DurableScope): string | undefined {
  if (scope === "server_readonly") {
    return item.tool ? `将记住：信任 ${item.tool.server} 的所有只读工具 · 范围：${SCOPE_LABEL[scope]}` : undefined;
  }
  if (scope === "session" && item.codexSessionFiles?.length) {
    return SESSION_PATCH_TEXT(item.codexSessionFiles, item.codexSessionRoot);
  }
  const action = exactAction(item);
  return action ? `将记住这一个精确操作：${action} · 范围：${SCOPE_LABEL[scope]}` : undefined;
}
