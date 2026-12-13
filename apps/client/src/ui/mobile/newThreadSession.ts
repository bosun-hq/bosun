// The state one new-thread composition shares between its page and its sheets (the model sheet is a route-level sheet and
// cannot see the page's locals). It composes the desktop's pieces: the project picker's choice, `runtimeCatalogs` /
// `validChoice` for what the machine can run, `newThreadPreference` for what is remembered, and `store.startProjectThread`
// for the first message, so the iPhone and the desktop start a thread the same way.
import { cleanup, effect, signal, untracked } from "nsh";
import type { NewThread } from "../../commands/types";
import { createComposerPaste } from "../../data/composer-paste";
import type { NewThreadWorkspaceChoice } from "../../data/new-thread-workspace";
import { MODE_LABEL, type PermissionMode } from "../../data/permissions";
import { projectKey, type Project } from "../../data/projects";
import { runtimeNames } from "../../data/runtime-labels";
import { DEFAULT_RUNTIME, LOGIN_PROBE_RUNTIME } from "../../data/runtime-registry";
import { codexProbeFailed, installedRuntimes, modelCatalogLoading, newThreadPreference, runtimeCatalogs, validChoice, type ModelChoice } from "../../models";
import { consentSheet, machineRelaysQuestions, profileOffer, type ProfileConsentSheet } from "../../data/native-profiles";
import type { ProfileId } from "@bosun/protocol";
import { imeComposing } from "../ime";
import { newThreadPicker } from "../../threadPicker";
import { threadTarget } from "../../projects/picker";
import { advertisesScratch, SCRATCH_LABEL } from "../../projects/scratch";
import { createWorkspaceChoice } from "../newThreadWorkspace";
import { newThreadDestination, newThreadUploadKey } from "../newThreadUpload";
import type { Store } from "../../store";
import { createNewThreadState } from "../NewThread";
import type { MobileEnv } from "./env";
import { chosenMode, startModes } from "./newThreadModel";

export function createNewThreadSession(env: MobileEnv) {
  const s = env.store;
  const picker = env.picker;
  const state = createNewThreadState();
  const requestedMode = signal<PermissionMode | null>(null);
  /** 新工作树 · 主目录 · 临时对话 over the picker's choice, as on the desktop (ui/newThreadWorkspace). */
  const workspace = createWorkspaceChoice(s, () => picker);

  /** The project the thread would run in: none while 临时对话 is chosen, even when the picker still names one. */
  const chosen = (): Project | null => {
    const c = picker?.choice();
    return c?.kind === "project" && !workspace.scratch() ? c.project : null;
  };
  /** The picker's project, whatever the workspace: the page's headline and the 工作区 sheet's return target. */
  const pickedProject = (): Project | null => workspace.returnProject();
  const machine = () => workspace.machine();
  /** 临时对话 on a machine that still advertises scratch threads. */
  const scratchPlaced = () => workspace.scratch() && advertisesScratch(machine());
  const runtimes = () => chosen()?.runtimes ?? (scratchPlaced() && machine() ? installedRuntimes(machine()!) : []);
  const catalogs = () => runtimeCatalogs(machine(), runtimes(), s.discoveryPending());
  const remembered = (machineId: string) => state.models()[machineId] ?? s.modelChoices.machines()[machineId];
  const remember = (machineId: string, next: ModelChoice, explicitEffort?: boolean) => {
    const preference = newThreadPreference(next, remembered(machineId), explicitEffort);
    state.models.update((saved) => ({ ...saved, [machineId]: preference }));
    s.modelChoices.rememberMachine(machineId, preference);
  };
  const needsProbe = () => codexProbeFailed(machine());
  const preference = () => remembered(machine()?.id ?? "");
  // A draft can also be using the machine's default Codex without a saved model.
  const lastDefaultCodex = signal<string | null>(null);
  effect(() => {
    if (needsProbe()) return;
    lastDefaultCodex.set(validChoice(catalogs())?.runtime === LOGIN_PROBE_RUNTIME.label ? machine()?.id ?? null : null);
  });
  /** Never route a Codex draft to the first remaining runtime on a failed probe. */
  const selection = () => {
    const saved = preference();
    if (needsProbe() && (saved ? saved.runtime === LOGIN_PROBE_RUNTIME.label : lastDefaultCodex() === machine()?.id)) return null;
    return validChoice(catalogs(), saved);
  };
  const choice = (): ModelChoice => selection() ?? { runtime: needsProbe() ? LOGIN_PROBE_RUNTIME.label : runtimes()[0] ?? DEFAULT_RUNTIME };
  /** What the model sheet reads: the same picker state as an open thread's, with every runtime of the project listed. */
  const modelPicker = () => {
    const model = newThreadPicker({ catalogs: catalogs(), choice: choice(), machineName: machine()?.name ?? "目标机器",
      loading: modelCatalogLoading(machine(), s.discoveryPending()) });
    // Even a single remaining runtime may be selected explicitly while Codex is unavailable.
    return needsProbe() && !selection() ? { ...model, runtimeSwitch: true } : model;
  };
  const select = (next: ModelChoice, explicitEffort?: boolean) => {
    const id = machine()?.id;
    if (id) remember(id, next, explicitEffort);
  };

  const caps = () => s.permissionCaps(machine()?.id ?? "", choice().runtime);
  const modes = () => startModes(caps());
  /** The mode the thread starts in; null when the machine advertises none (the page then says 需审批 and sends no mode). */
  const mode = () => chosenMode(caps(), requestedMode());
  const modeLabel = () => mode() ? MODE_LABEL[mode()!] : "需审批";

  const destination = () => newThreadDestination(picker?.choice() ?? null, workspace);
  let clipboard: ReturnType<typeof createComposerPaste> | undefined;
  const uploadKey = () => newThreadUploadKey({
    machine: machine(), destination: destination(), selected: selection(), mode: mode(),
    attachments: s.newThreadAttachments(),
  });
  const waitingUploadSend = signal<{ text: string; key: string; onStarted?: (id: string) => void } | null>(null);
  const hasPayload = () => !!state.draft().trim() || s.newThreadAttachments().length > 0;
  const uploadsBlocked = () => s.failedNewThreadUploads() > 0;
  /** Where the thread goes can be sent: a project, or 临时对话 on a machine that advertises it. */
  const placed = () => !!chosen() || scratchPlaced();
  const ready = () => !clipboard?.pending() && s.canStartThread() && s.connection() === "connected"
    && !!machine() && placed() && !!selection() && hasPayload() && !uploadsBlocked() && workspace.complete();

  /** The DSH consent shown before a creation is signed with the profile, and what it was opened for: a change closes it. */
  const consent = signal<{ key: string; profile: ProfileId; sheet: ProfileConsentSheet } | null>(null);
  const consentKey = () => JSON.stringify([machine()?.id ?? "", chosen() ? projectKey(chosen()!) : null, workspace.current(), choice().runtime]);
  effect(() => { const open = consent(); if (open && open.key !== consentKey()) untracked(() => consent.set(null)); });

  const dispatchNow = (profile?: ProfileId): { id: string; done: Promise<void> } | null => {
    const project = chosen();
    const scratch = scratchPlaced();
    if (!ready() || s.newThreadUploadsOpen() || (!project && !scratch) || !picker) return null;
    const target = scratch ? { machine: machine()?.id ?? null, project: null } : threadTarget(picker.choice()!);
    const selected = choice();
    const runtimeId = Object.entries(runtimeNames).find(([, label]) => label === selected.runtime)?.[0];
    if (!target.machine || !runtimeId) return null;
    // A runtime that runs only under a profile is created only after the person confirmed the consent sheet, every time.
    const offer = profileOffer(machine()!, runtimeId);
    if (offer && (!offer.offered || offer.profile !== profile)) {
      if (offer.offered) consent.set({ key: consentKey(), profile: offer.profile,
        sheet: consentSheet(offer.profile, machine()!.name, project ? { kind: "create", project: picker.displayName(project) } : { kind: "scratch" },
          machineRelaysQuestions(machine()!, offer.profile)) });
      return null;
    }
    const text = state.draft().trim();
    const picked = mode();
    const projectPart = scratch ? { projectId: null } : workspace.projectFields();
    if (!projectPart) return null;
    const input: NewThread = {
      machineId: target.machine, runtime: runtimeId, ...projectPart, ...(profile !== undefined && { profile }),
      ...(selected.model && { model: selected.model }),
      ...(selected.effort !== undefined && { effort: selected.effort }),
      ...(selected.fast !== undefined && { fast: selected.fast }),
      // Only a mode the machine advertises, and never wider than the default: permissions only narrow.
      ...(picked && { mode: picked }),
    };
    remember(target.machine, selected);
    // What was created is remembered for its project; a toggle never is.
    workspace.remember(workspace.current() ?? "shared");
    const attached = s.newThreadAttachments();
    const snapshot = attached.length > 0 ? [...attached] : undefined;
    const started = s.startProjectThread(input, text, {
      machineId: target.machine, runtime: selected.runtime, project: project ? picker.displayName(project) : SCRATCH_LABEL,
      ...(!project && { scratch: true as const }), path: project?.path ?? "",
      branch: project?.branch ?? "", model: selected.model ?? "默认模型", mode: modeLabel(),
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
    if (!held) return null;
    if (clipboard?.pending() || uploadsBlocked() || state.draft().trim() !== held.text || held.key !== uploadKey()) {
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

  // The window keeps its draft across navigation. A pending clipboard read
  // and the callback that replaces the page belong only to this visit.
  const bindPage = () => {
    if (clipboard) return;
    clipboard = createComposerPaste(s, { draft: state.draft, machine: () => machine()?.id, identity: destination });
    effect(() => { settleWaitingUpload(); });
    cleanup(() => {
      waitingUploadSend.set(null);
      clipboard = undefined;
    });
  };
  bindPage();

  /** Starts the thread and returns the id the thread page opens on, or null when nothing can be sent (or while waiting on uploads).
   * The store opens the thread before its first await and shows the message as pending there; delivery, queueing and failure belong to that page. */
  const submit = (onStarted?: (id: string) => void): { id: string; done: Promise<void> } | null => {
    if (!ready()) return null;
    if (s.newThreadUploadsOpen()) {
      waitingUploadSend.set({ text: state.draft().trim(), key: uploadKey(), onStarted });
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

  return { state, chosen, pickedProject, machine, catalogs, selection, choice, modelPicker, needsProbe, select, caps, modes, mode, modeLabel, requestedMode,
    workspace, workspaceChoice: (): NewThreadWorkspaceChoice | null => workspace.current(),
    setWorkspace: (next: NewThreadWorkspaceChoice) => workspace.set(next), placed, ready, waitingUploadSend, settleWaitingUpload, submit,
    bindPage, get paste() { return clipboard?.paste; }, consent, confirmConsent };
}
export type NewThreadSession = ReturnType<typeof createNewThreadSession>;

const sessions = new WeakMap<Store, NewThreadSession>();
/** One session per window: the page and both sheets read the same one. */
export function newThreadSession(env: MobileEnv): NewThreadSession {
  let session = sessions.get(env.store);
  if (!session) {
    session = createNewThreadSession(env);
    sessions.set(env.store, session);
  } else session.bindPage();
  return session;
}
