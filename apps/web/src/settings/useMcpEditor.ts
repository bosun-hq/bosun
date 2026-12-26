import { useCallback, useEffect, useRef, useState } from "react";
import { mcp, type Machine, type MachineTools } from "@bosun/client-core";
import { reachable } from "./parts.tsx";

type Target = { kind: "tool"; server: string; tool: string; setting: mcp.McpSettingValue } | { kind: "rule"; rule: string };
type Entry = { phase: "sending" | "waiting" | "unconfirmed" | "failed"; failure?: mcp.McpFailureKind; target: Target; before: Machine["mcpServers"] };

/** The machine took it, though what is shown still waits for its report, or this is why nothing changed. */
export type Outcome = { ok: true } | { ok: false; kind: mcp.McpFailureKind };
export type McpEditor = ReturnType<typeof useMcpEditor>;

export const toolKey = (server: string, tool: string) => `tool:${server}/${tool}`;
export const ruleKey = (rule: string) => `rule:${rule}`;

const settled = (target: Target, servers: Machine["mcpServers"]) => target.kind === "tool"
  ? mcp.toolSettled(servers, target.server, target.tool, target.setting) : mcp.ruleRevoked(servers, target.rule);

/** Changes the MCP permissions of one machine. A row shows a new value only once the machine reports it. Mount it once per machine. */
export function useMcpEditor(machine: Machine, tools: MachineTools) {
  const latest = useRef(machine);
  latest.current = machine;
  const [entries, setEntries] = useState<Readonly<Record<string, Entry>>>({});
  const current = useRef(entries);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const put = useCallback((key: string, entry: Entry | undefined) => {
    const { [key]: _gone, ...rest } = current.current;
    current.current = entry ? { ...rest, [key]: entry } : rest;
    setEntries(current.current);
    clearTimeout(timers.current.get(key));
    if (entry?.phase === "waiting") {
      timers.current.set(key, setTimeout(() => put(key, { ...entry, phase: "unconfirmed" }), mcp.MCP_CONFIRM_WAIT_MS));
    }
  }, []);
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); }, []);

  const servers = machine.mcpServers;
  useEffect(() => {
    for (const [key, entry] of Object.entries(current.current)) {
      const answered = settled(entry.target, servers);
      if ((entry.phase === "waiting" || entry.phase === "unconfirmed") && answered) put(key, undefined);
      // A newer report shows what the machine really holds.
      else if (entry.phase === "failed" && entry.failure && (entry.failure === "unknown" || mcp.refusalSticks(entry.failure)) &&
        (answered || servers !== entry.before)) put(key, undefined);
    }
  }, [servers, put]);

  const state = (): mcp.GuardState => ({ machineId: latest.current.id, servers: latest.current.mcpServers, enabled: reachable(latest.current) });
  const busy = (key: string) => {
    const phase = current.current[key]?.phase;
    return phase === "sending" || phase === "waiting";
  };
  const refused = (key: string, target: Target, kind: mcp.McpFailureKind): Outcome => {
    if (mcp.refusalSticks(kind) && !busy(key)) put(key, { phase: "failed", failure: kind, target, before: latest.current.mcpServers });
    return { ok: false, kind };
  };
  const run = async (key: string, target: Target, send: () => Promise<void>): Promise<Outcome> => {
    const before = latest.current.mcpServers;
    put(key, { phase: "sending", target, before });
    try {
      await send();
    } catch (error) {
      const kind = mcp.mcpFailure(error);
      put(key, { phase: "failed", failure: kind, target, before });
      return { ok: false, kind };
    }
    // The report can arrive before the answer does.
    put(key, settled(target, latest.current.mcpServers) ? undefined : { phase: "waiting", target, before });
    return { ok: true };
  };

  return {
    state,
    busy,
    note: (key: string): string | undefined => {
      const entry = entries[key];
      if (!entry) return undefined;
      if (entry.phase === "sending") return "正在发送…";
      if (entry.phase === "waiting") return mcp.waitingNote;
      if (entry.phase === "unconfirmed") return mcp.unconfirmedNote;
      return entry.failure && mcp.mcpFailureText(entry.failure);
    },
    failed: (key: string) => entries[key]?.phase === "failed",
    /** Forgets why an earlier press failed. */
    clear: (key: string) => { if (current.current[key]?.phase === "failed") put(key, undefined); },
    set: async (server: string, tool: string, setting: Exclude<mcp.McpSettingValue, "always_allow">): Promise<Outcome> => {
      const key = toolKey(server, tool);
      const target: Target = { kind: "tool", server, tool, setting };
      const decided = mcp.decideSet(state(), busy(key), server, tool, setting);
      return decided.ok ? run(key, target, () => tools.setMcpTool(machine.id, server, tool, decided.body)) : refused(key, target, decided.kind);
    },
    allow: async (request: mcp.AllowRequest): Promise<Outcome> => {
      const { server, tool } = request;
      const key = toolKey(server, tool);
      const target: Target = { kind: "tool", server, tool, setting: "always_allow" };
      const decided = mcp.decideAllow(state(), busy(key), request);
      return decided.ok ? run(key, target, () => tools.setMcpTool(machine.id, server, tool, decided.body)) : refused(key, target, decided.kind);
    },
    revoke: async (rule: string, confirmed?: mcp.RevokeRequest): Promise<Outcome> => {
      const key = ruleKey(rule);
      const target: Target = { kind: "rule", rule };
      const decided = mcp.decideRevoke(state(), busy(key), rule, confirmed);
      return decided.ok ? run(key, target, () => tools.revokeMcpRule(machine.id, rule)) : refused(key, target, decided.kind);
    },
  };
}
