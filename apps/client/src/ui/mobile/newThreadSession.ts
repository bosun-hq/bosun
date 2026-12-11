// The state one new-thread composition shares between its page and its sheets (the model sheet is a route-level sheet and
// cannot see the page's locals). It composes the desktop's pieces: the project picker's choice, `runtimeCatalogs` /
// `validChoice` for what the machine can run, `newThreadPreference` for what is remembered, and `store.startProjectThread`
// for the first message, so the iPhone and the desktop start a thread the same way.
import { effect, signal, untracked } from "nsh";
import type { NewThread } from "../../commands/types";
import { defaultWorkspaceForProject, type NewThreadWorkspaceChoice } from "../../data/new-thread-workspace";
import { MODE_LABEL, type PermissionMode } from "../../data/permissions";
import { projectKey, type Project } from "../../data/projects";
import { runtimeNames } from "../../data/runtime-labels";
import { modelCatalogLoading, newThreadPreference, runtimeCatalogs, validChoice, withProfileOffers, type ModelChoice } from "../../models";
import { consentSheet, machineRelaysQuestions, profileOffer, type ProfileConsentSheet } from "../../data/native-profiles";
import type { ProfileId } from "@bosun/protocol";
import { imeComposing } from "../ime";
import { newThreadPicker } from "../../threadPicker";
import { threadTarget } from "../../projects/picker";
import type { Store } from "../../store";
import { createNewThreadState } from "../NewThread";
import type { MobileEnv } from "./env";
import { chosenMode, startModes } from "./newThreadModel";

export function createNewThreadSession(env: MobileEnv) {
  const s = env.store;
  const picker = env.picker;
  const state = createNewThreadState();
  const requestedMode = signal<PermissionMode | null>(null);
  const workspaceOverrides = signal<Record<string, NewThreadWorkspaceChoice>>({});

  const chosen = (): Project | null => {
    const c = picker?.choice();
    return c?.kind === "project" ? c.project : null;
  };
  const machine = () => chosen() ? s.machine(chosen()!.machineId) : null;
  const supportsWorktree = () => machine()?.worktreeWorkspace === true;
  const workspaceChoice = (): NewThreadWorkspaceChoice => {
    const project = chosen();
    if (!project || !supportsWorktree()) return "shared";
    return workspaceOverrides()[projectKey(project)] ?? defaultWorkspaceForProject(project, supportsWorktree());
  };
  const toggleWorkspace = () => {
    const project = chosen();
    if (!project || !supportsWorktree()) return;
    const key = projectKey(project);
    const next: NewThreadWorkspaceChoice = workspaceChoice() === "worktree" ? "shared" : "worktree";
    workspaceOverrides.update((cur) => ({ ...cur, [key]: next }));
  };
  const showWorktreeToggle = () => !!chosen() && supportsWorktree();
  // DSH is offered only where the machine's verified inventory advertises its execution profile; otherwise it says why.
  const catalogs = () => withProfileOffers(runtimeCatalogs(machine(), chosen()?.runtimes ?? [], s.discoveryPending()), machine())
    .map((c) => ({ ...c, disabled: c.disabled || !chosen()?.runtimes.includes(c.runtime) }));
  const remembered = (machineId: string) => state.models()[machineId] ?? s.modelChoices.machines()[machineId];
  const remember = (machineId: string, next: ModelChoice, explicitEffort?: boolean) => {
    const preference = newThreadPreference(next, remembered(machineId), explicitEffort);
    state.models.update((saved) => ({ ...saved, [machineId]: preference }));
    s.modelChoices.rememberMachine(machineId, preference);
  };
  /** What the machine can run, reconciled with what was remembered; null while no runtime is usable. */
  const selection = () => validChoice(catalogs(), remembered(chosen()?.machineId ?? ""));
  const choice = (): ModelChoice => selection() ?? { runtime: chosen()?.runtimes[0] ?? "Claude Code" };
  /** What the model sheet reads: the same picker state as an open thread's, with every runtime of the project listed. */
  const modelPicker = () => newThreadPicker({ catalogs: catalogs(), choice: choice(), machineName: machine()?.name ?? "目标机器",
    loading: modelCatalogLoading(machine(), s.discoveryPending()) });
  const select = (next: ModelChoice, explicitEffort?: boolean) => {
    const id = chosen()?.machineId;
    if (id) remember(id, next, explicitEffort);
  };

  const caps = () => s.permissionCaps(chosen()?.machineId ?? "", choice().runtime);
  const modes = () => startModes(caps());
  /** The mode the thread starts in; null when the machine advertises none (the page then says 需审批 and sends no mode). */
  const mode = () => chosenMode(caps(), requestedMode());
  const modeLabel = () => mode() ? MODE_LABEL[mode()!] : "需审批";

  const waitingUploadSend = signal<{ text: string; onStarted?: (id: string) => void } | null>(null);
  const hasPayload = () => !!state.draft().trim() || s.newThreadAttachments().length > 0;
  const uploadsBlocked = () => s.failedNewThreadUploads() > 0;
  const ready = () => s.canStartThread() && s.connection() === "connected" && !!machine() && !!chosen() && !!selection() && hasPayload() && !uploadsBlocked();

  /** The DSH consent shown before a creation is signed with the profile, and what it was opened for: a change closes it. */
  const consent = signal<{ key: string; profile: ProfileId; sheet: ProfileConsentSheet } | null>(null);
  const consentKey = () => JSON.stringify([machine()?.id ?? "", chosen() ? projectKey(chosen()!) : null, choice().runtime]);
  effect(() => { const open = consent(); if (open && open.key !== consentKey()) untracked(() => consent.set(null)); });

  const dispatchNow = (profile?: ProfileId): { id: string; done: Promise<void> } | null => {
    const project = chosen();
    if (!ready() || s.newThreadUploadsOpen() || !project || !picker) return null;
    const target = threadTarget(picker.choice()!);
    const selected = choice();
    const runtimeId = Object.entries(runtimeNames).find(([, label]) => label === selected.runtime)?.[0];
    if (!target.machine || !runtimeId) return null;
    // A runtime that runs only under a profile is created only after the person confirmed the consent sheet, every time.
    const offer = profileOffer(machine()!, runtimeId);
    if (offer && (!offer.offered || offer.profile !== profile)) {
      if (offer.offered) consent.set({ key: consentKey(), profile: offer.profile,
        sheet: consentSheet(offer.profile, machine()!.name, { kind: "create", project: picker.displayName(project) },
          machineRelaysQuestions(machine()!, offer.profile)) });
      return null;
    }
    const text = state.draft().trim();
    const picked = mode();
    const projectPart = target.project !== null
      ? { projectId: target.project, ...(supportsWorktree() && workspaceChoice() === "worktree" && { workspace: "worktree" as const }) }
      : { projectId: null };
    const input: NewThread = {
      machineId: target.machine, runtime: runtimeId, ...projectPart, ...(profile !== undefined && { profile }),
      ...(selected.model && { model: selected.model }),
      ...(selected.effort !== undefined && { effort: selected.effort }),
      ...(selected.fast !== undefined && { fast: selected.fast }),
      // Only a mode the machine advertises, and never wider than the default: permissions only narrow.
      ...(picked && { mode: picked }),
    };
    remember(target.machine, selected);
    const attached = s.newThreadAttachments();
    const snapshot = attached.length > 0 ? [...attached] : undefined;
    const started = s.startProjectThread(input, text, {
      machineId: target.machine, runtime: selected.runtime, project: picker.displayName(project), path: project.path ?? "",
      branch: project.branch ?? "", model: selected.model ?? "默认模型", mode: modeLabel(),
    }, snapshot);
    const done = started.then(() => {}, () => {});
    const id = s.selectedId();
    if (!id) return null;
    state.draft.set("");
    if (snapshot) s.clearNewThreadAttachments({ keepLocal: true });
    requestedMode.set(null);
    return { id, done };
  };

  const settleWaitingUpload = (): { id: string; done: Promise<void> } | null => {
    const held = waitingUploadSend();
    const currentDraft = state.draft().trim();
    const currentAttachments = s.newThreadAttachments();
    if (!held) return null;
    if (s.failedNewThreadUploads() > 0 || currentAttachments.length === 0 || currentDraft !== held.text) {
      waitingUploadSend.set(null);
      return null;
    }
    if (!s.newThreadUploadsOpen() && ready()) {
      waitingUploadSend.set(null);
      const started = untracked(dispatchNow);
      if (started) held.onStarted?.(started.id);
      return started;
    }
    return null;
  };

  effect(() => {
    void state.draft();
    void s.newThreadAttachments();
    void s.failedNewThreadUploads();
    void s.newThreadUploadsOpen();
    void ready();
    settleWaitingUpload();
  });

  /** Starts the thread and returns the id the thread page opens on, or null when nothing can be sent (or while waiting on uploads).
   * The store opens the thread before its first await and shows the message as pending there; delivery, queueing and failure belong to that page. */
  const submit = (onStarted?: (id: string) => void): { id: string; done: Promise<void> } | null => {
    if (!ready()) return null;
    if (s.newThreadUploadsOpen()) {
      waitingUploadSend.set({ text: state.draft().trim(), onStarted });
      return null;
    }
    return dispatchNow();
  };

  /** 使用 DSH on the consent sheet: signs the creation with the profile, only for the project, machine and runtime it was opened for. */
  const confirmConsent = (): { id: string; done: Promise<void> } | null => {
    const open = consent();
    if (!open || imeComposing() || open.key !== consentKey()) return null;
    consent.set(null);
    return dispatchNow(open.profile);
  };

  return { state, chosen, machine, catalogs, selection, choice, modelPicker, select, caps, modes, mode, modeLabel, requestedMode, workspaceChoice, toggleWorkspace, showWorktreeToggle, ready, waitingUploadSend, settleWaitingUpload, submit,
    consent, confirmConsent };
}
export type NewThreadSession = ReturnType<typeof createNewThreadSession>;

const sessions = new WeakMap<Store, NewThreadSession>();
/** One session per window: the page and both sheets read the same one. */
export function newThreadSession(env: MobileEnv): NewThreadSession {
  let session = sessions.get(env.store);
  if (!session) {
    session = createNewThreadSession(env);
    sessions.set(env.store, session);
  }
  return session;
}
