// Project-less (临时目录) threads on the client side (#297, protocol §5.2.1). Pure TypeScript with no UI imports, so
// `bun test` covers it from tests/client-scratch.
import { ProtocolError } from "@bosun/protocol";
import type { Machine, MachineId } from "../data/types";
import { installedRuntimes } from "../models";

/** How a scratch thread is named on screen. §5.2.1: the directory's path and name never are. */
export const SCRATCH_LABEL = "临时目录";

/** Whether the machine's verified inventory advertises project-less creation. Nothing else offers it. */
export const advertisesScratch = (machine: Machine | null | undefined): boolean => machine?.scratchThreads === true;

/**
 * Whether a thread's header record (its `data`) describes a scratch thread: `project` is the explicit `null` of §5.2.1 and
 * the header is not imported history (an import's null project is described by the import schema and keeps its own
 * grouping). A header that merely omits `project` is not scratch.
 */
export const isScratchHeader = (data: Record<string, unknown> | undefined): boolean =>
  !!data && data.project === null && !Object.hasOwn(data, "importedFrom");

/** The label of a scratch header, else "". The directory's path and name are machine-local and never reach a summary. */
export const scratchLabel = (data: Record<string, unknown> | undefined): string => isScratchHeader(data) ? SCRATCH_LABEL : "";

/** The sidebar group of a machine's scratch threads. It has no "@", so no project (`<name>@<machine>`, whatever its name,
 * even 临时目录) and no imported no-project group (`@<machine>`) can have the same key. */
export const scratchGroupKey = (machineId: MachineId): string => `scratch:${machineId}`;

/**
 * The machine a project-less thread would run on: the palette's machine filter when that machine advertises scratch
 * threads, else `preferred` (the machine of the chosen project, or of the current scratch choice) when it advertises, else
 * the best advertising machine (online with a signed-in runtime, then online, then any: an offline machine's task waits
 * in its mailbox like a project's). Null when no machine qualifies, so the choice is not offered.
 */
export function scratchMachine(machines: readonly Machine[], filter: MachineId | null, preferred: MachineId | null = null): Machine | null {
  if (filter) {
    const filtered = machines.find(machine => machine.id === filter);
    return filtered && advertisesScratch(filtered) ? filtered : null;
  }
  const kept = machines.find(machine => machine.id === preferred);
  if (advertisesScratch(kept)) return kept!;
  const capable = machines.filter(advertisesScratch);
  return capable.find(machine => machine.online && installedRuntimes(machine).length > 0)
    ?? capable.find(machine => machine.online) ?? capable[0] ?? null;
}

/** What the composer says when a project-less creation was refused because the writer cannot do it. */
export const scratchUnsupportedText = "这台机器不支持临时目录线程";
/** What it says for any other refusal of a project-less creation: no cause is claimed. */
export const scratchFailedText = "无法创建临时目录线程，请重试";

/**
 * The refusal of a project-less creation, else null. `unsupported_op` always means the writer does not enable scratch.
 * §5.2.1 lets an older writer answer `invalid` for the null project, but a machine whose inventory still advertises
 * `scratchThreads: true` is not that writer, so its `invalid` gets the neutral text. `advertised` is that inventory flag.
 */
export function scratchRefusal(input: { projectId: string | null }, error: unknown, advertised: boolean): string | null {
  if (input.projectId !== null || !(error instanceof ProtocolError)) return null;
  if (error.code === "unsupported_op") return scratchUnsupportedText;
  if (error.code === "invalid") return advertised ? scratchFailedText : scratchUnsupportedText;
  return null;
}
