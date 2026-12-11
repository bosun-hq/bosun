// A signed daemon with imported Claude histories whose directories the test chooses, for continuation admission.
// It uses only what the daemon offered before worktree attachment, so the baseline comparison runs on older code.
import { mkdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { claudeNativeFork } from "../adapters/claude/native-fork.ts";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import { importedSource } from "../native-history/continuation.ts";
import { makeRepo } from "../projects/testkit.ts";
import { FileProjectRegistry } from "../projects/registry.ts";
import { workspaceGit } from "../projects/workspace-git.ts";
import type { AdapterFactory } from "../thread.ts";
import { fixture, until } from "./e2e.ts";

/** The provider's directory name for a working directory: long ones are cut and hashed. */
function projectKey(cwd: string): string {
  const path = process.platform === "darwin" ? cwd.normalize("NFC") : cwd;
  const sanitized = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (sanitized.length <= 200) return sanitized;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = (Math.imul(hash, 31) + path.charCodeAt(i)) | 0;
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

export async function commitRepo(path: string): Promise<void> {
  await makeRepo(path, null);
  const committed = await workspaceGit(path)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Base");
  if (committed.exitCode !== 0) throw new Error(`fixture commit: ${committed.stderr}`);
}

export async function continuationHarness() {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const home = join(f.dir, "provider-home");
  const env = { HOME: home, BOSUN_HOME: join(f.dir, "daemon-home") };
  const checkout = join(f.dir, "registered");
  const other = join(f.dir, "other");
  await commitRepo(checkout);
  await commitRepo(other);
  const registry = new FileProjectRegistry(join(f.dir, "projects.json"), { env });
  const register = async (path: string) => {
    const added = await registry.add(path);
    if (!added.ok) throw new Error(`fixture directory must register: ${path}`);
    return added.project.id;
  };
  const project = await register(checkout);
  const otherProject = await register(other);
  const provider = claudeNativeFork(env, "/fixture/claude", async () => null, async () => true);
  /** Awaited while a native continuation prepares, after its pre-check. */
  const gate: { wait?: (() => Promise<void>) | undefined } = {};
  const openAdapter: AdapterFactory = async (_info, config) => {
    const adapter = await FakeRuntimeAdapter.open(config);
    Object.defineProperty(adapter, "nativeStateKey", { value: provider.state });
    return adapter;
  };
  openAdapter.claudeNativeFork = async () => { await gate.wait?.(); return provider; };
  const inventory: RuntimeInventory[] = [{ id: "claude", name: "Claude fixture", path: null, version: "fixture",
    installed: true, login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } }];
  const options = { nativeHistoryEnv: env, projects: registry, openAdapter, discovery: { name: "Continuation fixture", inventory: {
    refreshRuntimes: async () => inventory, inventory: () => inventory, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  } } };
  const sessions: string[] = [];
  let daemon: Awaited<ReturnType<typeof f.bosund>> | undefined;

  const imported = () => daemon!.store.threads().flatMap(({ thread }) => daemon!.store.isImportedThread(thread)
    ? [importedSource(daemon!.store, daemon!.identity, thread)] : []);

  return {
    f, checkout, other, project, otherProject, gate, options,
    /** A finished Claude session that ran in `cwd`. */
    async session(cwd: string) {
      const directory = join(home, ".claude", "projects", projectKey(cwd));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const session = crypto.randomUUID();
      const user = crypto.randomUUID();
      const path = join(directory, `${session}.jsonl`);
      await Bun.write(path, [
        { type: "user", uuid: user, parentUuid: null, sessionId: session, cwd, timestamp: "2026-01-01T00:00:00Z",
          message: { role: "user", content: "fixture question" } },
        { type: "assistant", uuid: crypto.randomUUID(), parentUuid: user, sessionId: session, cwd,
          timestamp: "2026-01-01T00:00:01Z", message: { role: "assistant", content: [{ type: "text", text: "fixture answer" }] } },
      ].map(row => JSON.stringify(row) + "\n").join(""));
      const old = (Date.now() - 15 * 60_000) / 1_000;
      await utimes(path, old, old);
      sessions.push(cwd);
    },
    async start() {
      daemon = await f.bosund(options);
      await until(() => imported().length === sessions.length, 15_000, "history import");
      return daemon;
    },
    async stop() {
      await daemon!.bosund.stop();
      daemon!.store.close();
      daemon = undefined;
    },
    /** A signed continuation of the history that ran in `cwd`, as a new thread. */
    request(cwd: string, method: "context" | "native" = "context", into = project) {
      const source = imported().find(row => row.cwd === cwd);
      if (!source) throw new Error(`no imported history for ${cwd}`);
      return { op: "thread_continue_import", ...f.newThread(), sourceThread: source.thread, project: into, method };
    },
  };
}
