import { isAccountId, isProjectId, parseCommandEnvelope } from "@bosun/identity";
import type { CommandEnvelope } from "@bosun/protocol";

type Intent = {
  account: string;
  project: string;
  path: string;
  addedAt: number | null;
  picked?: true;
  digest: string;
  request: CommandEnvelope;
};

export type Retirement =
  | (Intent & { phase: "prepared"; result?: "unknown" })
  | (Intent & { phase: "committed"; result?: "unknown" })
  | (Intent & { phase: "cleaned"; result: "removed" | "unknown"; publicationDue: boolean });

export interface RetirementState {
  /** IDs in legacy history or workspaces whose registrations were already missing. */
  reserved: string[];
  entries: Retirement[];
}

export function readRetirementState(value: unknown): RetirementState {
  const invalid = () => new Error("projects.json: invalid retirement journal");
  if (value === undefined) return { reserved: [], entries: [] };
  if (!value || typeof value !== "object" || !("reserved" in value) || !("entries" in value) ||
      !Array.isArray(value.reserved) || !value.reserved.every(isProjectId) || !Array.isArray(value.entries)) throw invalid();
  const projects = new Set<string>(value.reserved);
  const commands = new Set<string>();
  const entries = value.entries.map((raw: unknown): Retirement => {
    if (!raw || typeof raw !== "object") throw invalid();
    const entry = raw as Record<string, unknown>;
    const { account, project, path, addedAt, digest, phase, result, publicationDue, picked } = entry;
    if (!isAccountId(account) || !isProjectId(project) || projects.has(project) ||
        typeof path !== "string" || !path.startsWith("/") || (picked !== undefined && picked !== true) ||
        (addedAt !== null && (typeof addedAt !== "number" || !Number.isFinite(addedAt))) ||
        typeof digest !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(digest)) throw invalid();
    const request = parseCommandEnvelope(entry.request);
    const key = JSON.stringify([account, request.to, request.from, request.id]);
    if (commands.has(key)) throw invalid();
    commands.add(key);
    projects.add(project);
    const intent: Intent = { account, project, path, addedAt, digest, request, ...(picked && { picked }) };
    if ((phase === "prepared" || phase === "committed") && (result === undefined || result === "unknown") && publicationDue === undefined) {
      return { ...intent, phase, ...(result && { result }) };
    }
    if (phase === "cleaned" && (result === "removed" || result === "unknown") && typeof publicationDue === "boolean") {
      return { ...intent, phase, result, publicationDue };
    }
    throw invalid();
  });
  return { reserved: value.reserved, entries };
}

export function reservedProject(state: RetirementState, id: string): boolean {
  return state.reserved.includes(id) || state.entries.some(entry => entry.project === id);
}

export function uncommittedRoot(state: RetirementState, path: string): boolean {
  return state.entries.some(entry => entry.path === path && entry.phase !== "cleaned");
}
