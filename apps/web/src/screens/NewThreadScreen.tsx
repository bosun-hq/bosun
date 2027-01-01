import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Link2 } from "lucide-react";
import {
  isReachable,
  currentMachines,
  projectHomesOf,
  choiceProblem,
  choiceProblemText,
  defaultMachine,
  isMachineOffline,
  lastMachineOf,
  projectRemote,
  runtimeCatalogs,
  modeCeiling,
  startingMode,
  todoTitle,
  type BosunDataSource,
  type DraftTarget,
  type Machine,
  type ModelChoice,
  type PendingAttachment,
  type PermissionMode,
  type ProjectHome,
  type ThreadId,
  runsUnderProfile,
  runtimeMeta,
  signedOutRuntime,
  signInHint,
} from "@bosun/client-core";
import { AddRepositoryDialog, canAddRepository, canCloneOn } from "../components/AddRepositoryDialog.tsx";
import { keepFirstMessage, SendingBubble } from "../components/SendingMessages.tsx";
import { ThinkingLine } from "../components/ToolCalls.tsx";
import { MobileComposer, type UnsentDraft } from "../components/MobileComposer.tsx";
import { Icon } from "../components/Icon.tsx";
import { Button } from "../components/kit.tsx";
import { useNewThreadWorkspace, WorkspacePill, WorkspaceSegments } from "../components/NewThreadWorkspace.tsx";
import { ProjectPicker } from "../components/ProjectPicker.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { linkableThreads, LinkThreadsDialog } from "../components/ThreadLinks.tsx";
import { lastModel, rememberModel, startingModel } from "../state/last-model.ts";
import { usePreferences } from "../state/preferences.tsx";
import { machinesInUse, useMachineRoster } from "../state/machine-roster.ts";
import { AnswerSkeleton, ComposerSkeleton } from "../components/Loading.tsx";

/** The first line of what the user asked for names the Thread. */
export function threadTitle(text: string, attachments: readonly PendingAttachment[] = []): string {
  const line = text.trim().split("\n")[0]!.trim() || attachments[0]?.name || "新线程";
  return [...line].slice(0, 48).join("");
}

/** What was written for a thread that exists now, but did not get it. */
export interface UnsentStart {
  threadId: ThreadId;
  text: string;
  attachments: PendingAttachment[];
  message?: string;
  /** The person has gone somewhere else since. */
  late?: boolean;
}

/** Reads an error of `createThread`: the thread can be there although its first message or a file failed. */
export function unsentStart(err: unknown, text: string, attachments: PendingAttachment[] = []): UnsentStart | null {
  const threadId = (err as { threadId?: unknown } | null)?.threadId;
  if (typeof threadId !== "string" || !threadId) return null;
  const message = err instanceof Error && err.message ? err.message : "线程已经建好，但第一条消息没有发送成功。内容还在输入框里，可以重新发送。";
  return { threadId, text, attachments, message };
}

/** Where a draft will go. It stays there until the user picks something else. */
type Destination = Pick<DraftTarget, "machineId" | "machineName" | "projectId" | "projectName" | "projectOn" | "scratch">;

/** The project of a destination, if it has one. */
const projectOf = (to: Destination | null) => (to?.projectId
  ? { projectId: to.projectId, ...(to.projectName && { projectName: to.projectName }), ...(to.projectOn && { projectOn: to.projectOn }) }
  : undefined);

/** Stands for a machine that is not in the list, so that nothing takes its place. */
const absentMachine = ({ machineId, machineName }: Destination): Machine =>
  ({ id: machineId, name: machineName, os: "macOS", online: false, lastSeen: "", runtimes: [], projects: [] });

/**
 * Unified NewThread screen matching original `apps/client/src/ui/NewThread.tsx` (desktop centered
 * 600px composer with project/machine & workspace rail directly beneath) and
 * `apps/client/src/ui/mobile/NewThreadScreen.tsx` (compact mobile layout with non-overlapping bottom composer).
 */
export function NewThreadScreen({
  source,
  project,
  home,
  startIn,
  startOn,
  tabs,
  desktop = false,
  draft,
  onDraftChange,
  onRestoreDraft,
  attachments,
  onAttachmentsChange,
  target,
  onTargetChange,
  focusRequest = 0,
  onPlace,
  onBack,
  onCreateState,
  onCreated,
  onCreatedLate,
  otherDrafts = [],
  onCreatedUnsent,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  /** Starts the main chat of this project instead of a separate session. */
  project?: ProjectHome;
  /** Opens the new session as a Thread of this project. */
  home?: ProjectHome;
  /** The project that is selected first. The user can pick another one. */
  startIn?: ProjectHome;
  /** The machine that is selected first, instead of the one used last. */
  startOn?: string;
  tabs?: React.ReactNode;
  desktop?: boolean;
  draft?: string;
  onDraftChange?: (next: React.SetStateAction<string>) => void;
  /** Takes back what could not be sent, with what it was meant for. */
  onRestoreDraft?: (unsent: UnsentDraft & { target: DraftTarget | undefined }) => void;
  /** Drafts for other places, which this page does not show. */
  otherDrafts?: readonly { key: string; label: string; onOpen: () => void }[];
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  /** What the draft was meant for when this page was last open. */
  target?: DraftTarget | undefined;
  onTargetChange?: (next: DraftTarget | undefined) => void;
  focusRequest?: number;
  /** The project that the thread will start in, for the bar above the page. */
  onPlace?: (project: string | null) => void;
  onBack: () => void;
  onCreateState?: (state: "creating" | "failed" | "done") => void;
  onCreated: (threadId: ThreadId) => void;
  /** The thread is there, but the person has left this page meanwhile. */
  onCreatedLate?: (threadId: ThreadId, title: string) => void;
  /** The thread is there, but what was written for it is not. */
  onCreatedUnsent?: (unsent: UnsentStart) => void;
  onOpenMachineSettings: (machineId?: string, page?: "machines" | "runtimes") => void;
  onOpenConnectMachine?: () => void;
}) {
  const allMachines = source.machines();
  const { active: usedMachines, inactiveOf } = useMachineRoster(source);
  const allThreads = source.threads();
  const reinstalled = [...currentMachines(source)].join();
  const allHomes = useMemo(() => projectHomesOf(source), [source, allMachines, allThreads, reinstalled]);
  const homes = allHomes.list;
  const [pickedKey, setPickedKey] = useState(startIn?.key);
  // Follows the project over all machines, so that one without its repository can offer to clone it.
  const picked = project || home ? undefined : homes.find(h => h.key === pickedKey);
  const homeOf = (machineId: string | undefined, id: string | undefined) =>
    homes.find(h => h.members.some(x => x.machineId === machineId && x.projectId === id));
  const scope = project ?? home ?? picked;
  const members = useMemo(() => scope?.members ?? [], [scope]);
  const machines = useMemo(
    () =>
      // A project without a directory runs anywhere.
      members.length === 0
        ? usedMachines
        : usedMachines.map(m => ({
            ...m,
            projects: m.projects.filter(p => members.some(x => x.machineId === m.id && x.projectId === p.id)),
          })),
    [usedMachines, members],
  );
  const chatId = scope?.chat?.id;
  const lastUsed = useMemo(() => {
    const threads = source.threads();
    const own = new Set(
      threads
        .filter(
          t =>
            (chatId && (t.id === chatId || t.homeThreadId === chatId)) ||
            members.some(x => x.machineId === t.location.machineId && x.projectId === t.location.projectId),
        )
        .map(t => t.id),
    );
    return lastMachineOf(threads, id => own.has(id));
  }, [source, source.threads(), chatId, members]);
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(startOn ?? null);
  /** Picked by hand on this page. Nothing takes its place when it goes away. */
  const [pickedMachine, setPickedMachine] = useState<Destination | null>(null);
  const [kept, setKept] = useState<Destination | null>(null);
  /** The page has placed a draft itself, so what an earlier visit left no longer counts. */
  const [placed, setPlaced] = useState(false);
  const meant = kept ?? pickedMachine;
  const machineGone = Boolean(meant && !machines.some(m => m.id === meant.machineId));
  const activeMachine = useMemo(() => {
    if (meant) {
      const old = allMachines.find(m => m.id === meant.machineId);
      return machines.find(m => m.id === meant.machineId) ?? (old ? { ...old, online: false } : absentMachine(meant));
    }
    if (selectedMachineId) {
      const explicit = machines.find(m => m.id === selectedMachineId);
      if (explicit) return explicit;
    }
    return defaultMachine(members, machines, lastUsed) ?? null;
  }, [allMachines, machines, members, lastUsed, selectedMachineId, meant]);
  /** The project this page was last on, for when it goes away. */
  const lastPicked = useRef<{ home: ProjectHome; machine: Machine }>(undefined);
  if (picked && activeMachine) lastPicked.current = { home: picked, machine: activeMachine };
  else if (!project && !home) {
    const before = pickedKey ? lastPicked.current : undefined;
    const wanted = meant?.projectOn ? [{ machineId: meant.projectOn, projectId: meant.projectId! }] : before?.home.members ?? [];
    const again = homes.find(h => h.members.some(x => wanted.some(w => w.machineId === x.machineId && w.projectId === x.projectId)));
    if (again) setPickedKey(again.key);
    else if (before && wanted.length > 0) {
      // Nothing takes its place, also when nothing is written yet.
      const { id: machineId, name: machineName } = before.machine;
      const own = wanted.find(w => w.machineId === machineId);
      setPickedKey(undefined);
      if (!meant?.projectId) {
        const lost = own ?? wanted[0]!;
        setPickedMachine({ machineId, machineName, projectId: lost.projectId, projectName: before.home.name, ...(!own && { projectOn: lost.machineId }) });
      }
    }
  }
  const [projectId, setProjectId] = useState<string>(activeMachine?.projects[0]?.id ?? "");
  /** Nothing to pick: a machine without a repository starts a session outside of one. */
  const noRepository = Boolean(members.length === 0 && activeMachine && activeMachine.projects.length === 0 && !meant?.projectId);
  const { defaultMode } = usePreferences();
  const [pickedMode, setPermissionMode] = useState<PermissionMode>();
  /** What the draft was written for when this page was last open. */
  const [restored, setRestored] = useState<DraftTarget>();
  const askedMode = pickedMode ?? restored?.permissionMode;
  const permissionMode = askedMode ?? defaultMode;

  const catalogs = useMemo(() => runtimeCatalogs(activeMachine), [activeMachine]);
  const [customChoice, setCustomChoice] = useState<ModelChoice | null>(null);
  /** What the draft was started for without a pick. */
  const [pinnedChoice, setPinnedChoice] = useState<ModelChoice | null>(null);
  const effectiveChoice = useMemo<ModelChoice | null>(() => {
    // Another agent only takes its place when the person says so.
    if (customChoice ?? pinnedChoice) return customChoice ?? pinnedChoice;
    const wanted = lastModel();
    const signedOut = signedOutRuntime(activeMachine, wanted?.runtimeId);
    if (signedOut) {
      const { id } = signedOut;
      return { runtimeId: id, runtime: runtimeMeta(id).label, ...(wanted?.model ? { model: wanted.model } : {}) };
    }
    return startingModel(catalogs, activeMachine);
  }, [customChoice, pinnedChoice, catalogs, activeMachine]);
  const signedOut = signedOutRuntime(activeMachine, effectiveChoice?.runtimeId);
  const problem = activeMachine && effectiveChoice ? choiceProblem(activeMachine, effectiveChoice) : null;
  const written = Boolean(draft?.trim() || (attachments && attachments.length > 0));
  const pickMachine = (id: string, wanted?: Pick<Destination, "projectId" | "projectName" | "projectOn">) => {
    setSelectedMachineId(id);
    const next = allMachines.find(m => m.id === id);
    setPickedMachine({ machineId: id, machineName: next?.name ?? id, ...wanted });
    // Nothing is written yet, so an agent that the new machine lacks gives way to one it has.
    if (!written && next && customChoice && choiceProblem(next, customChoice)) setCustomChoice(null);
  };
  /** Another place was picked: the folder of the old one no longer counts, its model and permission do. */
  const leaveRestored = (keepsWorkspace: boolean) =>
    setRestored(prev => {
      if (!prev || keepsWorkspace) return prev;
      const { workspace: _workspace, base: _base, worktree: _worktree, ...rest } = prev;
      return rest;
    });
  const pickModel = (choice: ModelChoice) => {
    setCustomChoice(choice);
    rememberModel(choice);
  };

  const [machineSheetOpen, setMachineSheetOpen] = useState(false);
  const scratchOffered = !project && Boolean(activeMachine?.supportsScratch);
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  /** The machine that a repository is added on, or `null` for the dialog to pick one. */
  const [adding, setAdding] = useState<{ machineId?: string; repository?: string } | null>(null);
  const [linksOpen, setLinksOpen] = useState(false);
  const [pickedLinks, setPickedLinks] = useState<readonly ThreadId[]>([]);

  const connection = source.connection();
  const hasMachines = machines.length > 0 && activeMachine !== null;
  const zeroMachineLabel =
    connection === "connecting" || connection === "reconnecting"
      ? "正在同步机器…"
      : connection === "offline" || connection === "needs_recovery"
        ? "中继离线 · 连接机器"
        : "连接机器";
  const hasProjects = Boolean(activeMachine && activeMachine.projects.length > 0);
  // Only a page that nobody chose a project on starts with the first one.
  const activeProject = meant?.projectId && !meant.projectOn
    ? activeMachine?.projects.find(p => p.id === meant.projectId)
    : meant?.projectOn && members.length === 0
      ? undefined
      : (activeMachine?.projects.find(p => p.id === projectId) ?? activeMachine?.projects[0]);
  const workspace = useNewThreadWorkspace({
    source,
    machine: activeMachine,
    project: activeProject,
    only: noRepository ? "scratch" : project ? "main" : undefined,
    startsScratch: Boolean(kept?.scratch || scope?.members.length === 0),
    restored,
  });
  const scratch = workspace.current === "scratch";
  const missingRepository = Boolean(activeMachine && members.length > 0 && !hasProjects && !scratch);
  const projectGone = Boolean(meant?.projectId && !activeProject && !scratch && !missingRepository);
  // Its files were on a machine that is gone. Somewhere else it goes on only when the person says where.
  const lastPlace = scope && members.length === 0 ? scope.chat?.location : undefined;
  const folderGone = Boolean(
    lastPlace && lastPlace.workspaceMode !== "scratch" && !workspace.picked && !allMachines.some(m => m.id === lastPlace.machineId),
  );
  // Machines go away and lists change while the user writes. The draft must not end up in another repository.
  /** The box is empty while its text is sent. If that fails, the text comes back and is still meant for the same. */
  const [sent, setSent] = useState(false);
  if (written && target && !placed) {
    setPlaced(true);
    const { machineId, machineName, projectId, projectName, projectOn, scratch, choice } = target;
    setRestored(target);
    if (choice) setPinnedChoice(choice);
    // The page may have opened for another project than the one that was picked on it.
    if (projectId && !scratch && target.workspace !== "scratch" && (projectOn || pickedKey)) setPickedKey(homeOf(projectOn ?? machineId, projectId)?.key);
    setKept({ machineId, machineName, ...(projectId && { projectId }), ...(projectName && { projectName }), ...(projectOn && { projectOn }), ...(scratch && { scratch }) });
  } else if (written) {
    if (sent) setSent(false);
    if (!pinnedChoice && !customChoice && effectiveChoice) setPinnedChoice(effectiveChoice);
    if (activeMachine && (!kept || ((!kept.projectId || kept.projectOn) && !kept.scratch && activeProject))) {
      setPlaced(true);
      setKept({
        machineId: activeMachine.id,
        machineName: activeMachine.name,
        ...(activeProject
          ? { projectId: activeProject.id, projectName: activeProject.name }
          : picked && missingRepository
            ? { projectId: members[0]!.projectId, projectName: picked.name, projectOn: members[0]!.machineId }
            : projectOf(pickedMachine) ?? (noRepository ? { scratch: true } : {})),
      });
    }
  } else if (!sent) {
    if (kept) setKept(null);
    if (pinnedChoice) setPinnedChoice(null);
    if (restored) setRestored(undefined);
  }
  /** While it is sent, the box is empty and the text still belongs here. */
  const draftTarget: DraftTarget | undefined = kept
    ? {
        ...kept,
        ...(effectiveChoice ? { choice: effectiveChoice } : {}),
        ...(askedMode ? { permissionMode: askedMode } : {}),
        ...(workspace.target.workspace === "scratch" || (kept.projectId && !kept.projectOn) ? workspace.target : {}),
      }
    : undefined;
  const reported = JSON.stringify((written && draftTarget) || null);
  useEffect(() => {
    onTargetChange?.((JSON.parse(reported) as DraftTarget | null) ?? undefined);
    // The callback is a new one on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reported]);
  // Never silently downgrade a project workspace request to scratch; require an explicit project or explicit scratch opt-in.
  const hasTarget = Boolean(activeMachine && (scratch || activeProject));
  const ownHome = home ?? (picked && picked.members.length === 0 ? picked : undefined)
    ?? (scratch || project ? undefined : picked ?? homeOf(activeMachine?.id, activeProject?.id));
  const inProject = Boolean(ownHome?.chat && activeMachine?.supportsProjectContext);
  const linkable = inProject && activeMachine?.supportsThreadLinks ? linkableThreads(source, allHomes, ownHome) : [];
  // Another project can be picked after them.
  const links = pickedLinks.filter(id => linkable.some(t => t.id === id));
  const chatUnsupported = Boolean(project && activeMachine && !activeMachine.supportsProjectChat);
  const machineOffline = isMachineOffline(activeMachine ?? undefined, connection === "connected");
  const presenceUnknown = Boolean(connection === "connected" && activeMachine?.presenceUnknown);
  const activeRuntimeId = effectiveChoice?.runtimeId ?? "claude";
  const isNativeProfileRuntime = runsUnderProfile(effectiveChoice?.runtimeId);
  const machineCap = modeCeiling(activeMachine, activeRuntimeId);
  const effectivePermissionMode = startingMode(activeMachine, activeRuntimeId, permissionMode);
  // An agent with a profile cannot be kept to reading. A draft that asked for that does not get more without a word.
  const modeWidened = askedMode === "read_only" && effectivePermissionMode !== "read_only";
  const canStart = Boolean(activeMachine && effectiveChoice && hasTarget && workspace.complete && !chatUnsupported && !machineOffline && !presenceUnknown && !machineGone && !folderGone && !problem && !modeWidened);
  const remote = projectRemote(members, allMachines);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [starting, setStarting] = useState<{ text: string; files: readonly PendingAttachment[] } | null>(null);
  /** What the new thread is created with, whatever it is asked to do. */
  const threadInput = (title: string) => ({
    machineId: activeMachine!.id,
    ...(!scratch && activeProject ? { projectId: activeProject.id } : {}),
    ...workspace.fields(),
    runtimeId: effectiveChoice!.runtimeId,
    ...(effectiveChoice!.model ? { model: effectiveChoice!.model } : {}),
    ...(effectiveChoice!.effort ? { effort: effectiveChoice!.effort } : {}),
    ...(effectiveChoice!.fast !== undefined ? { fast: effectiveChoice!.fast } : {}),
    permissionMode: effectivePermissionMode,
    ...(project ? { role: "project" as const, title: project.name } : {}),
    ...(inProject ? { home: ownHome!.chat!.id, title } : {}),
    ...(links.length > 0 ? { links } : {}),
  });
  /** Nothing is created for another machine, agent or model than the ones on the page. The list can be newer than the page. */
  const checkTarget = () => {
    const machine = machinesInUse(source).find(m => m.id === activeMachine?.id);
    const now = machine && effectiveChoice ? choiceProblem(machine, effectiveChoice) : null;
    if (canStart && machine && !now && !isMachineOffline(machine, source.connection() === "connected")) return;
    throw new Error(now && now !== "signed_out"
      ? choiceProblemText(now, effectiveChoice!, machine!.name)
      : machineNote ?? "所选的机器或智能体刚刚变了，请看一下再发送。");
  };
  const handleCreate = async (text: string, attachments: PendingAttachment[]) => {
    setSent(true);
    checkTarget();
    onCreateState?.("creating");
    setStarting({ text, files: attachments });
    rememberModel(effectiveChoice!);
    workspace.remember();
    const id = await source.createThread({ ...threadInput(threadTitle(text, attachments)), text, attachments }).catch((err: unknown) => {
      setStarting(null);
      const unsent = onCreatedUnsent ? unsentStart(err, text, attachments) : null;
      if (!unsent) {
        onCreateState?.("failed");
        throw err;
      }
      onCreateState?.("done");
      onCreatedUnsent!(mounted.current ? unsent : { ...unsent, late: true });
      return null;
    });
    if (id === null) return;
    keepFirstMessage(id, text, attachments);
    onCreateState?.("done");
    if (mounted.current || !onCreatedLate) onCreated(id);
    else onCreatedLate(id, threadTitle(text, attachments));
  };

  /** Creates the thread without a first message. The text waits in its composer. */
  const saveTodo = async (text: string) => {
    checkTarget();
    const title = todoTitle(text);
    rememberModel(effectiveChoice!);
    workspace.remember();
    const id = await source.createThread({ ...threadInput(title), text: "" }).catch((err: unknown) => {
      const created = unsentStart(err, text);
      if (!created) throw new Error("待做任务没有保存成功，请重试。");
      return created.threadId;
    });
    const marked = await Promise.all([source.setThreadTitle?.(id, title), source.setThreadWorkStatus!(id, "todo")]).then(() => true, () => false);
    // After the person left, the box may hold something else.
    onDraftChange?.(mounted.current ? "" : cur => cur.trim() === text ? "" : cur);
    onCreatedUnsent!({ threadId: id, text, attachments: [], ...(mounted.current ? {} : { late: true }), ...(marked ? {} : { message: "线程已创建，部分任务信息未同步。请检查标题和待做状态。" }) });
  };

  const desktopTitle = project
    ? `想在 ${project.name} 里推进什么？`
    : ownHome || (!scratch && activeProject)
      ? `要在 ${ownHome?.name ?? activeProject!.name} 里做什么？`
      : "想做什么？";

  const projectName = activeProject?.name ?? (projectGone ? meant?.projectName : missingRepository ? scope?.name : undefined);

  const place = scratch ? null : projectName ?? null;
  useEffect(() => onPlace?.(place), [onPlace, place]);

  const canAdd = Boolean(
    activeMachine && isReachable(activeMachine) &&
      connection === "connected" &&
      (missingRepository ? remote && canCloneOn(source, activeMachine) : noRepository && canAddRepository(source)),
  );
  const machineNote = !activeMachine
    ? null
    : machineGone
      ? allMachines.length === 0
        ? null
        : inactiveOf(activeMachine.id)
          ? `${activeMachine.name} 是以前的注册，不再接收新内容，请换一台机器。`
          : `${activeMachine.name} 已经不在账号里，请换一台机器。`
    : folderGone
      ? `${scope!.name} 的文件夹在 ${lastPlace!.machineName} 上，那台机器已经不在账号里。请先选择在哪里继续。`
    : machineOffline
      ? `${activeMachine.name} 离线，上线后才能开始。也可以换一台机器。`
      : presenceUnknown
        ? `还不知道 ${activeMachine.name} 是否在线，确认后才能开始。也可以换一台机器。`
      : projectGone
        ? meant!.projectName
          ? `${activeMachine.name} 上${meant!.projectOn ? "" : "已经"}没有 ${meant!.projectName}，请换一个项目。`
          : `还没有读到 ${activeMachine.name} 上刚添加的仓库，请稍等，或换一个项目。`
      : missingRepository
        ? remote
          ? canAdd
            ? `${activeMachine.name} 上还没有这个仓库。`
            : `${activeMachine.name} 上还没有这个仓库，请换一台机器。`
          : `这个目录没有远程地址，只在 ${allMachines.find(m => m.id === members[0]?.machineId)?.name ?? "另一台机器"} 上。`
        : signedOut
          ? `${signInHint(signedOut.id, activeMachine.name)}${catalogs.length > 0 ? "也可以在下面换一个智能体。" : ""}`
          : problem && problem !== "signed_out"
            ? choiceProblemText(problem, effectiveChoice!, activeMachine.name)
            : workspace.lost
              ? "这份草稿选的工作区现在不能用，请重新选择在哪里工作。"
            : modeWidened
              ? `这份草稿选了只读，${runtimeMeta(activeRuntimeId).label} 不支持只读。请重新选择权限，或换一个智能体。`
            : null;
  const machineHint = (machineNote || canAdd || isNativeProfileRuntime || otherDrafts.length > 0) && (
    <div className="bosun-new-thread__machine-note" data-testid="new-thread-machine-note">
      {machineNote && <span role="status">{machineNote}</span>}
      {isNativeProfileRuntime && !machineNote && <span role="status">{runtimeMeta(activeRuntimeId).label} 不能派子任务。要把工作拆给几个智能体，请选 Claude Code 或 Codex。</span>}
      {otherDrafts.map(({ key, label, onOpen }) => (
        <span key={key} data-testid="new-thread-other-draft">
          {label}
          <Button testId={`open-draft:${key}`} label="打开" variant="tertiary" compact onClick={onOpen} />
        </span>
      ))}
      {folderGone && (
        <Button testId="new-thread-pick-place" label="选择项目" variant="secondary" compact onClick={() => setProjectSheetOpen(true)} />
      )}
      {canAdd && (
        <button type="button" className="btn btn--secondary btn--sm" data-testid="new-thread-add-repository" onClick={() => setAdding({ machineId: activeMachine!.id, ...(missingRepository && remote ? { repository: remote } : {}) })}>
          {missingRepository ? "克隆到这台机器" : "添加仓库"}
        </button>
      )}
    </div>
  );

  const contextNote = chatUnsupported
    ? `${activeMachine!.name} 上的 Bosun 版本还不支持项目对话，升级后才能发送。`
    : inProject
    ? "会带上项目的目标、规则和决定，不带其他线程的对话。"
    : home?.chat && activeMachine
      ? `${activeMachine.name} 上的 Bosun 版本还不支持项目上下文，这个线程不会带上它。`
      : null;

  const handleOpenConnectMachine = () => {
    if (onOpenConnectMachine) {
      onOpenConnectMachine();
    } else {
      onOpenMachineSettings();
    }
  };

  const sheets = (
    <>
      {hasMachines && (
        <ChoiceSheet
          open={machineSheetOpen}
          title="选择机器"
          selected={activeMachine.id}
          choices={machines.map(m => ({
            id: m.id,
            label: m.name,
            subtitle: `${m.isLocal ? "本机 · " : ""}${m.os} · ${m.presenceUnknown ? "在线状态未知" : m.online ? "在线" : "离线"}${members.length > 0 && m.projects.length === 0 ? " · 没有这个仓库" : ""}`,
          }))}
          onSelect={id => {
            setKept(null);
            leaveRestored(restored?.workspace === "scratch");
            // A project that is gone does not give way to the first one of the other machine.
            const lost = projectGone && !scope ? projectOf(meant) : undefined;
            pickMachine(id, lost && { projectOn: activeMachine.id, ...lost });
            if (!scope && activeProject) setPickedKey(homeOf(activeMachine.id, activeProject?.id)?.key);
            const next = machines.find(m => m.id === id);
            setProjectId(next?.projects[0]?.id ?? "");
          }}
          onClose={() => setMachineSheetOpen(false)}
        />
      )}

      {projectSheetOpen && (
        <ProjectPicker
          source={source}
          desktop={desktop}
          machines={home && members.length > 0 ? machines : usedMachines}
          selected={activeMachine && { machineId: activeMachine.id, projectId: scratch ? undefined : activeProject?.id }}
          onPick={(machineId, id) => {
            setKept(null);
            setProjectId(id);
            leaveRestored(false);
            // The machine is part of what the user sees and confirms here.
            const name = allMachines.find(m => m.id === machineId)?.projects.find(p => p.id === id)?.name;
            pickMachine(machineId, { projectId: id, ...(name && { projectName: name }) });
            workspace.toProject();
            if (!home) setPickedKey(homeOf(machineId, id)?.key);
          }}
          onPickNone={scratchOffered ? machineId => {
            setKept(null);
            leaveRestored(false);
            if (machineId) pickMachine(machineId);
            workspace.set("scratch");
          } : undefined}
          onAdd={!home && connection === "connected" && canAddRepository(source) ? machineId => setAdding(machineId ? { machineId } : {}) : undefined}
          onClose={() => setProjectSheetOpen(false)}
        />
      )}

      {linksOpen && (
        <LinkThreadsDialog
          source={source}
          choices={linkable}
          linked={new Set(links)}
          onChange={(id, on) => setPickedLinks(prev => (on ? [...prev, id] : prev.filter(other => other !== id)))}
          onClose={() => setLinksOpen(false)}
        />
      )}

      {adding && (
        <AddRepositoryDialog
          source={source}
          {...adding}
          onClose={() => setAdding(null)}
          onAdded={(machineId, id) => {
            setKept(null);
            leaveRestored(false);
            pickMachine(machineId, { projectId: id });
            setProjectId(id);
            workspace.toProject();
            if (!home && !adding.repository) setPickedKey(homeOf(machineId, id)?.key);
            setAdding(null);
          }}
        />
      )}
    </>
  );

  const localTag = activeMachine?.isLocal && <span className="nt-local" data-testid="new-thread-local-machine-tag">本机</span>;
  const placeLabel = scratch ? "临时对话" : projectName ?? "选择项目";
  const connectButton = (
    <button type="button" className="nt-location__part" data-testid="new-thread-machine-btn" onClick={handleOpenConnectMachine}>
      <span
        className={`status-dot${connection === "connecting" || connection === "reconnecting" ? " status-dot--pulse" : ""}`}
        style={{
          background:
            connection === "connecting" || connection === "reconnecting"
              ? "var(--ring)"
              : connection === "offline" || connection === "needs_recovery"
                ? "var(--warning)"
                : "var(--helper)",
        }}
      />
      <Icon name="monitor" size={13} color="var(--description)" />
      <span>{zeroMachineLabel}</span>
      <Icon name="chevron-right" size={12} color="var(--helper)" />
    </button>
  );
  const linksButton = linkable.length > 0 && (
    <button type="button" className="nt-location__part nt-links" data-testid="new-thread-links-btn" onClick={() => setLinksOpen(true)}>
      <Link2 size={13} strokeWidth={1.8} />
      <span>{links.length > 0 ? `关联 ${links.length} 个线程` : "关联线程"}</span>
    </button>
  );
  const showsWorkspace = !project && !noRepository && Boolean(activeProject || workspace.current === "scratch");
  const composerProps = {
    machine: activeMachine,
    modelChoice: effectiveChoice,
    permissionMode: effectivePermissionMode,
    permissionCeiling: machineCap,
    desktop,
    autoFocusOnMount: true,
    focusRequest,
    sendsFiles: Boolean(source.sendsFiles),
    submitLabel: "发送",
    submitDisabled: !canStart,
    ...(draft !== undefined ? { draft } : {}),
    ...(onDraftChange ? { onDraftChange } : {}),
    onRestore: onRestoreDraft && ((unsent: UnsentDraft) => onRestoreDraft({ ...unsent, target: draftTarget })),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(onAttachmentsChange ? { onAttachmentsChange } : {}),
    onModelChange: pickModel,
    onModeChange: setPermissionMode,
    clearsAtOnce: true,
    onSend: handleCreate,
    onSaveTodo: !project && canStart && source.setThreadWorkStatus && onCreatedUnsent ? saveTodo : undefined,
    ...(activeMachine ? { onOpenMachineSettings: () => onOpenMachineSettings(activeMachine.id, "runtimes") } : {}),
    onRecheckRuntimes: activeMachine && source.refreshRuntimes ? () => source.refreshRuntimes!(activeMachine.id) : undefined,
  };

  // The composer stays mounted underneath, because it gets the text back when this fails.
  const startingView = starting && (
    <>
      <div className="scroll-body">
        <div className={desktop ? "timeline timeline--desktop" : "timeline timeline--phone"}>
          <div data-row="message"><SendingBubble text={starting.text} files={starting.files} phone={!desktop} state="" /></div>
          <div data-row="work"><ThinkingLine label="正在创建会话" /><AnswerSkeleton /></div>
        </div>
      </div>
      <ComposerSkeleton desktop={desktop} />
    </>
  );
  const whileStarting = { display: starting ? "none" : "contents" };

  // Desktop layout: exact port of `apps/client/src/ui/NewThread.tsx:460-560, 723-770`
  if (desktop) {
    return (
      <>
      {tabs}
      {startingView}
      <div className="bosun-new-thread-desktop" {...(starting ? { style: whileStarting } : {})} data-testid={project ? "project-start" : "new-thread-screen"}>
        <div className="bosun-new-thread-desktop__col">
          {home && (
            <button type="button" className="btn btn--ghost btn--sm bosun-new-thread-desktop__back" data-testid="new-thread-back" onClick={onBack}>
              <ArrowLeft size={16} strokeWidth={1.8} aria-hidden="true" />
              <span>返回</span>
            </button>
          )}
          <h1 className="bosun-new-thread-desktop__title">{desktopTitle}</h1>
          {contextNote && <p className="bosun-new-thread__context">{contextNote}</p>}

          <div className="bosun-new-thread-desktop__composer">
            <MobileComposer
              {...composerProps}
              tallInput
              attachIcon="paperclip"
              location={hasMachines ? (
                <div className="nt-location" data-testid="location-pill">
                  <button type="button" className="nt-location__part" data-testid="new-thread-machine-btn" aria-haspopup="dialog" onClick={() => setMachineSheetOpen(true)}>
                    <Icon name="monitor" size={13} color="var(--description)" />
                    <span className="truncate">{activeMachine.name}</span>
                    {localTag}
                  </button>
                  {!project && (
                    <>
                      <span aria-hidden="true">/</span>
                      <button type="button" className="nt-location__part" data-testid={noRepository ? "new-thread-scratch-only" : "new-thread-project-btn"} aria-haspopup="dialog" onClick={() => setProjectSheetOpen(true)}>
                        <Icon name="folder" size={13} color="var(--description)" />
                        <span className="truncate">{placeLabel}</span>
                      </button>
                    </>
                  )}
                </div>
              ) : connectButton}
            />
          </div>

          <div className="bosun-new-thread-desktop__controls">
            {showsWorkspace && <WorkspaceSegments ws={workspace} />}
            {machineHint}
            {linksButton}
          </div>
        </div>
        {sheets}
      </div>
      </>
    );
  }

  // Mobile layout (`< 900px`): compact selectors above, shared non-overlapping composer anchored at bottom
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid={project ? "project-start" : "new-thread-screen"}>
      <header className="top-header" style={{ paddingLeft: 6 }}>
        <button type="button" className="btn--icon" aria-label="返回" onClick={onBack}>
          <ArrowLeft size={20} strokeWidth={1.8} />
        </button>
        <h1 className="top-header__title truncate">{project ? project.name : home ? `${home.name} · 新线程` : "新线程"}</h1>
      </header>
      {tabs}

      {startingView}
      <div style={whileStarting}>
      <div className="scroll-body nt-phone" data-testid="new-thread-body">
        {!project && !scratch && projectName ? (
          <>
            <h2 className="nt-phone__title">
              <span className="nt-phone__line">
                在
                <button type="button" data-testid="new-thread-project-btn" aria-label={`项目：${projectName}`} aria-haspopup="dialog" onClick={() => setProjectSheetOpen(true)}><span>{projectName}</span></button>
                里
              </span>
              做点什么？
            </h2>
          </>
        ) : (
          <>
            <h2 className="nt-phone__title">{project ? desktopTitle : "想做什么？"}</h2>
            {!project && hasMachines && (
              <button type="button" className="nt-phone__place" data-testid={noRepository ? "new-thread-scratch-only" : "new-thread-project-btn"} aria-haspopup="dialog" onClick={() => setProjectSheetOpen(true)}>
                <span className="truncate">{placeLabel}</span>
                <Icon name="chevron-right" size={14} />
              </button>
            )}
          </>
        )}
        {hasMachines ? (
          <button type="button" className="nt-phone__place" data-testid="new-thread-machine-btn" aria-haspopup="dialog" onClick={() => setMachineSheetOpen(true)}>
            <i className={`project-picker__dot${activeMachine.online ? " project-picker__dot--on" : ""}`} />
            <span className="truncate">在 {activeMachine.name} 上运行</span>
            {localTag}
            <Icon name="chevron-right" size={14} />
          </button>
        ) : connectButton}
        {contextNote && <p className="bosun-new-thread__context">{contextNote}</p>}
        {machineHint}
        {linksButton}
      </div>

      <MobileComposer
        {...composerProps}
        location={hasMachines ? (
          <div className="nt-phone__where">
            {!scratch && activeProject?.path && <span data-testid="new-thread-path"><Icon name="folder" size={14} /><code>{activeProject.path}</code></span>}
            {!scratch && activeProject?.branch && <span data-testid="new-thread-branch"><Icon name="branch" size={14} />{activeProject.branch}</span>}
            {showsWorkspace && <WorkspacePill ws={workspace} />}
          </div>
        ) : undefined}
      />
      </div>

      {sheets}
    </div>
  );
}
