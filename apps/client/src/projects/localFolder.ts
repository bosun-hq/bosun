// 选择文件夹 in the 新建项目 dialog (#738, protocol §11.5.2 "Local folder registration"). Pure parts only: whether the
// native picker is offered, what the person is told after a pick, and how a refusal reads. The signing, the private
// socket and the system dialog live behind `LocalFolderPort` (enrollment/local-project-registration.ts); a client without
// that port (mobile, no paired local bosund, no trusted picker) never sees the control. No UI imports, so `bun test`
// covers it (tests/client-projects/). Nothing here logs, and nothing here keeps a path.
import { waitForPair } from "@bosun/identity";
import type { AddProjectError, AddProjectResult, Project } from "../data/projects";
import { projectKey } from "../data/projects";
import type { Machine, MachineId } from "../data/types";

/** The desktop's folder picker for its own paired bosund. `identify` verifies the daemon's signed challenge and answers
 * the machine that issued it (undefined when there is no verified local daemon); `pick` opens the system chooser, signs
 * the confirmed selection and merges the local result, and answers undefined when the person cancelled. */
export type LocalFolderPort = {
  identify(machine?: string): Promise<string | undefined>;
  pick(machine: string): Promise<AddProjectResult | undefined>;
};

/**
 * The machine the picker would register on, or null when the control must not be drawn: no port, no verified local
 * daemon, a local machine this account does not list, or a different machine selected in the filter (a folder picked
 * here cannot be registered on a machine the client does not run on).
 */
export function localFolderTarget(input: { port: LocalFolderPort | undefined; local: string | undefined; machines: Pick<Machine, "id">[];
  selected: MachineId | null }): MachineId | null {
  if (!input.port || !input.local) return null;
  if (input.selected && input.selected !== input.local) return null;
  return input.machines.some(machine => machine.id === input.local) ? input.local : null;
}

/** The dialog may open before the socket or verified roster is ready. Retry within its cancellable wait window. */
export async function identifyLocalMachine(port: LocalFolderPort | undefined, signal?: AbortSignal): Promise<string | undefined> {
  if (!port) return undefined;
  while (!signal?.aborted) {
    try {
      const probe = port.identify();
      const machine = await (signal ? waitForPair(probe, signal) : probe);
      if (machine) return machine;
    } catch { /* An unverified challenge never supplies a machine. */ }
    if (!signal || signal.aborted) break;
    try { await waitForPair(new Promise(resolve => setTimeout(resolve, 250)), signal); }
    catch { break; }
  }
  return undefined;
}

/** Refusals of the local operation (§11.5.2 reasons), worded for a chosen folder rather than a typed path. */
// Not built on picker.ts's copy: that module imports nsh, and this one must stay importable by `bun test`.
export const folderErrorText: Record<AddProjectError, string> = {
  empty: "还没有选择文件夹",
  not_absolute: "选中的位置不是有效的文件夹",
  not_found: "这个文件夹已不存在或被替换，请重新选择",
  not_directory: "选中的不是文件夹",
  not_readable: "bosund 无法读取这个文件夹，或它不能作为项目",
  busy: "文件夹检查正忙，请稍后重试",
  inside_bosun_home: "项目不能与 Bosun 的状态目录重叠",
  too_broad: "根目录和主目录不能作为项目",
  duplicate: "这个文件夹已经是项目",
  machine_offline: "没有连上这台机器的 bosund",
  // Also the answer when the daemon registered the folder but this client could not merge it: not "failed".
  unavailable: "没能确认是否已添加，稍后在项目列表里查看，或重试",
  unsupported: "这台机器的 bosund 不支持选择文件夹，升级后再试",
  gone: "这个文件夹已不存在，请重新选择",
};

export const folderErrorMessage = (reason: AddProjectError): string => folderErrorText[reason];

/** What the dialog says after a pick. A cancelled chooser says nothing. */
export type FolderOutcome =
  | { kind: "cancelled" }
  | { kind: "added" | "existing"; project: Project; text: string }
  | { kind: "error"; reason: AddProjectError; text: string };

/**
 * Runs one pick. `known` is the project view before the pick: a project it already lists for that (machine, project)
 * is the duplicate the machine answered with (a success, §11.5.2), so the person is told it was already there.
 * A thrown error reads as `unavailable`.
 */
export async function chooseFolder(port: LocalFolderPort, machine: MachineId, known: readonly Project[]): Promise<FolderOutcome> {
  let result: AddProjectResult | undefined;
  try { result = await port.pick(machine); } catch { result = { ok: false, reason: "unavailable" }; }
  if (!result) return { kind: "cancelled" };
  if (!result.ok) return { kind: "error", reason: result.reason, text: folderErrorMessage(result.reason) };
  const existing = known.some(project => projectKey(project) === projectKey(result.project));
  return existing
    ? { kind: "existing", project: result.project, text: `${result.project.name} 已在项目中` }
    : { kind: "added", project: result.project, text: `已添加 ${result.project.name}` };
}
