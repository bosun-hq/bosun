import type { Machine, MachineId, ThreadId, ThreadSummary } from "../types.ts";
import type { LogicalProject } from "./project-index.ts";
import { isReachable } from "./machine-roster.ts";
import { runtimeCatalogs } from "./runtime-visibility.ts";

export interface CloneAddress {
  /** What the machine clones from. Always `https` or `ssh`. */
  url: string;
  /** `host/owner/repo`, as machines report the remote of a registered directory. */
  repository: string;
  /** The directory name Git would choose. */
  name: string;
}

/** Reads an address that a machine can clone without asking anything. Null when it is not one. */
export function parseCloneAddress(input: string): CloneAddress | null {
  const text = input.trim();
  // The user name can come from the machine's SSH configuration, as the host behind an alias does.
  const scp = /^(?:([\w.-]+)@)?(\w[\w.-]*):(?![\/:])(\S+\/\S+)$/.exec(text) ?? /^([\w.-]+)@(\w[\w.-]*):(?!\/)(\S+)$/.exec(text);
  let url: URL;
  try {
    url = new URL(scp ? `ssh://${scp[1] ? `${scp[1]}@` : ""}${scp[2]}/${scp[3]}` : text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return null;
  // A user name is part of an ssh address, but in an https address it is a credential.
  if (url.password || (url.protocol === "https:" && url.username) || url.search || url.hash) return null;
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!url.hostname || !/^[\w.-]+$/.test(name) || name.startsWith(".")) return null;
  // An alias may stand for a server where a path without a leading slash starts at the home, so it stays as typed.
  const alias = scp && !scp[2]!.includes(".");
  return { url: alias ? text : url.href, repository: `${url.hostname}/${path}`.toLowerCase(), name };
}

/** The addresses to try for a `host/owner/repo` that another machine reported. */
export function cloneUrls(repository: string): { https: string; ssh: string } {
  const slash = repository.indexOf("/");
  return {
    https: `https://${repository}.git`,
    ssh: `ssh://git@${repository.slice(0, slash)}${repository.slice(slash)}.git`,
  };
}

/** One machine as seen from a project. */
export interface ProjectPlace {
  machine: Machine;
  /** The project's directory on this machine. */
  projectId?: string;
}

/**
 * The remote a project is known by. Undefined when none of its directories has one, so that it lives only on the
 * machine that registered it.
 */
export function projectRemote(members: LogicalProject["members"], machines: readonly Machine[]): string | undefined {
  for (const { machineId, projectId } of members) {
    const remote = machines.find(m => m.id === machineId)?.projects.find(p => p.id === projectId)?.remote;
    if (remote) return remote;
  }
  return undefined;
}

export function projectPlaces(members: LogicalProject["members"], machines: readonly Machine[]): ProjectPlace[] {
  return machines.map(machine => {
    const member = members.find(m => m.machineId === machine.id && machine.projects.some(p => p.id === m.projectId));
    return { machine, ...(member ? { projectId: member.projectId } : {}) };
  });
}

/** The machine a new session of this project should start on: one that can run it now, then the one used last. */
export function defaultMachine(
  members: LogicalProject["members"],
  machines: readonly Machine[],
  lastUsed?: MachineId,
): Machine | undefined {
  const score = ({ machine, projectId }: ProjectPlace) =>
    (isReachable(machine) ? 16 : 0) +
    (projectId || members.length === 0 ? 8 : 0) +
    (runtimeCatalogs(machine).length > 0 ? 4 : 0) +
    (machine.id === lastUsed ? 2 : 0) +
    (machine.isLocal ? 1 : 0);
  let best: { machine: Machine; score: number } | undefined;
  for (const place of projectPlaces(members, machines)) {
    const value = score(place);
    if (!best || value > best.score) best = { machine: place.machine, score: value };
  }
  return best?.machine;
}

/** The machine that the user started the newest session of a project on. Subtasks do not count. */
export function lastMachineOf(threads: readonly ThreadSummary[], inProject: (id: ThreadId) => boolean): MachineId | undefined {
  let newest: ThreadSummary | undefined;
  const startedAt = (t: ThreadSummary) => t.createdAt ?? t.updatedAt;
  for (const thread of threads) {
    if (thread.parentThreadId || !inProject(thread.id)) continue;
    if (!newest || startedAt(thread) > startedAt(newest)) newest = thread;
  }
  return newest?.location.machineId;
}

/** True only when the machine is known to be offline, not when this device is. */
export function isMachineOffline(machine: Machine | undefined, connected: boolean): boolean {
  return Boolean(connected && machine && !machine.online && !machine.presenceUnknown);
}
