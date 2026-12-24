// Every consumer of a bound thread's directory carries the identity verified into its use (protocol §5.11). The audit
// below fails when a new site appears, so that each one is classed: D reads through a descriptor whose identity it
// checks, F starts a process in the verified directory, P reads by path and discards the result if the directory
// changed, and "accepted" is a stated limit. Each class has a replacement-between-check-and-use case.
import { expect, spyOn, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import { readConfinedProjectImage } from "../adapters/tool-images.ts";
import { packArtifact } from "../artifacts/pack.ts";
import { listProjectTree, readProjectFile } from "../files/index.ts";
import { readProjectFile as readReferenceFile } from "../refs/project-file.ts";
import { fixture, type Fixture } from "../testing/e2e.ts";
import { commitRepo } from "../testing/native-continuation.ts";
import type { AdapterFactory } from "../thread.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import type { RootPurpose, Workspaces } from "./workspaces.ts";

const SOURCE = join(import.meta.dir, "..");
const PATTERNS = ["accessRoot(", "blocked(", "importRoots(", "info.cwd", "openEditor(", "openProjectRoot(", "owns(",
  "projectGit(", "recordedRoot(", "registeredRoot(", "verifiedRoot(", "withTerminalCwd(", "workspaceGit("];

/** `[occurrences, class]` for every file that names a directory consumer. "none" reads no directory. */
const AUDIT: Record<string, [number, string]> = {
  "adapters/claude/history.ts info.cwd": [2, "none: the native session's own recorded directory"],
  "adapters/claude/plan-file.ts openProjectRoot(": [1, "none: the runtime's configuration directory, not the thread's"],
  "adapters/tool-images.ts openProjectRoot(": [1, "D"],
  "artifacts/pack.ts openProjectRoot(": [2, "D; packDirectoryAsSite takes a caller's own directory"],
  "bosund.ts blocked(": [8, "pre-check"],
  "bosund.ts importRoots(": [2, "none: native history grouping, managed rows only"],
  "bosund.ts info.cwd": [31, "verified through verifiedRoot, readRoot or verifyRuntimeFolder"],
  "bosund.ts openEditor(": [1, "accepted"],
  "bosund.ts owns(": [6, "binding checks"],
  "bosund.ts projectGit(": [2, "P: subtask base lookup and the attached branch observation"],
  "bosund.ts recordedRoot(": [2, "wire comparison, no disk access"],
  "bosund.ts registeredRoot(": [3, "readRoot and its two existence checks"],
  "bosund.ts verifiedRoot(": [12, "the resolver"],
  "bosund.ts workspaceGit(": [1, "P: a fork's source status, discarded if its directory changed"],
  "files/descriptor.ts openProjectRoot(": [1, "D: the opener"],
  "files/worker.ts openProjectRoot(": [1, "D"],
  "handoff-workspace.ts workspaceGit(": [1, "P: a handoff summary of the thread's own directory"],
  "inventory/runtime-quota-native.ts blocked(": [5, "none: quota state"],
  "ports/system.ts owns(": [6, "none: port ownership"],
  "projects/attach-targets.ts workspaceGit(": [1, "P: the registered checkout's worktree list"],
  "projects/git.ts projectGit(": [3, "the Git command builder"],
  "projects/listing.ts workspaceGit(": [2, "P: listing reads; a status is discarded if its directory changed"],
  "projects/retirement.ts owns(": [10, "none: project ownership"],
  "projects/workspace-base.ts workspaceGit(": [1, "none: the registered checkout, before a worktree exists"],
  "projects/workspace-git.ts projectGit(": [2, "the Git command builder"],
  "projects/workspace-git.ts workspaceGit(": [2, "the Git command builder"],
  "projects/workspaces.ts accessRoot(": [2, "the resolver's registration check"],
  "projects/workspaces.ts blocked(": [9, "pre-check"],
  "projects/workspaces.ts importRoots(": [1, "none: native history grouping"],
  "projects/workspaces.ts owns(": [1, "binding check"],
  "projects/workspaces.ts recordedRoot(": [1, "wire comparison, no disk access"],
  "projects/workspaces.ts verifiedRoot(": [2, "the resolver"],
  "projects/workspaces.ts workspaceGit(": [7, "P: cleanup reads, and a launch's checks of its own new tree"],
  "prs/checkout.ts projectGit(": [2, "P: inspection and fetch, bracketed by the binding's identity pins"],
  "prs/checkout.ts withTerminalCwd(": [1, "F: the owner's switch"],
  "prs/watchers.ts projectGit(": [1, "P: watcher reads, re-verified per batch"],
  "refs/access.ts registeredRoot(": [2, "read admission"],
  "refs/index.ts projectGit(": [1, "P: reference base lookup"],
  "runtime-updates/status.ts blocked(": [3, "none: why a release is held back, no directory"],
  "runtimes/claude-open.ts projectGit(": [1, "P at launch: the runtime's root, checked before its first input"],
  "runtimes/codex-open.ts projectGit(": [1, "P at launch: core.hooksPath lookup bracketed by rootIdentity (fails closed if unverified), checked before its first input"],
  "scratch/removal.ts info.cwd": [1, "none: scratch directories"],
  "scratch/removal.ts owns(": [4, "none: scratch ownership"],
  "store.ts info.cwd": [1, "none: storage"],
  "terminal/process.ts withTerminalCwd(": [1, "F: terminal"],
  "thread.ts info.cwd": [3, "P at launch: runtimeRoot, checked before the first input"],
};

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && entry.name !== "testkit.ts" ? [path] : [];
  });
}

test("every site that takes a thread's directory is classed", () => {
  const found: Record<string, number> = {};
  for (const path of sources(SOURCE)) {
    const text = readFileSync(path, "utf8");
    for (const pattern of PATTERNS) {
      const count = text.split(pattern).length - 1;
      if (count) found[`${relative(SOURCE, path)} ${pattern}`] = count;
    }
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(AUDIT).map(([site, [count]]) => [site, count])));
});

// Every purpose the resolver is asked for, with the case below that covers it. A new purpose does not type-check here.
const PURPOSES: Record<RootPurpose, string> = {
  artifact: "artifacts", read: "file reads and tree", recall: "file reads and tree", watch: "pull request watcher",
  runtime: "runtime launch", subtask: "subtask base lookup", editor: "editor", terminal: "attached-threads.test.ts",
};

/** Move the worktree away and put a lookalike at its path: same registration marker, different content. */
function replace(cwd: string): () => void {
  const moved = `${cwd}-moved`;
  renameSync(cwd, moved);
  mkdirSync(cwd);
  cpSync(join(moved, ".git"), join(cwd, ".git"));
  writeFileSync(join(cwd, "file.txt"), "replacement\n");
  return () => { rmSync(cwd, { recursive: true, force: true }); renameSync(moved, cwd); };
}

/** A daemon whose thread owns a worktree, and a seam that replaces it right after the next verification. */
async function owned(options: Parameters<Fixture["bosund"]>[0] = {}) {
  const f = await fixture();
  const repository = join(f.dir, "repository");
  await commitRepo(repository);
  f.project.path = repository;
  const daemon = await f.bosund({ ...options, taskMcp: { targets: () => [], cap: () => undefined } as never });
  const thread = await f.createThread("fake", { workspace: "worktree" });
  const cwd = daemon.store.thread(thread)!.cwd;
  writeFileSync(join(cwd, "file.txt"), "original\n");
  const workspaces = daemon.bosund["workspaces"] as Workspaces;
  let restore = () => {};
  return {
    f, daemon, thread, cwd, workspaces,
    replaceAfter(purpose: RootPurpose) {
      workspaces.afterVerify = (_thread, used) => {
        if (used !== purpose) return;
        workspaces.afterVerify = undefined as never;
        restore = replace(cwd);
      };
    },
    restore() { restore(); restore = () => {}; },
    async cleanup() { restore(); await f.cleanup(); },
  };
}

test("the resolver gives a bound thread's directory with the identities just verified, or nothing", async () => {
  const h = await owned();
  try {
    const root = h.workspaces.verifiedRoot(h.thread, "read")!;
    expect([root.path, root.identity]).toEqual([h.cwd, directoryIdentityAt(h.cwd)!]);
    expect(root.common.path).toBe(join(h.f.project.path, ".git"));
    expect(root.gitDir.identity).toEqual(directoryIdentityAt(root.gitDir.path)!);
    expect(h.workspaces.binding(h.thread)).toMatchObject({ kind: "owned" });
    expect(h.workspaces.bound("thr_unbound")).toBe(false);
    expect(h.workspaces.verifiedRoot("thr_unbound", "read")).toBeUndefined();
    expect(h.workspaces.unchanged(root)).toBe(true);
    const restore = replace(h.cwd);
    expect(h.workspaces.unchanged(root)).toBe(false);
    restore();
    expect(Object.keys(PURPOSES).length).toBe(8);
  } finally {
    await h.cleanup();
  }
});

test("file reads and tree: no byte of a replacement is served", async () => {
  const h = await owned();
  try {
    const epoch = h.daemon.store.log.head(h.thread)!.epoch;
    for (const [op, path] of [["fs.readFile", "file.txt"], ["fs.readBlob", "file.txt"], ["fs.listTree", ""]] as const) {
      const request = { op, thread: h.thread, epoch, path };
      expect(await h.f.client.call(request)).toMatchObject({ outcome: "accepted" });
      h.replaceAfter("read");
      const result = await h.f.client.call(request);
      expect(result).toMatchObject({ outcome: "rejected" });
      expect(result).not.toHaveProperty("blob");
      h.restore();
    }
  } finally {
    await h.cleanup();
  }
});

test("each descriptor-based reader refuses a directory with another identity", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "bosun-root-readers-")));
  try {
    const root = join(directory, "root");
    mkdirSync(join(root, "nested"), { recursive: true });
    writeFileSync(join(root, "file.txt"), "content\n");
    writeFileSync(join(root, "nested", "file.txt"), "content\n");
    writeFileSync(join(root, "image.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    const identity = directoryIdentityAt(root)!;
    const other = { ...identity, inode: String(BigInt(identity.inode) + 1n) };
    expect((await readProjectFile(root, "file.txt", identity)).kind).toBe("text");
    await expect(readProjectFile(root, "file.txt", other)).rejects.toMatchObject({ code: "unavailable" });
    await expect(listProjectTree(root, "", other)).rejects.toMatchObject({ code: "unavailable" });
    for (const path of ["file.txt", "nested/file.txt"]) {
      expect(readReferenceFile(root, path, 100, identity).length).toBe(8);
      expect(() => readReferenceFile(root, path, 100, other)).toThrow(expect.objectContaining({ code: "unavailable" }));
    }
    expect(await readConfinedProjectImage(root, "image.png", identity)).toBeDefined();
    expect(await readConfinedProjectImage(root, "image.png", other)).toBeUndefined();
    expect(packArtifact({ path: "file.txt", allowedRoots: [{ path: root, identity }] }).bytes).toBe(8);
    expect(() => packArtifact({ path: "file.txt", allowedRoots: [{ path: root, identity: other }] }))
      .toThrow(expect.objectContaining({ code: "unavailable" }));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("artifacts: a path is packed only from the verified directory", async () => {
  const h = await owned();
  try {
    h.replaceAfter("artifact");
    await expect(h.daemon.bosund["artifacts"]!.publish(h.thread, { path: "file.txt" }))
      .rejects.toMatchObject({ code: "unavailable" });
  } finally {
    await h.cleanup();
  }
});

test("runtime launch: a directory replaced before the first input stops the runtime", async () => {
  let swap = () => {};
  const adapters: FakeRuntimeAdapter[] = [];
  const openAdapter: AdapterFactory = async (_info, config) => {
    const adapter = await FakeRuntimeAdapter.open(config);
    spyOn(adapter, "startRun");
    spyOn(adapter, "close");
    adapters.push(adapter);
    expect(config.rootIdentity).toEqual(directoryIdentityAt(config.cwd)!);
    swap();
    return adapter;
  };
  const h = await owned({ openAdapter });
  try {
    let restore = () => {};
    swap = () => { restore = replace(h.cwd); };
    expect(await h.f.client.call({ op: "send", thread: h.thread, text: "hello", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(adapters).toHaveLength(1);
    expect(adapters[0]!.close).toHaveBeenCalled();
    expect(adapters[0]!.startRun).not.toHaveBeenCalled();
    restore();
  } finally {
    await h.cleanup();
  }
});

test("subtask base lookup: a commit read from a replaced directory is discarded", async () => {
  const h = await owned();
  try {
    const host = (h.daemon.bosund["taskTools"] as unknown as { host: { resolveWorktreeBase(caller: { thread: string }): Promise<string> } }).host;
    expect(await host.resolveWorktreeBase({ thread: h.thread })).toMatch(/^[a-f0-9]{40}$/);
    h.replaceAfter("subtask");
    await expect(host.resolveWorktreeBase({ thread: h.thread })).rejects.toThrow("unavailable");
  } finally {
    await h.cleanup();
  }
});

test("fork: a source status read from a replaced directory is unknown", async () => {
  const h = await owned();
  try {
    const changes = () => h.daemon.bosund["forkSourceChanges"](h.thread, h.cwd);
    expect(await changes()).toBe(true);
    h.replaceAfter("read");
    expect(await changes()).toBe("unknown");
  } finally {
    await h.cleanup();
  }
});

test("editor: a replacement is reported, and the editor stays counted as activity", async () => {
  const h = await owned();
  try {
    let restore = () => {};
    // The accepted limit: the editor process already has whatever it opened by path.
    await expect(h.daemon.bosund.openWorkspaceEditor(h.cwd, () => {
      restore = replace(h.cwd);
      return { pid: process.pid, exited: new Promise<number>(() => {}) };
    })).rejects.toMatchObject({ code: "unavailable" });
    restore();
    const row = h.daemon.store.log.db.query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?").get(h.thread)!;
    expect(JSON.parse(row.data).editorPids).toEqual([process.pid]);
  } finally {
    await h.cleanup();
  }
});

test("pull request watcher: no directory is given while the worktree cannot be verified", async () => {
  const h = await owned();
  try {
    const root = () => h.daemon.bosund["prWatcherRoot"](h.thread);
    expect(root()).toBe(h.cwd);
    renameSync(join(h.cwd, ".git"), join(h.cwd, ".git-away"));
    expect(root()).toBeUndefined();
    renameSync(join(h.cwd, ".git-away"), join(h.cwd, ".git"));
    // Replaced between verification and use: what was verified no longer holds.
    const verified = h.workspaces.verifiedRoot(h.thread, "watch")!;
    const restore = replace(h.cwd);
    expect(h.workspaces.unchanged(verified)).toBe(false);
    restore();
  } finally {
    await h.cleanup();
  }
});

test("the subtask base check accepts a swap restored inside its verification bracket", async () => {
  const h = await owned();
  try {
    const host = (h.daemon.bosund["taskTools"] as unknown as { host: { resolveWorktreeBase(caller: { thread: string }): Promise<string> } }).host;
    const base = await host.resolveWorktreeBase({ thread: h.thread });
    let swaps = 0;
    h.workspaces.afterVerify = (_thread, purpose) => {
      if (purpose !== "subtask") return;
      const restore = replace(h.cwd);
      restore();
      swaps++;
    };
    expect(await host.resolveWorktreeBase({ thread: h.thread })).toBe(base);
    expect(swaps).toBe(1);
  } finally {
    await h.cleanup();
  }
});
