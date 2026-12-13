// The initial-launch checks of a subtask's worktree (protocol §8.4.1): what every provisioning branch and the final check
// observe, and which of a verified difference, an unfinished inspection or a deferral each finding is.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createDevice } from "@bosun/identity";
import { SqliteEventLog } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { DaemonStore } from "../store.ts";
import { fixtureGit as git, fixtureRepo } from "../testing/worktree-tasks.ts";
import { ThreadWriter } from "../writer.ts";
import { workspaceGit } from "./workspace-git.ts";
import { type InitialObservation, Workspaces } from "./workspaces.ts";

test("only worktree creation gets a checkout deadline and parallel workers", async () => {
  const runs: { argv: readonly string[]; timeoutMs: number | undefined }[] = [];
  const git = workspaceGit("/test", async (argv, options) => {
    runs.push({ argv, timeoutMs: options?.timeoutMs });
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  });
  await git("worktree", "add", "--detach", "--", "/test/checkout");
  await git("worktree", "list", "--porcelain");
  await git("rev-parse", "HEAD");
  expect(runs.map(run => run.timeoutMs)).toEqual([180_000, undefined, undefined]);
  expect(runs.map(run => run.argv.includes("checkout.workers=4"))).toEqual([true, false, false]);
});

const thread = "thr_exact_child";
const project = "prj_fixture";
const PATH = process.env.PATH;
const REAL_GIT = Bun.which("git")!;

afterEach(() => { process.env.PATH = PATH; });

type Row = { gitDir?: string; baseCommit: string; provisionStarted: boolean; removal?: unknown };

async function fixture(format: "sha1" | "sha256", run: (f: {
  home: string;
  checkout: string;
  commit: string;
  path: string;
  workspaces: Workspaces;
  row: () => Row;
  save: (change: Partial<Row>) => void;
  reserve: () => Promise<string>;
  hooks: { changed: () => void };
}) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "bosun-initial-"));
  chmodSync(home, 0o700);
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  try {
    const checkout = join(home, "checkout");
    const commit = await fixtureRepo(checkout, format);
    const machine = createDevice("machine");
    const key = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
    const identity = { machine, threadKey: () => key } as unknown as IdentityProvider;
    const writer = new ThreadWriter(thread, store, identity, () => {});
    const hooks = { changed: () => {} };
    const workspaces = new Workspaces({
      home, owner: machine.device, store, projects: new StaticProjectRegistry([{ id: project, path: checkout }]),
      now: () => Date.now(), activeOwner: () => true,
      runtime: () => ({ active: false, terminalAt: null, attemptEndedAt: null, generation: "gen_1" }),
      idleAdapter: async () => {}, hasTunnel: () => false, writer: id => id === thread ? writer : undefined,
      mergedPr: async () => null, changed: () => hooks.changed(),
      error: () => { throw new Error("unexpected workspace cleanup error"); },
    });
    const reserve = () => workspaces.reserve(thread, project, checkout, commit, "exact attempt", 1);
    const read = () => JSON.parse(store.log.db.query<{ data: string }, [string]>(
      "SELECT data FROM isolated_workspaces WHERE id = ?").get(thread)!.data);
    const save = (change: Partial<Row>) => {
      store.log.db.run("UPDATE isolated_workspaces SET data = ? WHERE id = ?", [JSON.stringify({ ...read(), ...change }), thread]);
    };
    const path = await reserve();
    try {
      await run({ home, checkout, commit, path, workspaces, row: read, save, reserve, hooks });
    } finally {
      await workspaces.stop();
    }
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const exact = { exact: true };
const code = async (work: Promise<unknown>) => work.then(() => "ok", (error: { code?: string }) => error.code ?? String(error));

/** Another commit in the worktree's repository, one the worktree can be switched to cleanly. */
async function otherCommit(checkout: string): Promise<string> {
  await git(checkout, "commit", "--allow-empty", "-qm", "Another");
  return git(checkout, "rev-parse", "HEAD");
}

/** Put a `git` first on PATH that answers the arguments matching `pattern` with `script`. */
function shimGit(home: string, pattern: string, script: string): void {
  const dir = join(home, "shim");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "git"), `#!/bin/sh\ncase "$*" in *${pattern}*) ${script};; esac\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = dir + delimiter + PATH;
}

const edit = (path: string) => writeFileSync(join(path, "tracked.txt"), "changed");

/** Leave the state of a crash between `git worktree add` and the save of the registration. */
async function addedWithoutRegistration(f: { checkout: string; path: string; commit: string; save: (c: Partial<Row>) => void }) {
  mkdirSync(dirname(f.path), { mode: 0o700, recursive: true });
  f.save({ provisionStarted: true });
  await git(f.checkout, "worktree", "add", "-q", "-b", `bosun/${thread}`, "--", f.path, f.commit);
}

/** Verified differences from what was admitted: each ends a launch with `conflict`. */
const differences: [string, (f: { path: string; checkout: string }) => Promise<void>][] = [
  ["an outside commit", async f => { await git(f.path, "commit", "--allow-empty", "-qm", "Outside"); }],
  ["a clean checkout at another commit", async f => { await git(f.path, "switch", "-q", "--detach", await otherCommit(f.checkout)); }],
  ["a branch moved to another commit", async f => { await git(f.path, "reset", "-q", "--hard", await otherCommit(f.checkout)); }],
  ["a tracked edit", async f => { edit(f.path); }],
  ["an untracked file", async f => { writeFileSync(join(f.path, "new.txt"), "new"); }],
  ["a staged change", async f => { edit(f.path); await git(f.path, "add", "--", "tracked.txt"); }],
  ["a .git file naming another git directory", async f => {
    writeFileSync(join(f.path, ".git"), `gitdir: ${join(f.checkout, ".git")}\n`);
  }],
  ["a deleted back-pointer", async f => {
    unlinkSync(join(readFileSync(join(f.path, ".git"), "utf8").slice("gitdir: ".length, -1), "gitdir"));
  }],
  ["a deleted tree", async f => { rmSync(f.path, { recursive: true, force: true }); }],
  ["a deleted worktrees root", async f => { rmSync(dirname(f.path), { recursive: true, force: true }); }],
  ["a locked worktree", async f => { await git(f.checkout, "worktree", "lock", "--", f.path); }],
];

for (const format of ["sha1", "sha256"] as const) {
  describe(format, () => {
    test("a fresh creation, a recorded tree and the final check pass on an untouched worktree with an ignored file", async () => {
      await fixture(format, async f => {
        await f.workspaces.provision(thread, exact);
        expect(f.row().gitDir).toBeDefined();
        mkdirSync(join(f.path, "build"));
        writeFileSync(join(f.path, "build/out"), "ignored");
        await f.workspaces.provision(thread, exact);
        const seen: string[] = [];
        await f.workspaces.verifyInitial(thread, { exact: true, between: after => { seen.push(after); } });
        expect(seen).toEqual(["head", "status", "index"]);
      });
    }, 30_000);

    test("a change made between worktree creation and the check ends a fresh creation in conflict", async () => {
      await fixture(format, async f => {
        // `changed` runs after the registration is saved and before the checks.
        f.hooks.changed = () => edit(f.path);
        expect(await code(f.workspaces.provision(thread, exact))).toBe("conflict");
        expect(f.row().gitDir).toBeDefined();
      });
    }, 30_000);

    for (const [name, change] of [
      ["an edit", async (path: string) => { edit(path); }],
      ["a commit", async (path: string) => { await git(path, "commit", "--allow-empty", "-qm", "Outside"); }],
    ] as const) {
      test(`recovery after a crash before the registration was saved records it, then finds ${name}`, async () => {
        await fixture(format, async f => {
          await addedWithoutRegistration(f);
          await change(f.path);
          expect(await code(f.workspaces.provision(thread, exact))).toBe("conflict");
          // The registration is saved first, so the mismatched tree stays under protected cleanup.
          expect(f.row().gitDir).toBeDefined();
        });
      }, 30_000);
    }

    test("a crash before the tree was added is conflict over a leftover directory or a moved branch", async () => {
      for (const leave of [
        async (f: { path: string }) => { mkdirSync(f.path, { recursive: true }); writeFileSync(join(f.path, "left"), "over"); },
        async (f: { checkout: string }) => { await git(f.checkout, "branch", `bosun/${thread}`, await otherCommit(f.checkout)); },
      ]) {
        await fixture(format, async f => {
          mkdirSync(dirname(f.path), { mode: 0o700, recursive: true });
          f.save({ provisionStarted: true });
          await leave(f);
          expect(await code(f.workspaces.provision(thread, exact))).toBe("conflict");
          expect(f.row().gitDir).toBeUndefined();
        });
      }
    }, 30_000);

    test("a tree removed before its registration was recorded is created again from the base", async () => {
      await fixture(format, async f => {
        await addedWithoutRegistration(f);
        await git(f.checkout, "worktree", "remove", "--force", "--", f.path);
        await f.workspaces.provision(thread, exact);
        expect(await git(f.path, "rev-parse", "HEAD")).toBe(f.commit);
      });
    }, 30_000);

    test("recovery refuses a locked tree or one on another branch without recording it", async () => {
      for (const change of [
        async (f: { checkout: string; path: string }) => { await git(f.checkout, "worktree", "lock", "--", f.path); },
        async (f: { path: string }) => { await git(f.path, "switch", "-q", "-c", "elsewhere"); },
      ]) {
        await fixture(format, async f => {
          await addedWithoutRegistration(f);
          await change(f);
          expect(await code(f.workspaces.provision(thread, exact))).toBe("conflict");
          expect(f.row().gitDir).toBeUndefined();
        });
      }
    }, 30_000);

    test("a recorded tree that differs is a conflict, at provisioning and at the final check, and is left as it was", async () => {
      for (const [name, change] of differences) {
        await fixture(format, async f => {
          await f.workspaces.provision(thread, exact);
          await change(f);
          expect([name, await code(f.workspaces.provision(thread, exact))]).toEqual([name, "conflict"]);
          expect([name, await code(f.workspaces.verifyInitial(thread, exact))]).toEqual([name, "conflict"]);
          expect(existsSync(f.path)).toBe(name !== "a deleted tree" && name !== "a deleted worktrees root");
        });
      }
    }, 60_000);

    test("a deleted worktrees root at the final check is conflict without recreating it", async () => {
      await fixture(format, async f => {
        await f.workspaces.provision(thread, exact);
        rmSync(dirname(f.path), { recursive: true, force: true });
        expect(await code(f.workspaces.verifyInitial(thread, exact))).toBe("conflict");
        expect(existsSync(dirname(f.path))).toBe(false);
      });
    }, 30_000);

    test("a launch without the exact start checks the registration and the commit only", async () => {
      await fixture(format, async f => {
        await f.workspaces.provision(thread, { exact: false });
        edit(f.path);
        writeFileSync(join(f.path, "new.txt"), "new");
        await git(f.path, "update-index", "--assume-unchanged", "--", "docs/guide.txt");
        await f.workspaces.provision(thread, { exact: false });
        await git(f.path, "commit", "--allow-empty", "-qm", "Outside");
        expect(await code(f.workspaces.provision(thread, { exact: false }))).toBe("conflict");
        // A thread's own provisioning keeps its earlier behaviour: registration and branch.
        await f.workspaces.provision(thread);
      });
    }, 30_000);

    test("a hidden index entry cannot be checked: unavailable, unless status already shows a change", async () => {
      for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
        await fixture(format, async f => {
          await f.workspaces.provision(thread, exact);
          await git(f.path, "update-index", flag, "--", "tracked.txt");
          edit(f.path);
          expect(await code(f.workspaces.provision(thread, exact))).toBe("unavailable");
          expect(await code(f.workspaces.verifyInitial(thread, exact))).toBe("unavailable");
          writeFileSync(join(f.path, "new.txt"), "new");
          expect(await code(f.workspaces.verifyInitial(thread, exact))).toBe("conflict");
        });
      }
    }, 30_000);

    test("a sparse checkout starts when it hides nothing and is unavailable when it leaves a tracked file out", async () => {
      for (const [cone, expected] of [["docs", "ok"], ["elsewhere", "unavailable"]] as const) {
        await fixture(format, async f => {
          await git(f.checkout, "sparse-checkout", "set", "--cone", cone);
          expect(await code(f.workspaces.provision(thread, exact))).toBe(expected);
          expect(await git(f.path, "status", "--porcelain")).toBe("");
          expect((await git(f.path, "ls-files", "-v")).split("\n").some(line => line.startsWith("S "))).toBe(expected !== "ok");
          // An ordinary worktree task starts in both.
          await f.workspaces.provision(thread, { exact: false });
          if (expected !== "ok") return;
          // With sparse checkout on, Git clears the bit of a file that is present, so an edit shows in status.
          await git(f.path, "update-index", "--skip-worktree", "--", "tracked.txt");
          edit(f.path);
          expect(await code(f.workspaces.verifyInitial(thread, exact))).toBe("conflict");
        });
      }
    }, 60_000);

    test("an inspection that cannot complete is unavailable", async () => {
      for (const [pattern, script] of [
        ['"worktree list"', "exit 1"],
        ['"worktree list"', "printf 'worktree /x'; exit 0"],
        ['"HEAD^{commit}"', "exit 128"],
        ['"status --porcelain=v2"', "exit 1"],
        ['"status --porcelain=v2"', "printf '1 partial'; exit 0"],
        ['"ls-files -v"', "exit 1"],
      ] as const) {
        await fixture(format, async f => {
          await f.workspaces.provision(thread, exact);
          shimGit(f.home, pattern, script);
          try {
            expect([pattern, script, await code(f.workspaces.verifyInitial(thread, exact))])
              .toEqual([pattern, script, "unavailable"]);
          } finally {
            process.env.PATH = PATH;
          }
        });
      }
    }, 60_000);

    test("a pending or finished removal is unavailable, never a difference", async () => {
      await fixture(format, async f => {
        await f.workspaces.provision(thread, exact);
        f.save({ removal: { head: f.commit, bytes: 0, scheduled: false, integration: null, discard: null } });
        expect(await code(f.workspaces.provision(thread, exact))).toBe("unavailable");
        expect(await code(f.workspaces.verifyInitial(thread, exact))).toBe("unavailable");
        // Without a launch it reads as before.
        expect(await code(f.workspaces.provision(thread))).toBe("not_found");
      });
    }, 30_000);

    test.skipIf(process.getuid?.() === 0)("an unreadable tree defers the launch", async () => {
      await fixture(format, async f => {
        await f.workspaces.provision(thread, exact);
        chmodSync(f.path, 0);
        try {
          expect(await code(f.workspaces.provision(thread, exact))).toBe("not_readable");
        } finally {
          chmodSync(f.path, 0o755);
        }
        await f.workspaces.provision(thread, exact);
      });
    }, 30_000);

    test("a change made by another process between two observations goes unnoticed", async () => {
      await fixture(format, async f => {
        await f.workspaces.provision(thread, exact);
        const other = await otherCommit(f.checkout);
        const between: InitialObservation = async after => {
          if (after === "head") await git(f.path, "switch", "-q", "--detach", other);
        };
        await f.workspaces.verifyInitial(thread, { exact: true, between });
        expect(await git(f.path, "rev-parse", "HEAD")).toBe(other);
        expect(await code(f.workspaces.verifyInitial(thread, exact))).toBe("conflict");
      });
    }, 30_000);
  });
}
