// Context and permission checks for the "允许更多 -> 本线程不再询问" confirmation dialog (P1 #3).
import { offers } from "./permissions";
import type { ApprovalItem } from "./types";
import type { Store } from "../store";

export type DirtyState = "dirty" | "clean" | "unknown";
export type HomeDirState = "yes" | "no" | "unknown";

export interface FullAccessContext {
  machineName: string;
  dirPath: string;
  isHomeDir: HomeDirState;
  dirtyState: DirtyState;
  allowed: boolean;
  disabledReason: string;
  midTurnImmediate: boolean;
  pendingCount: number;
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function detectHomeDir(dirPath: string, homeDirectory?: string): HomeDirState {
  const trimmed = dirPath.trim();
  if (!trimmed) return "unknown";
  if (trimmed === "~" || trimmed === "~/") return "yes";
  const normalized = stripTrailingSlash(trimmed);
  if (homeDirectory?.trim()) {
    const normalizedHome = stripTrailingSlash(homeDirectory.trim());
    return normalized === normalizedHome ? "yes" : "no";
  }
  if (/^\/(?:Users|home)\/[^/]+$/.test(normalized)) return "yes";
  if (normalized.startsWith("/")) return "no";
  return "unknown";
}

export function fullAccessContext(store: Store, item: ApprovalItem): FullAccessContext {
  const summary = store.summary();
  const location = summary?.location;
  const machine = location ? store.machine(location.machineId) : undefined;
  const machineName = machine?.name || (location ? store.machineLabel(location.machineId) : "当前机器");
  const dirPath = location?.path || item.cwd || location?.project || "当前工作目录";
  const isHomeDir = detectHomeDir(dirPath, machine?.homeDirectory);

  let dirtyState: DirtyState = "unknown";
  const wsStatus = summary?.workspace?.statusSummary;
  if (wsStatus) {
    dirtyState = wsStatus.modified > 0 || wsStatus.untracked > 0 ? "dirty" : "clean";
  } else if (location) {
    const project = store.registeredProjects().find((p) =>
      p.machineId === location.machineId && (
        (location.projectId && p.id === location.projectId) ||
        (location.path && p.path === location.path) ||
        p.name === location.project
      ),
    );
    if (project?.dirty === true || project?.uncommittedChanges === true) dirtyState = "dirty";
    else if (project?.dirty === false || project?.uncommittedChanges === false) dirtyState = "clean";
  }

  let allowed = true;
  let disabledReason = "";
  if (store.readOnly() || store.readOnlyChild()) {
    allowed = false;
    disabledReason = "当前为只读会话，无法切换线程权限模式";
  } else if (!location || !store.source.permissions) {
    allowed = false;
    disabledReason = "当前运行时不支持切换线程权限模式";
  } else {
    const caps = store.permissionCaps(location.machineId, location.runtime);
    if (!caps) {
      allowed = false;
      disabledReason = "当前运行时不支持切换线程权限模式";
    } else if (!offers.mode(caps, "full_access")) {
      allowed = false;
      disabledReason = "受本机权限上限限制，无法开启";
    } else if (store.modePicker()?.effective === "full_access") {
      allowed = false;
      disabledReason = "本线程已开启「完全放行」模式";
    } else if (!store.supportsMidTurnModeSwitch()) {
      // This shortcut must change the mode before approving. Codex cannot do that mid-turn.
      allowed = false;
      disabledReason = "请先处理当前审批。可在输入框切换权限，本轮结束后生效。";
    }
  }

  return {
    machineName,
    dirPath,
    isHomeDir,
    dirtyState,
    allowed,
    disabledReason,
    midTurnImmediate: store.supportsMidTurnModeSwitch(),
    pendingCount: store.allDecidableApprovals().length,
  };
}
