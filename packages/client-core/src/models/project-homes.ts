import type { BosunDataSource, Machine, MachineId, ThreadId, ThreadLocation, ThreadSummary } from "../types.ts";
import { buildProjectIndex, type LogicalProject, type ProjectIndex } from "./project-index.ts";
import { currentMachines } from "./machine-roster.ts";
import { projectRemote } from "./repositories.ts";

/** A project as a place to work: its directories, and the main chat where the user asks for things. */
export interface ProjectHome {
  key: string;
  name: string;
  /** Absent until the first message starts it. */
  chat?: ThreadSummary;
  pinned: boolean;
  /** Registered directories. Empty for a project that was created without one. */
  members: LogicalProject["members"];
}

export interface ProjectHomes {
  /** Pinned first, then the most recently active. */
  list: readonly ProjectHome[];
  byKey: ReadonlyMap<string, ProjectHome>;
  /** The project whose main chat this session is. */
  ofChat(threadId: ThreadId): ProjectHome | undefined;
  /** The project a session or subtask session belongs to. Undefined for sessions without a project. */
  ofThread(threadId: ThreadId): ProjectHome | undefined;
  /** The project a directory belongs to. */
  ofLocation(location: ThreadLocation): ProjectHome | undefined;
}

/** Orders two main chats of one project the same way on every device. A chat of unknown age counts as the newest. */
function olderChatFirst(a: ThreadSummary, b: ThreadSummary): number {
  // A chat that moved to another machine keeps the age it started with.
  const [p, q] = [a.earlier?.[0] ?? a, b.earlier?.[0] ?? b];
  const [x, y] = [p.createdAt ?? Infinity, q.createdAt ?? Infinity];
  if (x !== y) return x < y ? -1 : 1;
  return p.id < q.id ? -1 : p.id > q.id ? 1 : 0;
}

/** Moving to another machine keeps the project, also when its directory there is a different one. */
function chatProjectKey(chat: ThreadSummary, projects: ProjectIndex): string {
  const places = [...(chat.earlier ?? []), chat].map(t => projects.resolve(t.location));
  return places.find(p => !p.scratch)?.key ?? `chat:${(chat.earlier?.[0] ?? chat).id}`;
}

/**
 * Finds every project and its main chat. `threads` holds the last thread of each chain, as `BosunDataSource.threads`
 * returns them.
 *
 * Two devices can start a main chat for the same project at once. The one created first is used, and the other shows
 * as a normal session. An archived chat is never used, so archiving it lets the user start over.
 *
 * `replaced` has the current machine of each old enrollment, from `currentMachines`.
 */
export function buildProjectHomes(
  machines: readonly Machine[],
  threads: readonly ThreadSummary[],
  replaced: ReadonlyMap<MachineId, MachineId> = new Map(),
): ProjectHomes {
  const projects = buildProjectIndex(machines, replaced);
  const byKey = new Map<string, ProjectHome>();
  for (const project of projects.registered) {
    byKey.set(project.key, { key: project.key, name: project.name, pinned: false, members: project.members });
  }
  for (const chat of threads.filter(t => t.role === "project" && !t.archived).sort(olderChatFirst)) {
    const key = chatProjectKey(chat, projects);
    const existing = byKey.get(key);
    if (existing?.chat) continue;
    byKey.set(key, {
      key,
      name: chat.title,
      chat,
      pinned: Boolean(chat.pinned),
      members: existing?.members ?? projects.resolve(chat.location).members,
    });
  }

  const byChat = new Map([...byKey.values()].flatMap(home => (home.chat
    ? [home.chat, ...(home.chat.earlier ?? [])].map(t => [t.id, home] as const)
    : [])));
  // Links to a thread that moved lead to the one that carries on.
  const threadById = new Map(threads.flatMap(t => [t, ...(t.earlier ?? [])].map(e => [e.id, t] as const)));
  const activeAt = new Map<string, number>();

  const ofThread = (threadId: ThreadId): ProjectHome | undefined => {
    // Work belongs to the project whose main chat started it, even when it runs in another directory.
    const seen = new Set<ThreadId>();
    for (let t = threadById.get(threadId); t && !seen.has(t.id); t = threadById.get(t.parentThreadId ?? t.homeThreadId ?? "")) {
      seen.add(t.id);
      const home = byChat.get(t.id);
      if (home) return home;
    }
    const thread = threadById.get(threadId);
    return thread && byKey.get(projects.resolve(thread.location).key);
  };

  for (const thread of threads) {
    const home = ofThread(thread.id);
    if (home) activeAt.set(home.key, Math.max(activeAt.get(home.key) ?? 0, thread.updatedAt));
  }
  // Nothing is left to open in a directory that only an old enrollment had, and no other machine can get it.
  const gone = (home: ProjectHome) => home.members.length > 0 && !home.chat && !activeAt.has(home.key)
    && home.members.every(m => replaced.has(m.machineId)) && !projectRemote(home.members, machines);
  const list = [...byKey.values()].filter(home => !gone(home)).sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (activeAt.get(b.key) ?? 0) - (activeAt.get(a.key) ?? 0) ||
      a.name.localeCompare(b.name),
  );
  return { list, byKey, ofChat: id => byChat.get(id), ofThread, ofLocation: location => byKey.get(projects.resolve(location).key) };
}

/** The projects of an account, with those of a computer that was set up again under its current machine. */
export const projectHomesOf = (source: BosunDataSource): ProjectHomes =>
  buildProjectHomes(source.machines(), source.threads(), currentMachines(source));

/** The same data source, showing only one project. A null key shows what belongs to no project. */
export function projectSource(source: BosunDataSource, homes: ProjectHomes, projectKey: string | null): BosunDataSource {
  const threads = source.threads().filter(t => (homes.ofThread(t.id)?.key ?? null) === projectKey);
  const ids = new Set(threads.flatMap(t => [t.id, ...(t.earlier ?? []).map(e => e.id)]));
  const scope: ProjectScope = { homes, threads, ids };
  const known = scopedSources.get(source) ?? new Map<string | null, { scope: ProjectScope; view: BosunDataSource }>();
  scopedSources.set(source, known);
  const entry = known.get(projectKey);
  if (entry) {
    Object.assign(entry.scope, scope);
    return entry.view;
  }
  const view = scopedView(source, scope, projectKey);
  known.set(projectKey, { scope, view });
  return view;
}

interface ProjectScope {
  homes: ProjectHomes;
  threads: ThreadSummary[];
  ids: ReadonlySet<ThreadId>;
}

/**
 * One view per project, with what the latest call found. A page follows its source with effects, and a new view for
 * each render would start them all again: that asked the machines without end.
 */
const scopedSources = new WeakMap<BosunDataSource, Map<string | null, { scope: ProjectScope; view: BosunDataSource }>>();

function scopedView(source: BosunDataSource, scope: ProjectScope, projectKey: string | null): BosunDataSource {
  const incomingTasks = () => source.incomingTasks!().filter(t => (scope.homes.ofLocation(t.location)?.key ?? null) === projectKey);
  const has = (threadId: ThreadId) => scope.ids.has(threadId);
  const own: Partial<BosunDataSource> = {
    threads: () => scope.threads,
    subtasks: () => source.subtasks().filter(s => has(s.parentThreadId)),
    attentionItems: () => {
      const incoming = new Set(source.incomingTasks ? incomingTasks().map(t => t.id) : []);
      return source.attentionItems().filter(i => (i.kind === "task_request" ? incoming.has(i.id) : has(i.threadId)));
    },
    ...(source.incomingTasks ? { incomingTasks } : {}),
    ...(source.planLifecycles ? { planLifecycles: () => source.planLifecycles!().filter(p => has(p.threadId)) } : {}),
    ...(source.childDecisions ? { childDecisions: () => source.childDecisions!().filter(d => has(d.parentThreadId)) } : {}),
    ...(source.deliveryWatches ? { deliveryWatches: () => source.deliveryWatches!().filter(w => has(w.threadId)) } : {}),
    ...(source.wakeJobs ? { wakeJobs: () => source.wakeJobs!().filter(j => has(j.threadId)) } : {}),
    ...(source.webhookBindings ? { webhookBindings: () => source.webhookBindings!().filter(b => has(b.threadId)) } : {}),
    ...(source.browserShares ? { browserShares: () => source.browserShares!().filter(s => has(s.threadId)) } : {}),
  };
  const bound = new Map<PropertyKey, { value: unknown; method: unknown }>();
  return new Proxy(source, {
    get(target, name) {
      if (Object.hasOwn(own, name)) return own[name as keyof BosunDataSource];
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      let known = bound.get(name);
      if (known?.value !== value) bound.set(name, known = { value, method: value.bind(target) });
      return known.method;
    },
  });
}
