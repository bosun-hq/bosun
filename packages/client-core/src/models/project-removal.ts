import type { Machine, MachineId } from "../types.ts";
import { commandFailure } from "./command-failure.ts";

/** One registration of a repository. A machine that holds the repository twice has two, and each is removed on its own. */
export type ProjectRegistration = { machineId: MachineId; machine: string; project: string; branch: string | null; removable: boolean };
export type ProjectRow = { key: string; name: string; machines: string[]; registrations: ProjectRegistration[] };

/** One row per repository: the same remote on several machines is one project. */
export function projectRows(machines: readonly Machine[]): ProjectRow[] {
  const rows = new Map<string, ProjectRow>();
  for (const machine of machines) {
    for (const project of machine.projects) {
      const key = project.remote ?? `${machine.id}/${project.id}`;
      const row = rows.get(key) ?? { key, name: project.name, machines: [], registrations: [] };
      if (!row.machines.includes(machine.name)) row.machines.push(machine.name);
      row.registrations.push({
        machineId: machine.id, machine: machine.name, project: project.id, branch: project.branch || null,
        removable: machine.supportsProjectRemoval === true,
      });
      rows.set(key, row);
    }
  }
  return [...rows.values()];
}

export type RemoveEntry = { id: string; label: string; registration: ProjectRegistration; where: string };

/** What the menu of a row offers. Two registrations on one machine are told apart by their branch, else by their order. */
export function removeEntries(row: ProjectRow): RemoveEntry[] {
  const only = row.registrations.length === 1;
  return row.registrations.filter(registration => registration.removable).map(registration => {
    const onMachine = row.registrations.filter(entry => entry.machineId === registration.machineId);
    const mark = onMachine.length > 1 ? registration.branch ?? `第 ${onMachine.indexOf(registration) + 1} 个` : null;
    const where = mark ? `${registration.machine} · ${mark}` : registration.machine;
    return { id: `${registration.machineId}/${registration.project}`, label: only ? "移除项目" : `从 ${where} 移除`, registration, where };
  });
}

/** Only the registration goes. Adding the folder again makes a new one that does not take over the threads. */
export function removeProjectLines(where: string): string[] {
  return [
    `只取消 ${where} 上的登记，项目文件夹、独立工作区和里面的文件都不会被删除`,
    "项目里的线程和聊天记录会保留，但不能再向它们发新消息",
    "之后重新添加这个项目会得到一个新的登记，已有的线程不会自动归到它名下",
  ];
}

export type RemovalFailure = { text: string; retry: boolean };

const REFUSED: Readonly<Record<string, RemovalFailure>> = {
  busy: { text: "机器正忙：项目里还有运行中、等你处理或排队的事，或者终端和预览在使用它，也可能是上一次移除还在收尾。稍后再看看。", retry: true },
  not_target: { text: "这台机器不能处理这个项目的移除，命令没有执行。", retry: false },
  expired: { text: "确认已过期，什么都没有改动，请重试。", retry: true },
  invalid: { text: "机器拒绝了这个命令，什么都没有改动。两台设备的时钟相差超过一分钟时也会这样。", retry: true },
  unavailable: { text: "这台机器现在无法处理这个项目，什么都没有改动，稍后重试。", retry: true },
  unsupported_op: { text: "这台机器不支持移除项目。", retry: false },
};
const UNTRUSTED: RemovalFailure = { text: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。", retry: false };

export function projectRemovalFailure(error: unknown): RemovalFailure {
  const failure = commandFailure(error);
  if (failure.kind === "unknown") {
    return { text: "不确定有没有移除，机器可能仍在处理。项目列表会在机器同步后更新，也可以再确认一次。", retry: true };
  }
  if (failure.kind === "not_sent") {
    return { text: failure.code === "target_offline" ? "机器离线，命令没有发出，恢复后再移除。" : "命令没有发出，请重试。", retry: true };
  }
  if (["fork", "missing_checkpoint", "not_client", "wrong_account", "list_behind"].includes(failure.code)) return UNTRUSTED;
  return REFUSED[failure.code] ?? { text: "没有移除，请重试。", retry: true };
}
