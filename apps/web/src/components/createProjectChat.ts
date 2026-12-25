import { runtimeCatalogs, strictestMode, type BosunDataSource, type Machine, type ThreadId } from "@bosun/client-core";
import { startingModel } from "../state/last-model.ts";

/** Starts the main chat of a project without a message, with the model used last. */
export async function createProjectChat(
  source: BosunDataSource,
  machine: Machine,
  { projectId, title }: { projectId?: string; title: string },
): Promise<ThreadId> {
  const choice = startingModel(runtimeCatalogs(machine));
  if (!choice) throw new Error(`${machine.name} 上没有可用的运行时。`);
  const cap = machine.permissionCaps?.[choice.runtimeId] ?? machine.permissionCap;
  return source.createThread({
    machineId: machine.id,
    ...(projectId ? { projectId } : {}),
    workspaceMode: projectId ? "main" : "scratch",
    runtimeId: choice.runtimeId,
    ...(choice.model ? { model: choice.model } : {}),
    ...(choice.effort ? { effort: choice.effort } : {}),
    permissionMode: choice.runtimeId === "agy" ? "approval_required" : cap ? strictestMode("auto_edit", cap) : "auto_edit",
    role: "project",
    title,
    text: "",
  });
}
