// `project_workspaces` answers (§5.11 "Listing"), one per machine and project, shared by the new-thread screens and
// Settings: reused for 30 seconds and asked again on focus.
import { signal, untracked } from "nsh";
import type { ProjectWorkspaces } from "@bosun/protocol";
import type { CommandActions } from "../commands/types";
import { LISTING_TTL_MS } from "../data/attach-workspace";

export type ProjectListing = { listing?: ProjectWorkspaces; at: number; loading: boolean; failed: boolean };

export function createProjectListings(actions: () => CommandActions | undefined, now = () => Date.now()) {
  const entries = signal<Record<string, ProjectListing>>({});
  const pending = new Map<string, Promise<void>>();
  const key = (machineId: string, projectId: string) => `${machineId}/${projectId}`;
  const set = (at: string, entry: ProjectListing) => entries.update(all => ({ ...all, [at]: entry }));

  /** Ask again unless a fresh answer is held; `force` asks regardless (重新检查, focus). */
  const request = (machineId: string, projectId: string, force = false): Promise<void> => {
    const at = key(machineId, projectId);
    const held = untracked(entries)[at];
    if (!force && held?.listing && now() - held.at < LISTING_TTL_MS) return Promise.resolve();
    const running = pending.get(at);
    if (running) return running;
    const source = actions();
    const list = source?.projectWorkspaces;
    if (!list) return Promise.resolve();
    untracked(() => set(at, { ...held, at: held?.at ?? 0, loading: true, failed: false }));
    const work = list.call(source, machineId, projectId).then(
      listing => set(at, { listing, at: now(), loading: false, failed: false }),
      // The last answer stays, marked as one that could not be refreshed.
      () => set(at, { ...untracked(entries)[at]!, loading: false, failed: true }),
    ).finally(() => pending.delete(at));
    pending.set(at, work);
    return work;
  };

  return {
    get: (machineId: string, projectId: string): ProjectListing | undefined => entries()[key(machineId, projectId)],
    request,
  };
}
export type ProjectListings = ReturnType<typeof createProjectListings>;
