// Claude Code's network permission as the daemon writes it. Recorded from the pinned SDK (0.3.332): the sandbox's ask is a
// `can_use_tool` request named `SandboxNetworkAccess` whose input is `{ host }` (the auto-mode classifier's own call adds
// `port`), with the description "Allow network connection to <host>?" and a `WebFetch(domain:…)` permission suggestion that
// bosund does not forward. bosund's `approvalAction` keeps the whole input, so the record is `type: "tool"` with
// `action: { server: "claude", name: "SandboxNetworkAccess", input }` (apps/bosund/src/adapters/claude/map.ts, approvalAction;
// written by adapter.ts, canUseTool). Hosts are synthetic: .test is reserved and never resolves.
import { timelineItem } from "../src/data/record-view";

export const PLAIN = "api.example.test";
/** "pay.example.test" then a right-to-left override and an isolate, then text that reads as another host once reordered. */
export const BIDI = "pay.example.test\u202e\u2066gpj.evil.test\u2069";
/** A Cyrillic "\u0430" for the first letter: it looks like api.example.test. */
export const IDN = "\u0430pi.example.test";
export const IDN_ASCII = "xn--pi-6kc.example.test";

/** A long `select:` list, as the agent loads deferred tools by name. */
export const SELECT = "select:mcp__bosun__list_targets,mcp__bosun__spawn_task,mcp__berth__deploy,mcp__berth__list_logs,mcp__github__create_pull_request_review_comment";
export const KEYWORDS = "notebook jupyter";

type Status = "waiting" | "completed" | "declined";

/** One `approval_request` record of the sandbox's ask. */
export function sandboxRecord(item: string, input: Record<string, unknown>, status: Status = "waiting", extra: Record<string, unknown> = {}) {
  const host = typeof input.host === "string" ? input.host : "";
  return timelineItem({
    item, kind: "approval_request", status, ts: 1,
    data: {
      request: `apr_${item}`, bind: `bind_${item}`, type: "tool", tool: "SandboxNetworkAccess",
      reason: `Allow network connection to ${host}?`, title: null,
      choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"],
      action: { server: "claude", name: "SandboxNetworkAccess", input }, ...extra,
    },
  } as never)!;
}

/** One `approval_request` record of ToolSearch: the same shape, `input: { query, max_results }`. */
export function toolSearchRecord(item: string, input: Record<string, unknown>, status: Status = "waiting", extra: Record<string, unknown> = {}) {
  return timelineItem({
    item, kind: "approval_request", status, ts: 1,
    data: {
      request: `apr_${item}`, bind: `bind_${item}`, type: "tool", tool: "ToolSearch", reason: null, title: null,
      choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"],
      action: { server: "claude", name: "ToolSearch", input }, ...extra,
    },
  } as never)!;
}
