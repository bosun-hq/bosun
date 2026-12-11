// An attached thread made the way admission makes one, for tests of what happens afterwards.
import { dirname, join } from "node:path";
import type { Bosund } from "../bosund.ts";
import { attachmentItem, setAttachmentState } from "../projects/attachments.ts";
import { directoryIdentityAt } from "../projects/linked-identity.ts";
import type { Workspaces } from "../projects/workspaces.ts";
import { workspaceGit } from "../projects/workspace-git.ts";
import type { PreparedThread } from "../store.ts";
import { terminalDirectory } from "../terminal/cwd.ts";
import type { Fixture } from "./e2e.ts";
import type { DaemonStore } from "../store.ts";
import type { MachineIdentity } from "../identity.ts";

type Daemon = { bosund: Bosund; store: DaemonStore; identity: MachineIdentity };
export type AttachTarget = { source: "managed"; owner: string; path: string } | { source: "linked"; path: string };

export async function attachThread(f: Fixture, daemon: Daemon, target: AttachTarget, mode = "approval_required") {
  const workspaces = daemon.bosund["workspaces"] as Workspaces;
  const { thread, nonce } = f.newThread();
  const project = f.project.id;
  const branch = (await workspaceGit(target.path)("symbolic-ref", "--quiet", "HEAD")).stdout.trim() || null;
  const id = target.source === "managed" ? target.owner : `wtl_${"a".repeat(26)}`;
  let data: Record<string, unknown> = { workspace: id, path: target.path, branch };
  if (target.source === "linked") {
    const gitDir = (await workspaceGit(target.path)("rev-parse", "--absolute-git-dir")).stdout.trim();
    const common = join(f.project.path, ".git");
    data = {
      path: target.path, gitDir, common, branch, checkout: terminalDirectory(f.project.path)!,
      parent: directoryIdentityAt(dirname(target.path))!,
      identities: {
        path: directoryIdentityAt(target.path)!, gitDir: directoryIdentityAt(gitDir)!, common: directoryIdentityAt(common)!,
      },
    };
  }
  workspaces.recordAttachment({
    thread, source: target.source, target: id, project, state: "prepared", data, root: directoryIdentityAt(target.path)!,
  });
  const info: PreparedThread = { thread, nonce, runtime: "fake", project, cwd: target.path, model: null, mode, createdAt: Date.now() };
  daemon.store.atomic(() => {
    daemon.identity.createThreadKey(thread, nonce);
    daemon.bosund["writeGenesis"](info);
    setAttachmentState(daemon.store.log.db, thread, "attached");
    daemon.bosund["writer"](thread).write(attachmentItem({ source: target.source, target: id }, branch, "attached", info.createdAt));
  });
  daemon.bosund["threadCreated"](info);
  await f.follow(thread);
  return thread;
}
