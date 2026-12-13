// The workspace choice of one new-thread composition (Part A of the workspace design), shared by the desktop page and the
// phone's page and 工作区 sheet: 新工作树, 主目录 or 临时对话 over the project picker's choice.
// - 临时对话 is the picker's 无项目 choice (`kind: "none"`) on the same machine; the picker's own 无项目 entry sets the same
//   state. 新工作树 or 主目录 then returns to the last project chosen on that machine.
// - Without a choice made in this composition, a project starts from what was last created for it on this device, else from
//   the dirty-checkout rule. A remembered 临时对话 is shown as chosen while the picker still names the project, so the
//   other segments return to it.
// - What is remembered is written when a thread is created, never on a toggle.
import { effect, lifecycle, signal, untracked } from "nsh";
import { attachLine, attachRows, baseMenu } from "../data/attach-workspace";
import { ago } from "../data/pr-panel";
import {
  choiceOffered, defaultWorkspaceChoice, workspaceCaps, workspaceField, workspaceOptions, type NewThreadWorkspaceChoice,
} from "../data/new-thread-workspace";
import { projectKey, type Project } from "../data/projects";
import type { MachineId } from "../data/types";
import { checkoutSharers, runningSharers } from "../data/workspace-sharing";
import { advertisesScratch } from "../projects/scratch";
import type { Picker } from "../projects/picker";
import type { Store } from "../store";

export function createWorkspaceChoice(store: Store, picker: () => Picker | undefined, preview?: () => MachineId | undefined) {
  const overrides = signal<Record<string, NewThreadWorkspaceChoice>>({});
  const lastProject = signal<Record<MachineId, Project>>({});
  // A fresh install can send straight to a visible temporary directory. Never
  // fall through to a different machine or switch a vanished project to scratch.
  let hadChoice = false;
  const pickerChoice = () => {
    const p = picker();
    const choice = p?.choice();
    if (choice) hadChoice = true;
    if (choice || hadChoice || !preview || !p?.loaded() || store.newThreadRequest()) return choice ?? null;
    const machineId = preview();
    if (!machineId || p.projects().some(project => project.machineId === machineId) ||
        !p.scratchOffered() || !advertisesScratch(store.machine(machineId))) return null;
    return { kind: "none" as const, machineId };
  };
  const project = (): Project | null => { const c = pickerChoice(); return c?.kind === "project" ? c.project : null; };
  /** The picker's 无项目 choice, with the machine it names (absent only for the demo source). */
  const none = () => { const c = pickerChoice(); return c?.kind === "none" ? c : null; };
  effect(() => {
    const chosen = project();
    if (chosen) untracked(() => lastProject.update(all => ({ ...all, [chosen.machineId]: chosen })));
  });
  const machineId = (): MachineId | null => project()?.machineId ?? none()?.machineId ?? null;
  const machine = () => { const id = machineId(); return id ? store.machine(id) : null; };
  const caps = () => workspaceCaps(machine());
  /** The project 新工作树 and 主目录 return to: the chosen one, else the last one chosen on the 无项目 machine. */
  const returnProject = (): Project | null => project() ?? (none()?.machineId ? lastProject()[none()!.machineId!] ?? null : null);
  const fallback = () => {
    const chosen = project();
    return chosen ? defaultWorkspaceChoice(chosen, caps(), store.workspaceChoices.get(chosen.machineId, chosen.id)) : null;
  };
  const override = () => { const chosen = project(); return chosen ? overrides()[projectKey(chosen)] : undefined; };

  // §5.11 "Listing": asked when a project is chosen on a machine that attaches, and again on focus.
  const picked = signal<Record<string, string>>({});
  const bases = signal<Record<string, string | null>>({});
  const listingEntry = () => {
    const target = returnProject();
    return target && caps().attach ? store.projectListings.get(target.machineId, target.id) : undefined;
  };
  const refresh = (force = false) => {
    const target = untracked(returnProject);
    if (target && untracked(caps).attach) untracked(() => void store.projectListings.request(target.machineId, target.id, force));
  };
  effect(() => { const target = project(); if (target && caps().attach) refresh(); });
  effect(() => { if (lifecycle() === "active") refresh(true); });
  const known = (id: string) => store.threads().some(thread => thread.id === id);
  const lookup = {
    title: (id: string) => store.threads().find(thread => thread.id === id)?.title,
    running: (id: string) => store.threads().some(thread => thread.id === id && (thread.badge === "running" || thread.badge === "waiting_approval")),
  };
  const rows = () => { const listing = listingEntry()?.listing; return listing ? attachRows(listing, lookup, at => ago(at, Date.now())) : []; };
  /** The chosen worktree, while the listing still names it attachable. */
  const worktree = () => {
    const target = returnProject();
    const id = target ? picked()[projectKey(target)] : undefined;
    return listingEntry()?.listing?.worktrees.find(row => row.worktree === id && !row.blocked);
  };
  /** The base menu of a new worktree; undefined until the listing answers, and then `base` is omitted. */
  const base = () => {
    const listing = listingEntry()?.listing;
    const target = returnProject();
    if (!listing || !target) return undefined;
    const chosen = bases()[projectKey(target)];
    return baseMenu(listing, chosen === undefined ? store.baseChoices.get(target.machineId, target.id) : chosen);
  };

  // 新建线程 in a given project: chosen once the picker lists it.
  effect(() => {
    const wanted = store.newThreadRequest();
    const p = picker();
    const target = wanted && p?.projects().find(row => row.machineId === wanted.machineId && row.id === wanted.projectId);
    if (!wanted || !p || !target) return;
    untracked(() => {
      store.newThreadRequest.set(null);
      p.choose({ kind: "project", project: target });
      if (!wanted.attach) return;
      overrides.update(all => ({ ...all, [projectKey(target)]: "attach" }));
      refresh();
    });
  });

  /** The choice in force; null while nothing is chosen. */
  const current = (): NewThreadWorkspaceChoice | null => {
    if (none()) return "scratch";
    if (!project()) return null;
    const picked = override();
    return picked && choiceOffered(picked, caps()) ? picked : fallback()!.choice;
  };
  const scratch = () => current() === "scratch";

  /** Moves to a segment. 临时对话 needs a machine that advertises it; 新工作树 one that has worktrees. */
  const set = (next: NewThreadWorkspaceChoice) => {
    if (next === "attach") refresh();
    const p = picker();
    const target = returnProject();
    if (!p || !choiceOffered(next, caps())) return;
    if (next === "scratch") {
      const id = machineId();
      if (!id || !advertisesScratch(store.machine(id))) return;
      if (!none()) p.choose({ kind: "none", machineId: id });
      return;
    }
    if (!target) return;
    overrides.update(all => ({ ...all, [projectKey(target)]: next }));
    if (!project()) p.choose({ kind: "project", project: target });
  };

  /** The threads a new 主目录 thread would share the checkout with. */
  const sharers = () => { const target = returnProject(); return target ? checkoutSharers(target.machineId, target.id, store.workspaceSharing()) : []; };

  return {
    current, scratch, set, caps, machine, returnProject, pickerChoice,
    options: () => workspaceOptions(caps()),
    /** The control is shown while a project is chosen, or 无项目 with a project to return to. */
    shown: () => !!project() || !!returnProject(),
    /** DIRTY_WORKTREE_REASON only when the dirty rule chose this default. */
    dirtyDefault: () => !!project() && current() === "worktree" && !override() && fallback()?.reason === "dirty",
    sharers,
    running: () => runningSharers(sharers()),
    /** The thread_create project fields; null for 临时对话, which is `projectId: null`, and while 已有工作树 has none chosen. */
    projectFields: () => {
      const chosen = project();
      if (scratch() || !chosen) return null;
      const selection = current()!;
      const fields = workspaceField(selection, caps(), {
        ...(worktree() && { worktree: worktree()!.worktree }), base: selection === "worktree" ? base()?.selected ?? null : null,
      });
      return fields && { projectId: chosen.id, ...fields };
    },
    /** Remembers what was created, for the project it was created from. 已有工作树 names one worktree and is not remembered. */
    remember: (choice: NewThreadWorkspaceChoice) => {
      const target = returnProject();
      if (!target) return;
      if (choice !== "attach") store.workspaceChoices.remember(target.machineId, target.id, choice);
      const menu = base();
      if (choice === "worktree" && menu) store.baseChoices.remember(target.machineId, target.id, menu.selected);
    },
    /** Whether the choice can be sent: 已有工作树 needs a worktree. */
    complete: () => current() !== "attach" || !!worktree(),
    listing: listingEntry,
    recheck: () => refresh(true),
    rows,
    worktree,
    pick: (id: string) => {
      const target = returnProject();
      if (target) picked.update(all => ({ ...all, [projectKey(target)]: id }));
    },
    /** `已有工作树 · <branch> · N 个线程在用`. */
    line: () => { const row = worktree(); return row ? attachLine(row, known) : null; },
    pickedRunning: () => !!rows().find(row => row.id === worktree()?.worktree)?.running,
    base,
    pickBase: (value: string | null) => {
      const target = returnProject();
      if (target) bases.update(all => ({ ...all, [projectKey(target)]: value }));
    },
  };
}
export type WorkspaceChoiceModel = ReturnType<typeof createWorkspaceChoice>;
