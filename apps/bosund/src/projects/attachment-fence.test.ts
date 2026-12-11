// The local fence `worktree_attach` (protocol §8.8): a writer without attachments cannot open a store that has an
// attachment row in any state, and can again once the last row is released.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevice } from "@bosun/identity";
import { LOCAL_STATE_VERSION, SqliteEventLog } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { LocalStateRefusedError, presentFences } from "../local-fences.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { DaemonStore } from "../store.ts";
import { downgradeReopen, preMechanismBuild, setTestBuild } from "../testing/local-fences.ts";
import { ThreadWriter } from "../writer.ts";
import { deleteAttachment, insertAttachment, setAttachmentState, type Attachment, type AttachmentState } from "./attachments.ts";
import { directoryIdentityAt } from "./linked-identity.ts";
import { makeRepo } from "./testkit.ts";
import { workspaceGit } from "./workspace-git.ts";
import { Workspaces } from "./workspaces.ts";

const project = "prj_fixture";
const owner = "thr_owner";
const machine = createDevice("machine");

let home: string;
let path: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bosun-attachment-fence-"));
  chmodSync(home, 0o700);
  path = join(home, "state.db");
});
afterEach(() => {
  setTestBuild(undefined);
  rmSync(home, { recursive: true, force: true });
});

const row = (source: "managed" | "linked", state: AttachmentState): Attachment => ({
  thread: "thr_attacher", source, target: source === "managed" ? owner : "wtl_" + "a".repeat(26), project, state,
  data: {}, root: { device: "1", inode: "2", birthtimeNs: "3" },
});

const stored = (store: DaemonStore) => ({
  version: store.log.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
  names: presentFences(store.log.db).map(fence => fence.name),
});

function open() {
  const store = new DaemonStore(new SqliteEventLog(path));
  const identity = { machine, threadKey: () => ({ id: "k1", key: new Uint8Array(32) }) } as unknown as IdentityProvider;
  const writer = new ThreadWriter(owner, store, identity, () => {});
  const now = Date.now();
  const workspaces = new Workspaces({
    home, owner: machine.device, store, projects: new StaticProjectRegistry([{ id: project, path: join(home, "checkout") }]),
    now: () => now + 3 * 60 * 60_000, activeOwner: () => true, runtime: () => ({ active: false, terminalAt: now, generation: "gen_1" }),
    idleAdapter: async () => {}, hasTunnel: () => false, writer: id => id === owner ? writer : undefined,
    mergedPr: async () => null, changed: () => {}, error: () => { throw new Error("unexpected workspace error"); },
  });
  return { store, workspaces, writer };
}

for (const source of ["managed", "linked"] as const) {
  for (const state of ["prepared", "attached", "missing"] as const) {
    test(`a ${source} row in state ${state} holds the fence until it is deleted`, () => {
      const { store } = open();
      insertAttachment(store.log.db, row(source, state));
      expect(stored(store)).toEqual({ version: LOCAL_STATE_VERSION, names: ["worktree_attach"] });
      store.close();
      // A release from before named fences, and a later build that does not know this name.
      expect(() => downgradeReopen(path, preMechanismBuild(), () => {})).toThrow("is newer than this bosun");
      expect(() => downgradeReopen(path, { fences: [] }, () => {})).toThrow(LocalStateRefusedError);

      const again = new DaemonStore(new SqliteEventLog(path));
      deleteAttachment(again.log.db, "thr_attacher");
      expect(stored(again).names).toEqual([]);
      expect(stored(again).version).toBeLessThan(LOCAL_STATE_VERSION);
      again.close();
      downgradeReopen(path, preMechanismBuild(), older => expect(older.threads()).toEqual([]));
    });
  }
}

test("a row written outside the admission and row operations is refused by the fence's guard", () => {
  const { store } = open();
  expect(() => store.log.db.run("INSERT INTO workspace_attachments VALUES ('t', 'linked', 'w', 'p', 'prepared', '{}', '1', '2', '3')"))
    .toThrow("changed outside an owned transaction");
  store.close();
});

test("after the last release an older build runs its cleanup on a formerly attached worktree", async () => {
  const checkout = join(home, "checkout");
  await makeRepo(checkout, null);
  const committed = await workspaceGit(checkout)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Base");
  expect(committed.exitCode).toBe(0);
  const first = open();
  const cwd = await first.workspaces.reserve(owner, project, checkout, undefined, "owned");
  await first.workspaces.provision(owner);
  first.workspaces.publishInitial(owner, first.writer);
  first.workspaces.recordAttachment({ ...row("managed", "prepared"), root: directoryIdentityAt(cwd)! });
  setAttachmentState(first.store.log.db, "thr_attacher", "attached");
  expect(stored(first.store).version).toBe(LOCAL_STATE_VERSION);
  deleteAttachment(first.store.log.db, "thr_attacher");
  await first.workspaces.stop();
  first.store.close();

  setTestBuild(preMechanismBuild());
  const older = open();
  try {
    const saved = older.store.log.db.query<{ data: string }, []>("SELECT data FROM isolated_workspaces").get()!;
    expect(JSON.parse(saved.data).roster).toBe(3);
    await older.workspaces.sweep();
    expect(existsSync(cwd)).toBe(false);
  } finally {
    await older.workspaces.stop();
    older.store.close();
  }
});

// A real release from before named fences, for release checks: BOSUN_PRE_FENCE_BINARY=/path/to/bosun bun test …
const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
test.skipIf(!PRE_FENCE_BINARY)("a real pre-mechanism binary refuses an attached store and opens it after release", async () => {
  const status = async () => {
    const child = Bun.spawn([PRE_FENCE_BINARY!, "status", "--json"], { env: { ...process.env, BOSUN_HOME: home, NODE_ENV: "" },
      stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, err: await new Response(child.stderr).text() };
  };
  const { store } = open();
  insertAttachment(store.log.db, row("linked", "attached"));
  store.close();
  const refused = await status();
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain(`state.db schema ${LOCAL_STATE_VERSION} is newer than this bosun`);
  const again = new DaemonStore(new SqliteEventLog(path));
  deleteAttachment(again.log.db, "thr_attacher");
  again.close();
  expect((await status()).code).toBe(0);
}, 30_000);
