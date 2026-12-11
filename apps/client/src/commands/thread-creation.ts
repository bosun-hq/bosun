import { isProjectId } from "@bosun/identity";
import { isImplementedProfile, parseWorkspaceSelection, PROFILE_RUNTIMES, ProtocolError } from "@bosun/protocol";
import { wireId } from "./result";
import type { NewThread, ThreadProject } from "./types";

export function parseThreadProject(input: { projectId?: unknown; workspace?: unknown; base?: unknown; worktree?: unknown }): ThreadProject {
  const { projectId, workspace, base, worktree } = input;
  if (projectId === null) {
    if (["workspace", "base", "worktree", "path"].some(field => field in input)) {
      throw new ProtocolError("invalid", "Scratch threads do not accept a workspace, base, worktree, or path");
    }
    return { projectId };
  }
  if (!isProjectId(projectId)) throw new ProtocolError("invalid", "Invalid registered project id");
  // `worktree` is sent only together with `"attach"`: an older writer ignores a bare one (§5.11).
  return { projectId, ...parseWorkspaceSelection({ workspace, base, worktree }, { attach: true }) };
}

/** Build the same closed signed creation for a fresh request or a journal replay. */
export function threadCreateBody(input: NewThread, { thread, nonce }: { thread: string; nonce: string }) {
  const { projectId, ...workspace } = parseThreadProject(input);
  const { runtime, mode = "approval_required", model, effort, fast, profile } = input;
  // A profile names exactly the runtime it belongs to; nothing else is ever signed with one.
  if (profile !== undefined && (!isImplementedProfile(profile) || PROFILE_RUNTIMES[profile] !== runtime)) {
    throw new ProtocolError("invalid", "Execution profile does not match the runtime");
  }
  return {
    op: "thread_create" as const, thread, nonce, project: projectId, runtime: wireId(runtime, "runtime"), mode,
    ...(profile === undefined ? {} : { profile }),
    ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }),
    ...(fast === undefined ? {} : { fast }), ...workspace,
  };
}
