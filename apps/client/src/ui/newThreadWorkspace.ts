// The workspace choice of one new-thread composition (Part A of the workspace design), shared by the desktop page and the
// phone's page and 工作区 sheet: 新工作树, 主目录 or 临时对话 over the project picker's choice.
// - 临时对话 is the picker's 无项目 choice (`kind: "none"`) on the same machine; the picker's own 无项目 entry sets the same
//   state. 新工作树 or 主目录 then returns to the last project chosen on that machine.
// - Without a choice made in this composition, a project starts from what was last created for it on this device, else from
//   the dirty-checkout rule. A remembered 临时对话 is shown as chosen while the picker still names the project, so the
//   other segments return to it.
// - What is remembered is written when a thread is created, never on a toggle.
import { effect, signal, untracked } from "nsh";
import {
  choiceOffered, defaultWorkspaceChoice, workspaceCaps, workspaceField, workspaceOptions, type NewThreadWorkspaceChoice,
} from "../data/new-thread-workspace";
import { projectKey, type Project } from "../data/projects";
import type { MachineId } from "../data/types";
import { checkoutSharers, runningSharers } from "../data/workspace-sharing";
import { advertisesScratch } from "../projects/scratch";
import type { Picker } from "../projects/picker";
import type { Store } from "../store";

export function createWorkspaceChoice(store: Store, picker: () => Picker | undefined) {
  const overrides = signal<Record<string, NewThreadWorkspaceChoice>>({});
  const lastProject = signal<Record<MachineId, Project>>({});
  const pickerChoice = () => picker()?.choice() ?? null;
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
    current, scratch, set, caps, machine, returnProject,
    options: () => workspaceOptions(caps()),
    /** The control is shown while a project is chosen, or 无项目 with a project to return to. */
    shown: () => !!project() || !!returnProject(),
    /** DIRTY_WORKTREE_REASON only when the dirty rule chose this default. */
    dirtyDefault: () => !!project() && current() === "worktree" && !override() && fallback()?.reason === "dirty",
    sharers,
    running: () => runningSharers(sharers()),
    /** The thread_create project fields; null for 临时对话, which is `projectId: null`. */
    projectFields: () => {
      const chosen = project();
      if (scratch() || !chosen) return null;
      return { projectId: chosen.id, ...workspaceField(current()!, caps()) };
    },
    /** Remembers what was created, for the project it was created from. */
    remember: (choice: NewThreadWorkspaceChoice) => {
      const target = returnProject();
      if (target) store.workspaceChoices.remember(target.machineId, target.id, choice);
    },
  };
}
export type WorkspaceChoiceModel = ReturnType<typeof createWorkspaceChoice>;
