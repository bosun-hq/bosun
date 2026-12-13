// The project picker's model: projects of
// every machine, most recently used first, one row per repository (the same git remote on several
// machines merges into a group that expands to its machines), a machine filter, search, ⌘1…⌘9 and
// adding a directory by path. Offline machines' projects stay selectable: the task waits in the
// machine's mailbox until it comes online.
import { batch, computed, signal } from "nsh";
import { isProjectId } from "@bosun/identity";
import { type AddProjectError, type AddProjectResult, type DiscoveredProject, type Project, projectKey, type ProjectSource } from "../data/projects";
import type { Machine, MachineId } from "../data/types";
import { disambiguatedName } from "./label";
import { candidateKey, keepListed, type CandidateStatus } from "./newProject";
import { scratchMachine } from "./scratch";

export type PickerEntry = { project: Project; machine: Machine | null; online: boolean };

export type PickerRow =
  | { kind: "single"; key: string; name: string; entry: PickerEntry; lastUsedAt: number | null; shortcut: number | null }
  | { kind: "group"; key: string; name: string; entries: PickerEntry[]; lastUsedAt: number | null; shortcut: number | null };

/** What the picker chose: a project, or 无项目 (a scratch directory per thread, §5.2.1) on the machine that advertised it.
 * `machineId` is absent only for the demo source, which has no inventory to read it from. */
export type PickerChoice = { kind: "none"; machineId?: MachineId } | { kind: "project"; project: Project };

/** Where a new thread is created: the target machine and a project id registered there, or `null` for a scratch
 * directory the machine allocates. A path never leaves the client (protocol `thread_create`, #117). */
export type ThreadTarget = { machine: MachineId; project: string | null } | { machine: null; project: null };

export function threadTarget(choice: PickerChoice): ThreadTarget {
  if (choice.kind === "none") return choice.machineId ? { machine: choice.machineId, project: null } : { machine: null, project: null };
  const { machineId, id } = choice.project;
  if (!isProjectId(id)) throw new Error("invalid registered project id");
  return { machine: machineId, project: id };
}

/** A line the keyboard moves through: 无项目, a row, or a machine of an expanded group. */
export type PickerOption =
  | { kind: "none"; key: "none" }
  | { kind: "row"; key: string; row: PickerRow }
  | { kind: "member"; key: string; row: PickerRow; entry: PickerEntry }
  | { kind: "discovered"; key: string; found: DiscoveredProject };

export const discoveredKey = candidateKey;

/** Discovered directories that match the machine filter and the search. */
export function pickerDiscovered(found: DiscoveredProject[], machines: Machine[], filter: PickerFilter): DiscoveredProject[] {
  const q = filter.query.trim().toLowerCase();
  return found.filter(item => (!filter.machineId || item.machineId === filter.machineId) && (!q
    || [item.name, item.path, machines.find(m => m.id === item.machineId)?.name ?? ""].some(text => matches(text, q))));
}

export type PickerFilter = { query: string; machineId: MachineId | null };

const latest = (entries: PickerEntry[]) =>
  entries.reduce<number | null>((m, e) => (e.project.lastUsedAt === null ? m : Math.max(m ?? -Infinity, e.project.lastUsedAt)), null);

/** "github.com/acme/app" → "acme/app". */
export function repoName(remote: string): string {
  return remote.split("/").slice(-2).join("/");
}

function matches(text: string, q: string): boolean {
  return text.toLowerCase().includes(q);
}

/** The picker's rows for `filter`: grouped by remote, newest first, the first nine numbered. */
export function pickerRows(projects: Project[], machines: Machine[], filter: PickerFilter): PickerRow[] {
  const q = filter.query.trim().toLowerCase();
  const entries = projects
    .filter((p) => !filter.machineId || p.machineId === filter.machineId)
    .map((project): PickerEntry => {
      const machine = machines.find((m) => m.id === project.machineId) ?? null;
      return { project, machine, online: machine?.online ?? false };
    });

  const groups = new Map<string, PickerEntry[]>();
  const rows: PickerRow[] = [];
  for (const e of entries) {
    if (e.project.remote) groups.set(e.project.remote, [...(groups.get(e.project.remote) ?? []), e]);
    else rows.push(single(e));
  }
  for (const [remote, members] of groups) {
    if (new Set(members.map((m) => m.project.machineId)).size < 2) {
      rows.push(...members.map(single));
      continue;
    }
    rows.push({ kind: "group", key: `remote:${remote}`, name: repoName(remote), entries: members, lastUsedAt: latest(members), shortcut: null });
  }

  const searched = q
    ? rows.flatMap((row): PickerRow[] => {
        if (row.kind === "single") return entryMatches(row.entry, q) || matches(row.name, q) ? [row] : [];
        if (matches(row.name, q)) return [row];
        const hit = row.entries.filter((e) => entryMatches(e, q));
        if (hit.length === 0) return [];
        return hit.length === 1 ? [single(hit[0]!)] : [{ ...row, entries: hit, lastUsedAt: latest(hit) }];
      })
    : rows;

  return searched
    .sort((a, b) => (b.lastUsedAt ?? -1) - (a.lastUsedAt ?? -1) || a.name.localeCompare(b.name))
    .map((row, i) => ({ ...row, shortcut: i < 9 ? i + 1 : null }));
}

function single(entry: PickerEntry): PickerRow {
  return { kind: "single", key: projectKey(entry.project), name: entry.project.name, entry, lastUsedAt: entry.project.lastUsedAt, shortcut: null };
}

function entryMatches(e: PickerEntry, q: string): boolean {
  return [e.project.name, e.project.path ?? "", e.project.remote ?? "", e.machine?.name ?? ""].some((t) => matches(t, q));
}

/** Members of a group, newest first, online machines before offline ones. */
export function groupMembers(row: Extract<PickerRow, { kind: "group" }>): PickerEntry[] {
  return [...row.entries].sort((a, b) => Number(b.online) - Number(a.online) || (b.project.lastUsedAt ?? -1) - (a.project.lastUsedAt ?? -1));
}

/** The lines in keyboard order. 无项目 only shows without a search. */
export function pickerOptions(rows: PickerRow[], expanded: ReadonlySet<string>, query: string, allowScratch = true,
  discovered: DiscoveredProject[] = []): PickerOption[] {
  const out: PickerOption[] = query.trim() || !allowScratch ? [] : [{ kind: "none", key: "none" }];
  for (const row of rows) {
    out.push({ kind: "row", key: row.key, row });
    if (row.kind === "group" && expanded.has(row.key)) {
      for (const entry of groupMembers(row)) out.push({ kind: "member", key: `${row.key}@${projectKey(entry.project)}`, row, entry });
    }
  }
  for (const found of discovered) out.push({ kind: "discovered", key: discoveredKey(found), found });
  return out;
}

export const addErrorText: Record<AddProjectError, string> = {
  empty: "填写目录路径",
  not_absolute: "路径要以 / 或 ~ 开头",
  not_found: "这台机器上没有这个目录",
  not_directory: "这是文件，不是目录",
  not_readable: "bosund 没有读取这个目录的权限",
  busy: "文件夹检查正忙，请稍后重试",
  too_broad: "根目录和主目录不能作为项目",
  inside_bosun_home: "项目不能与 Bosun 的状态目录重叠",
  duplicate: "这个目录已经登记过",
  machine_offline: "机器离线，上线后再添加",
  unavailable: "暂时无法登记项目，稍后重试",
  unsupported: "这台机器的 bosund 不支持添加项目，升级后再试",
  gone: "机器不再提议这个目录",
};

/**
 * Two letters for a project tile (Desktop-Model-Picker): two or more words give their first letters
 * (pay-gateway: PG), one word gives its first and last letter (berth: BH). Separators at the start
 * (`.dotfiles`, `_x`) are skipped; a one-letter name is that letter.
 */
export function projectInitials(name: string): string {
  const base = name.split("/").pop() ?? name;
  const words = base.split(/[-_.\s]+/).filter(Boolean);
  const word = words[0] ?? base;
  const letters = [...word];
  return (words.length > 1 ? words[0]![0]! + words[1]![0]! : letters.length > 1 ? letters[0]! + letters.at(-1)! : word).toUpperCase();
}

/** "2 小时前" → "离线 2 小时". */
export function offlineText(machine: Machine | null): string {
  if (machine?.presenceUnknown) return "在线状态未知";
  return machine?.lastSeen ? `离线 ${machine.lastSeen.replace(/前$/, "")}` : "离线";
}

/** How long a just-registered project may wait for its machine's inventory to list it before the
 * picker says that the machine has not confirmed it. */
export const REGISTERED_GRACE_MS = 2 * 60_000;

/**
 * The picker's state over a project source. `choose` reports a choice and closes it. `allowScratch`: `true` always
 * offers 无项目 (the demo source), `false` never does, `"advertised"` (the live source) offers it only while a machine
 * the filter allows advertises scratch threads, and chooses that machine.
 */
export function createPicker(source: ProjectSource, machines: () => Machine[], allowScratch: boolean | "advertised" = true, now: () => number = Date.now) {
  const projects = signal<Project[]>([]);
  const found = signal<DiscoveredProject[]>([]);
  const open = signal(false);
  const query = signal("");
  const machineFilter = signal<MachineId | null>(null);
  const expanded = signal<ReadonlySet<string>>(new Set());
  const highlight = signal(0);
  const choice = signal<PickerChoice | null>(null);
  const adding = signal(false);
  const addMachine = signal<MachineId | null>(null);
  const addPath = signal("");
  const addError = signal<AddProjectError | null>(null);
  const addBusy = signal(false);
  const foundError = signal<{ key: string; reason: AddProjectError } | null>(null);
  /** The source answered at least once; `loadFailed` is true while its latest read failed. */
  const read = signal(false);
  const loadFailed = signal(false);
  /** The machines whose inventory had arrived at the latest read. */
  const readyIds = signal<ReadonlySet<MachineId>>(new Set());
  /** Registered by this client but not yet listed by the machine's inventory; `stale` ones are past the grace period. */
  const waiting = signal<ReadonlySet<string>>(new Set());
  const stale = signal<ReadonlySet<string>>(new Set());
  // 新建项目: every directory the machines propose (one just added from the dialog stays listed until it closes),
  // and what happened to each. A closed dialog forgets both.
  const listed = signal<DiscoveredProject[]>([]);
  const newStatus = signal<ReadonlyMap<string, CandidateStatus>>(new Map());
  const keptListed = new Set<string>();
  let dialogGeneration = 0;
  let dialogOpen = false;
  /** What the machines proposed at the latest read, registered or not. */
  let rawFound: DiscoveredProject[] = [];
  /** Whether this client registered the directory and its machine has not listed the project yet. */
  let pendingHere = (_item: DiscoveredProject) => false;
  const setNewStatus = (key: string, status: CandidateStatus) => newStatus.update(map => new Map(map).set(key, status));
  /** An open dialog follows each read: a directory registered here (even from the palette) reads as added, a refusal
   * is dropped with its row once the machine stops proposing it. Nothing is kept while the dialog is closed. */
  const syncDialog = (next: DiscoveredProject[]) => batch(() => {
    for (const item of next.filter(pendingHere)) {
      keptListed.add(discoveredKey(item));
      if (!newStatus().has(discoveredKey(item))) setNewStatus(discoveredKey(item), "added");
    }
    const list = keepListed(listed(), next, keptListed);
    listed.set(list);
    const shown = new Set(list.map(discoveredKey));
    const stale = [...newStatus().keys()].filter(key => !shown.has(key));
    if (stale.length > 0) newStatus.update(map => new Map([...map].filter(([key]) => !stale.includes(key))));
  });

  const rows = computed(() => pickerRows(projects(), machines(), { query: query(), machineId: machineFilter() }));
  const discovered = computed(() => pickerDiscovered(found(), machines(), { query: query(), machineId: machineFilter() }));
  /** The machine 无项目 would run on; null unless the live source offers it. */
  const scratchTarget = computed(() => {
    if (allowScratch !== "advertised") return null;
    // The machine already in view (the chosen project's, or the current scratch choice's) wins when it advertises scratch.
    const chosen = choice();
    return scratchMachine(machines(), machineFilter(), chosen?.kind === "project" ? chosen.project.machineId : chosen?.machineId ?? null);
  });
  const scratchOffered = computed(() => allowScratch === true || scratchTarget() !== null);
  const options = computed(() => pickerOptions(rows(), expanded(), query(), scratchOffered(), discovered()));
  const current = computed(() => options()[Math.min(highlight(), options().length - 1)] ?? null);
  /**
   * Whether an empty list means there are no projects: the source answered and the inventory of every
   * machine the list covers has arrived (the filtered machine, else every online machine, else all of
   * them). With no machine known yet, or after sign-out, nothing is loaded.
   */
  const loaded = computed(() => {
    if (!read() || loadFailed()) return false;
    const all = machines();
    const filter = machineFilter();
    const online = all.filter(m => m.online);
    const covered = filter ? all.filter(m => m.id === filter) : online.length > 0 ? online : all;
    return covered.length > 0 && covered.every(m => readyIds().has(m.id));
  });

  // A project this client just registered stays visible and chosen until the machine's republished
  // inventory lists it, so a refresh in between never drops the choice or offers it a second time.
  // It does not vanish: past the grace period it is shown as not confirmed, until it is listed or its
  // machine is gone.
  const added = new Map<string, { project: Project; path?: string; at: number }>();
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshAdded = () => {
    const keys = [...added.keys()];
    const late = keys.filter(key => now() - added.get(key)!.at >= REGISTERED_GRACE_MS);
    batch(() => {
      waiting.set(new Set(keys));
      stale.set(new Set(late));
    });
    clearTimeout(graceTimer);
    const next = keys.filter(key => !late.includes(key)).map(key => added.get(key)!.at + REGISTERED_GRACE_MS - now());
    if (next.length > 0) graceTimer = setTimeout(refreshAdded, Math.max(0, Math.min(...next)) + 1);
  };
  let loadRequest = 0;
  let loadedOnce = false;
  let addRequest = 0;
  const addProject = source.addProject?.bind(source);
  const registerDiscovered = source.addDiscovered?.bind(source) ?? addProject;
  // Closing the palette cancels its selection, not a registration the machine has already received.
  // A second press after reopening either picker shares that command until it settles.
  const registering = new Map<string, Promise<AddProjectResult>>();
  const registerOnce = (item: DiscoveredProject) => {
    const key = discoveredKey(item);
    const pending = registering.get(key);
    if (pending) return pending;
    const request = registerDiscovered!(item.machineId, item.path).finally(() => registering.delete(key));
    registering.set(key, request);
    return request;
  };
  const load = async () => {
    const current = ++loadRequest;
    const [list, discoveredList] = await Promise.all([
      source.projects().catch(() => null),
      source.discovered?.().catch(() => [] as DiscoveredProject[]) ?? [],
    ]);
    if (current !== loadRequest) return;
    if (!list) return loadFailed.set(true);
    // An entry goes once the inventory lists it or its machine is gone.
    for (const [key, entry] of added) {
      if (list.some(project => projectKey(project) === key) || !machines().some(m => m.id === entry.project.machineId)) added.delete(key);
    }
    refreshAdded();
    const pending = [...added.values()];
    const registered = list.concat(pending.map(entry => entry.project));
    // The candidate this client registered: the same machine and the same path it listed.
    const registeredHere = (item: DiscoveredProject) => pending.some(entry =>
      entry.project.machineId === item.machineId && entry.path === item.path);
    pendingHere = registeredHere;
    rawFound = discoveredList;
    batch(() => {
      read.set(true);
      readyIds.set(new Set(machines().filter(m => source.inventoryReady?.(m.id) ?? true).map(m => m.id)));
      loadFailed.set(false);
      projects.set(registered);
      found.set(discoveredList.filter(item => !registeredHere(item)));
      if (dialogOpen) syncDialog(discoveredList);
      if (machineFilter() && !machines().some(machine => machine.id === machineFilter())) machineFilter.set(null);
      const selected = choice();
      if (selected?.kind === "project") {
        const updated = registered.find(project => projectKey(project) === projectKey(selected.project));
        choice.set(updated ? { kind: "project", project: updated } : null);
      } else if (!selected && !loadedOnce) {
        const recent = registered.filter(project => project.lastUsedAt !== null && machines().some(m => m.id === project.machineId))
          .sort((a, b) => b.lastUsedAt! - a.lastUsedAt!)[0];
        if (recent) choice.set({ kind: "project", project: recent });
      }
      loadedOnce = true;
    });
  };

  const observe = () => {
    const stop = source.subscribeProjects?.(() => void load());
    void load();
    return () => {
      stop?.();
      clearTimeout(graceTimer);
      loadRequest++;
      hide();
    };
  };

  const cancelAdding = () => {
    addRequest++;
    adding.set(false);
    addBusy.set(false);
  };

  const toggleGroup = (key: string) =>
    expanded.update((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const choose = (c: PickerChoice) =>
    batch(() => {
      choice.set(c);
      open.set(false);
      cancelAdding();
    });

  /** 无项目: only while it is offered, on the machine that advertises it. */
  const chooseScratch = () => {
    if (!scratchOffered()) return;
    const machine = scratchTarget();
    choose(machine ? { kind: "none", machineId: machine.id } : { kind: "none" });
  };

  /** Presses an option: chooses it, or opens / closes a group. */
  const activate = (option: PickerOption | null) => {
    if (!option) return;
    if (option.kind === "none") return chooseScratch();
    if (option.kind === "discovered") return void addDiscovered(option.found);
    if (option.kind === "member") return choose({ kind: "project", project: option.entry.project });
    const row = option.row;
    if (row.kind === "single") return choose({ kind: "project", project: row.entry.project });
    const wasOpen = expanded().has(row.key);
    toggleGroup(row.key);
    if (!wasOpen) highlight.set(options().findIndex((o) => o.kind === "member" && o.row.key === row.key));
  };

  const move = (by: number) => {
    const n = options().length;
    if (n === 0) return;
    highlight.set((Math.min(highlight(), n - 1) + by + n) % n);
  };

  /** ⌘1…⌘9: the row with that number. */
  const shortcut = (n: number) => {
    const at = options().findIndex((o) => o.kind === "row" && o.row.shortcut === n);
    if (at < 0) return;
    highlight.set(at);
    activate(options()[at]!);
  };

  const startAdding = () =>
    batch(() => {
      if (!addProject) return;
      cancelAdding();
      const online = machines().filter((m) => m.online);
      const preferred = machineFilter() && online.some((m) => m.id === machineFilter()) ? machineFilter() : (online[0]?.id ?? null);
      adding.set(true);
      addMachine.set(preferred);
      addPath.set("");
      addError.set(null);
    });

  const submitAdd = async () => {
    const machineId = addMachine();
    if (!addProject || !machineId || !adding() || addBusy()) return;
    const current = ++addRequest;
    batch(() => {
      addBusy.set(true);
      addError.set(null);
    });
    try {
      const result = await addProject(machineId, addPath());
      if (!result.ok) {
        if (current === addRequest) addError.set(result.reason);
        return;
      }
      await load();
      if (current === addRequest) choose({ kind: "project", project: result.project });
    } catch {
      if (current === addRequest) addError.set("unavailable");
    } finally {
      if (current === addRequest) addBusy.set(false);
    }
  };

  /** 添加: registers a discovered directory on its machine, then chooses it. */
  const addDiscovered = async (item: DiscoveredProject) => {
    if (!registerDiscovered || addBusy()) return;
    const current = ++addRequest;
    batch(() => {
      addBusy.set(true);
      addError.set(null);
      foundError.set(null);
    });
    try {
      const result = await registerOnce(item);
      if (!result.ok) {
        if (current === addRequest) foundError.set({ key: discoveredKey(item), reason: result.reason });
        return;
      }
      added.set(projectKey(result.project), { project: result.project, path: item.path, at: now() });
      refreshAdded();
      await load();
      if (current === addRequest) choose({ kind: "project", project: result.project });
    } catch {
      if (current === addRequest) foundError.set({ key: discoveredKey(item), reason: "unavailable" });
    } finally {
      if (current === addRequest) addBusy.set(false);
    }
  };

  /** 新建项目: registers a discovered directory without choosing it. The row says what came of it. */
  const addNew = async (item: DiscoveredProject) => {
    if (!registerDiscovered) return;
    const key = discoveredKey(item);
    const state = newStatus().get(key);
    if (state === "adding" || state === "added") return;
    const generation = dialogGeneration;
    const current = () => generation === dialogGeneration;
    batch(() => {
      // Kept while in flight: a republish that drops the candidate must not drop the row and its result.
      keptListed.add(key);
      setNewStatus(key, "adding");
    });
    try {
      const result = await registerOnce(item);
      if (!result.ok) {
        // The refusal shows on the row until the next read, which drops it if the machine stopped proposing it.
        if (current()) batch(() => { keptListed.delete(key); setNewStatus(key, result.reason); });
        return;
      }
      added.set(projectKey(result.project), { project: result.project, path: item.path, at: now() });
      refreshAdded();
      if (current()) setNewStatus(key, "added");
      await load();
    } catch {
      if (current()) batch(() => { keptListed.delete(key); setNewStatus(key, "unavailable"); });
    }
  };
  /** The dialog opened: it lists what the machines propose now, a directory registered here already reading as added. */
  const openNew = () => batch(() => {
    dialogGeneration++;
    dialogOpen = true;
    keptListed.clear();
    newStatus.set(new Map());
    listed.set(rawFound);
    syncDialog(rawFound);
  });
  /** The dialog closed: nothing of it is kept. */
  const resetNew = () => batch(() => {
    dialogGeneration++;
    dialogOpen = false;
    keptListed.clear();
    newStatus.set(new Map());
    listed.set(rawFound);
  });

  const show = () =>
    batch(() => {
      open.set(true);
      query.set("");
      const selected = choice();
      const at = selected?.kind === "project" ? options().findIndex(option => {
        const entries = option.kind === "member" ? [option.entry] : option.kind === "row"
          ? option.row.kind === "single" ? [option.row.entry] : option.row.entries : [];
        return entries.some(entry => projectKey(entry.project) === projectKey(selected.project));
      }) : selected?.kind === "none" || !scratchOffered() ? 0 : 1;
      // With no choice yet Enter does not pick 无项目 (the first row) by default: the highlight starts below it.
      highlight.set(Math.max(0, at));
      foundError.set(null);
      cancelAdding();
    });
  const hide = () => batch(() => {
    open.set(false);
    cancelAdding();
  });

  return {
    projects,
    discovered,
    foundError,
    loaded,
    loadFailed,
    /** A project this client registered that its machine's inventory has not listed yet: `pending`, or
     * `unconfirmed` once the grace period has passed. */
    registration(project: Project): "pending" | "unconfirmed" | null {
      const key = projectKey(project);
      return stale().has(key) ? "unconfirmed" : waiting().has(key) ? "pending" : null;
    },
    folders: source.folders,
    /** Folder browsing has its own search. Match the whole path on this machine, never just the directory name. */
    hasCandidate(machineId: MachineId, path: string) {
      return found().some(item => item.machineId === machineId && item.path === path);
    },
    rememberFolder(project: Project, path: string) {
      added.set(projectKey(project), { project, path, at: now() });
      const key = discoveredKey({ machineId: project.machineId, path });
      if (dialogOpen && listed().some(item => discoveredKey(item) === key)) {
        keptListed.add(key);
        setNewStatus(key, "added");
      }
      refreshAdded();
      void load();
    },
    addDiscovered,
    /** Every directory the machines propose, for the 新建项目 dialog. */
    listed,
    newStatus,
    addNew,
    openNew,
    resetNew,
    open,
    query,
    machineFilter,
    expanded,
    highlight,
    choice,
    rows,
    options,
    current,
    adding,
    addMachine,
    addPath,
    addError,
    addBusy,
    scratchOffered,
    chooseScratch,
    canAddProject: !!addProject,
    canAddDiscovered: !!registerDiscovered,
    displayName(project: Project) {
      const ambiguous = projects().some(other => other.machineId === project.machineId &&
        other.name === project.name && other.id !== project.id);
      return ambiguous ? disambiguatedName(project) : project.name;
    },
    load,
    observe,
    show,
    hide,
    toggle: () => (open() ? hide() : show()),
    setQuery: (q: string) =>
      batch(() => {
        query.set(q);
        highlight.set(q.trim() || !scratchOffered() ? 0 : 1);
      }),
    setMachine: (id: MachineId | null) =>
      batch(() => {
        machineFilter.set(id);
        highlight.set(0);
      }),
    toggleGroup,
    activate,
    move,
    shortcut,
    choose,
    startAdding,
    cancelAdding,
    submitAdd,
  };
}

export type Picker = ReturnType<typeof createPicker>;
