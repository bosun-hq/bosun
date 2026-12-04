// The state behind Settings → 机器 → MCP's controls (Desktop-MCP, protocol §5.10): each press signs a fresh command, what is shown changes
// only when the machine's next verified inventory says so, and every row shows the line for what is happening to it or what refused it.
// The rules (what is offered, what each refusal says) are in src/data/mcp-settings.ts and the decisions in src/data/mcp-guards.ts. Unlike
// the machine page, the MCP commands carry no revision, so a change is confirmed by the inventory showing the requested value (or no
// longer showing the rule), not by a counter.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { decideAllow, decideRevoke, decideSet, refusalSticks, type GuardState } from "../../data/mcp-guards";
import {
  mcpControls, mcpFailure, mcpFailureMessages, MCP_CONFIRM_WAIT_MS, ruleRevoked, toolSettled, unconfirmedNote, waitingNote,
  type AllowRequest, type McpAbilities, type McpFailureKind, type McpSettingValue, type RevokeRequest,
} from "../../data/mcp-settings";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";

type Target = { kind: "tool"; server: string; tool: string; setting: McpSettingValue } | { kind: "rule"; rule: string };
type Entry = { phase: "sending" | "waiting" | "unconfirmed" | "failed"; failure?: McpFailureKind; target: Target; baseline: number };

/** What a press came to: the machine took it (what is shown still waits for its inventory), or this is why nothing was signed or why it failed. */
export type Outcome = { ok: true } | { ok: false; kind: McpFailureKind };

export const toolKey = (server: string, tool: string) => `tool:${server}/${tool}`;
export const ruleKey = (rule: string) => `rule:${rule}`;

/** Whether pressing again can help: not for a refusal about what the tool or rule is, and not after an answer that never came. */
export const canRetry = (kind: McpFailureKind): boolean =>
  kind === "missing_checkpoint" || kind === "list_behind" || kind === "expired" || kind === "unavailable" || kind === "busy" ||
  kind === "internal" || kind === "disconnected" || kind === "not_sent" || kind === "config_failed" || kind === "failed" ||
  kind === "not_available" || kind === "in_progress";

export function mcpEditor(machine: () => Machine, store: Store) {
  const actions = () => store.source.commandActions;
  const abilities = (): McpAbilities => ({
    connected: store.connection() === "connected",
    signs: { tool: !!actions()?.setMcpTool, revoke: !!actions()?.revokeMcpRule },
  });
  const controls = computed(() => mcpControls(machine(), abilities()));
  /** What is true right now, read at the moment a decision is made. */
  const state = (): GuardState => {
    const now = controls();
    return { machineId: machine().id, servers: now.servers, toolEnabled: now.toolEnabled, revokeEnabled: now.revokeEnabled };
  };
  const entries = signal<Readonly<Record<string, Entry>>>({});
  /** Bumped when another machine is chosen: an answer that started under an earlier machine is not for this page. */
  let epoch = 0;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const stop = (key: string) => { clearTimeout(timers.get(key)); timers.delete(key); };
  const reset = () => { for (const key of timers.keys()) stop(key); entries.set({}); };
  cleanup(reset);

  const put = (key: string, entry: Entry | undefined) => entries.update(prev => {
    const { [key]: _gone, ...rest } = prev;
    return entry ? { ...rest, [key]: entry } : rest;
  });

  const machineId = computed(() => machine().id);
  let seen = untracked(machineId);
  effect(() => {
    const id = machineId();
    if (id === seen) return;
    seen = id;
    untracked(() => { epoch++; reset(); });
  });

  const settled = (target: Target, servers: Machine["mcpServers"]) =>
    target.kind === "tool" ? toolSettled(servers, target.server, target.tool, target.setting) : ruleRevoked(servers, target.rule);

  // The machine's confirmation is its verified inventory showing the change; nothing else ends the wait early.
  effect(() => {
    const servers = machine().mcpServers;
    const seq = machine().inventorySeq ?? 0;
    for (const [key, entry] of Object.entries(entries())) {
      if (entry.phase === "waiting" && settled(entry.target, servers)) untracked(() => { stop(key); put(key, undefined); });
      // An uncertain change, or a refusal about what the machine holds, is settled once the machine reports something newer: the page then
      // shows what it really holds.
      else if (entry.phase === "failed" && entry.failure && (entry.failure === "unknown" || refusalSticks(entry.failure)) &&
        (seq > entry.baseline || settled(entry.target, servers))) {
        untracked(() => put(key, undefined));
      }
    }
  });

  const busy = (key: string): boolean => {
    const phase = entries()[key]?.phase;
    return phase === "sending" || phase === "waiting";
  };

  /** The line next to one row: sending, waiting for the machine, the machine's silence, or the refusal in plain words. */
  const note = (key: string): string | undefined => {
    const entry = entries()[key];
    if (!entry) return undefined;
    switch (entry.phase) {
      case "sending": return "正在发送…";
      case "waiting": return waitingNote;
      case "unconfirmed": return unconfirmedNote;
      case "failed": return entry.failure ? mcpFailureMessages[entry.failure] : undefined;
    }
  };
  const failure = (key: string): McpFailureKind | undefined => {
    const entry = entries()[key];
    return entry?.phase === "failed" ? entry.failure : undefined;
  };
  /** Forgets a refusal that belongs to an earlier press: a confirmation that opens now starts from nothing. */
  const clear = (key: string) => { if (entries()[key]?.phase === "failed") put(key, undefined); };

  const baseline = () => machine().inventorySeq ?? 0;
  /** A refusal made here, before anything was signed. One about what the machine holds stays on the row; one about this press does not. */
  const refused = (key: string, target: Target, kind: McpFailureKind): Outcome => {
    if (refusalSticks(kind) && !busy(key)) put(key, { phase: "failed", failure: kind, target, baseline: baseline() });
    return { ok: false, kind };
  };

  /** Signs one command for the machine on the page now. What it depends on was decided by the caller an instant ago. */
  const run = async (key: string, target: Target, send: (machineId: string) => Promise<void>): Promise<Outcome> => {
    const current = machine();
    const mine = epoch;
    const start = baseline();
    put(key, { phase: "sending", target, baseline: start });
    try {
      await send(current.id);
    } catch (error) {
      const kind = mcpFailure(error);
      if (mine === epoch) put(key, { phase: "failed", failure: kind, target, baseline: start });
      return { ok: false, kind };
    }
    if (mine !== epoch) return { ok: true };
    // The inventory can arrive before the reply does.
    if (settled(target, machine().mcpServers)) { put(key, undefined); return { ok: true }; }
    put(key, { phase: "waiting", target, baseline: start });
    stop(key);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (mine !== epoch || entries()[key]?.phase !== "waiting") return;
      put(key, { phase: "unconfirmed", target, baseline: start });
    }, MCP_CONFIRM_WAIT_MS));
    return { ok: true };
  };

  /** ask or deny, never an allow: those narrow or keep what runs without asking. 始终允许 goes through `allow` with the person's confirmation. */
  const set = async (server: string, tool: string, value: Exclude<McpSettingValue, "always_allow">): Promise<Outcome> => {
    const key = toolKey(server, tool);
    const target: Target = { kind: "tool", server, tool, setting: value };
    const send = actions()?.setMcpTool;
    const decided = decideSet(state(), busy(key), server, tool, value);
    if (!decided.ok || !send) return decided.ok ? { ok: false, kind: "not_available" } : refused(key, target, decided.kind);
    return run(key, target, id => send(id, server, tool, decided.body));
  };

  /**
   * 始终允许, after the person confirmed the request they were shown. The command carries the risk they saw and goes only to the machine
   * the confirmation was opened for; if the tool is gone or its risk is not that any more, nothing is sent.
   */
  const allow = async (request: AllowRequest): Promise<Outcome> => {
    const key = toolKey(request.server, request.tool);
    const target: Target = { kind: "tool", server: request.server, tool: request.tool, setting: "always_allow" };
    const send = actions()?.setMcpTool;
    const decided = decideAllow(state(), busy(key), request);
    if (!decided.ok || !send) return decided.ok ? { ok: false, kind: "not_available" } : refused(key, target, decided.kind);
    return run(key, target, id => send(id, request.server, request.tool, decided.body));
  };

  /** 撤销: the rule's id from the verified inventory. A deny or ask rule goes only with the confirmation the person was shown. */
  const revoke = async (rule: string, confirmed?: RevokeRequest): Promise<Outcome> => {
    const key = ruleKey(rule);
    const target: Target = { kind: "rule", rule };
    const send = actions()?.revokeMcpRule;
    const decided = decideRevoke(state(), busy(key), rule, confirmed);
    if (!decided.ok || !send) return decided.ok ? { ok: false, kind: "not_available" } : refused(key, target, decided.kind);
    return run(key, target, id => send(id, rule));
  };

  return { controls, state, note, failure, busy, clear, set, allow, revoke, machineId };
}

export type McpEditor = ReturnType<typeof mcpEditor>;
