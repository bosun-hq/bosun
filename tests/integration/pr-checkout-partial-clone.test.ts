import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { b64u, parsePrCheckoutReply } from "@bosun/protocol";
import { runBoundedGh } from "../../apps/bosund/src/prs/github";
import type { DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery";
import { fixture, relayUrl } from "../../apps/bosund/src/testing/e2e";
import { LiveSession } from "../../apps/client/src/data/live-session";
import { checkoutDetailOf, checkoutFailure } from "../../apps/client/src/data/pr-checkout";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import type { Position } from "../../apps/client/src/data/types";
import { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];

const gitEnv = {
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

class MemoryProjection implements ProjectionStore {
  private readonly db = new Database(":memory:", { strict: true });

  constructor() {
    this.db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE records (thread TEXT, item TEXT, epoch INTEGER, seq INTEGER, body TEXT NOT NULL, PRIMARY KEY(thread, item));
      CREATE TABLE cursors (thread TEXT, epoch INTEGER, body TEXT NOT NULL, PRIMARY KEY(thread, epoch));
      CREATE TABLE meta_envelopes (thread TEXT, signature TEXT, body TEXT NOT NULL, PRIMARY KEY(thread, signature));
      CREATE TABLE settings (account TEXT, key TEXT, body TEXT NOT NULL, PRIMARY KEY(account, key));
      CREATE TABLE meta_read_admissions (account TEXT, thread TEXT, signature TEXT, PRIMARY KEY(account, thread, signature));
    `);
  }

  async applyProjection(batch: Batch) {
    this.db.transaction(() => {
      for (const row of batch.threads ?? []) {
        this.db.run("INSERT OR REPLACE INTO threads VALUES (?, ?)", [row.id, JSON.stringify(row)]);
      }
      for (const row of batch.records ?? []) {
        this.db.run("INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?, ?)",
          [row.threadId, row.itemId, row.epoch, row.seq, JSON.stringify(row)]);
      }
      for (const row of batch.cursors ?? []) {
        this.db.run("INSERT OR REPLACE INTO cursors VALUES (?, ?, ?)", [row.threadId, row.epoch, JSON.stringify(row)]);
      }
      for (const proof of batch.metaEnvelopes ?? []) {
        this.db.run("INSERT OR IGNORE INTO meta_envelopes VALUES (?, ?, ?)", [proof.thread, proof.sig, JSON.stringify(proof)]);
      }
      for (const { account, thread, revision, value } of batch.metaSync ?? []) {
        const key = `meta.resume.v0:${thread}`;
        const current = this.db.query<{ revision: number }, [string, string]>(
          "SELECT json_extract(body, '$.revision') AS revision FROM settings WHERE account = ? AND key = ?",
        ).get(account, key);
        if ((current?.revision ?? 0) !== revision) throw new Error("metadata DB revision changed");
        this.db.run("INSERT OR REPLACE INTO settings VALUES (?, ?, ?)", [account, key, JSON.stringify(value)]);
      }
      for (const { account, thread, signatures } of batch.metaReadAdmissions ?? []) {
        for (const signature of signatures) {
          this.db.run("INSERT OR IGNORE INTO meta_read_admissions VALUES (?, ?, ?)", [account, thread, signature]);
        }
      }
    })();
  }

  private values(sql: string, params: (string | number)[] = []): unknown[] {
    return this.db.query<{ body: string }, (string | number)[]>(sql).all(...params).map(row => JSON.parse(row.body));
  }

  async listThreads() { return this.values("SELECT body FROM threads"); }
  async threadState(id: string, includeMetaProofs = false, account?: string) {
    return {
      cursors: this.values("SELECT body FROM cursors WHERE thread=?", [id]),
      ...(includeMetaProofs ? { metaEnvelopes: this.values("SELECT body FROM meta_envelopes WHERE thread=?", [id]) } : {}),
      ...(includeMetaProofs && account ? {
        admittedReadProofs: this.db.query<{ signature: string }, [string, string]>(
          "SELECT signature FROM meta_read_admissions WHERE thread=? AND account=?",
        ).all(id, account).map(row => row.signature),
      } : {}),
    };
  }
  async timeline(id: string, before: Position | null, limit: number) {
    return before
      ? this.values("SELECT body FROM records WHERE thread=? AND (epoch,seq,item)<(?,?,?) ORDER BY epoch DESC,seq DESC,item DESC LIMIT ?",
        [id, before.epoch, before.seq, before.itemId ?? "", limit])
      : this.values("SELECT body FROM records WHERE thread=? ORDER BY epoch DESC,seq DESC,item DESC LIMIT ?", [id, limit]);
  }
  async getSetting(account: string | null, key: string) {
    return this.values("SELECT body FROM settings WHERE account=? AND key=?", [account ?? "", key])[0] ?? null;
  }
  async setSetting(account: string | null, key: string, value: unknown) {
    this.db.run("INSERT OR REPLACE INTO settings VALUES (?, ?, ?)", [account ?? "", key, JSON.stringify(value)]);
  }
  async timelineAfter() { return []; }
  async timelineAround() { return null; }
  async search() { return []; }
  async searchThread() { return []; }
  close() { this.db.close(); }
}

async function waitFor<T>(check: () => Promise<T | undefined>, label: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("real blobless partial clone refuses PR checkout end to end and maps the negotiated detail in the desktop client", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const store = new MemoryProjection();
  let live: LiveSession | undefined;
  try {
    const repo = "fixture/repo";
    const machineName = "Partial Clone Mini";
    const origin = join(f.dir, "origin.git");
    const seed = join(f.dir, "seed");
    const partial = join(f.dir, "partial");
    mkdirSync(seed);

    // 1. Build a disposable local bare origin that serves partial clones (--filter=blob:none).
    git(f.dir, "init", "--bare", "-b", "main", "--", origin);
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");

    git(seed, "init", "-b", "main");
    git(seed, "config", "user.email", "fixture@example.invalid");
    git(seed, "config", "user.name", "Fixture");
    git(seed, "config", "commit.gpgsign", "false");
    await Bun.write(join(seed, "history.txt"), "older blob omitted by blobless clone\n");
    git(seed, "add", "--", "history.txt");
    git(seed, "commit", "-m", "initial commit");
    await Bun.write(join(seed, "history.txt"), "current base content\n");
    git(seed, "add", "--", "history.txt");
    git(seed, "commit", "-m", "update base content");
    const base = git(seed, "rev-parse", "HEAD");
    git(seed, "remote", "add", "origin", "file://" + origin);
    git(seed, "push", "-u", "origin", "main");

    // Create a PR commit in the origin without pushing it into the partial clone.
    await Bun.write(join(seed, "history.txt"), "PR #7 content\n");
    git(seed, "add", "--", "history.txt");
    git(seed, "commit", "-m", "PR #7 change");
    const head = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "origin", `${head}:refs/pull/7/head`);

    // 2. Create a real Git blobless partial clone from the disposable origin.
    git(f.dir, "clone", "--filter=blob:none", "--", "file://" + origin, partial);
    const configList = git(partial, "config", "--file", join(partial, ".git", "config"), "--no-includes", "--list");
    expect(configList).toContain("remote.origin.promisor=true");
    expect(configList).toContain("remote.origin.partialclonefilter=blob:none");
    // Confirm an historical blob is genuinely absent locally (true blobless clone, not synthetic config).
    const revList = git(partial, "rev-list", "--objects", "--missing=print", "--all");
    expect(revList).toMatch(/^\?[a-f0-9]{40}/m);
    expect(git(partial, "rev-parse", "HEAD")).toBe(base);

    // 3. Configure the real signed Bosund writer over the blobless clone and loopback relay.
    const fakeSecret = "local-partial-clone-checkout-secret";
    const gh = join(f.dir, "stub-gh");
    await Bun.write(gh, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "auth") {
  console.log(${JSON.stringify(fakeSecret)});
} else {
  const record = { nameWithOwner: "Fixture/Repo", pullRequest: { number: 7, headRefOid: ${JSON.stringify(head)} } };
  await Bun.write(Bun.stdout, "HTTP/2.0 200\\r\\n\\r\\n" + JSON.stringify({ data: { repository: record } }));
}
`);
    chmodSync(gh, 0o700);
    let fetches = 0;
    let switches = 0;
    f.project.path = partial;
    const project = { ...f.project, name: "Partial Clone Project", remote: `github.com/${repo}` };
    const inventory: DiscoveryInventory = {
      async refreshRuntimes() { return []; },
      inventory: () => [], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "partial-clone-fixture",
    };
    await f.bosund({
      projects: { resolve: id => id === project.id ? project : undefined, list: () => [project] },
      discovery: { name: machineName, inventory },
      github: { executable: gh, env: { HOME: f.dir } },
      prCheckoutFixtureRunner: async (argv, env, limit, timeout, cwd, prepare, keepStdoutNulRecord) => {
        if (argv.includes("fetch")) fetches++;
        if (argv.includes("checkout")) switches++;
        return runBoundedGh(argv, env, limit, timeout, cwd, prepare, keepStdoutNulRecord);
      },
    });
    const thread = await f.createThread();

    // 4. Legacy client without refusalDetails opt-in gets a generic unavailable refusal (no detail field).
    const legacyId = await f.client.command({
      op: "pr.checkout", thread, repo, number: 7, expectedHeadSha: head,
      origin: "user", expiresAt: Date.now() + 40_000,
    });
    await f.client.result(legacyId, 8_000);
    const legacyReply = f.client.replies.get(legacyId)![0]!.body;
    expect(legacyReply).not.toHaveProperty("detail");
    expect(parsePrCheckoutReply(legacyReply, thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect([fetches, switches]).toEqual([0, 0]);

    // 5. Connect the real desktop client LiveSession / CommandDataSource and exercise negotiated refusal end to end.
    const reader = f.client.keys;
    f.client.disconnect();
    const secrets = new Map([
      ["device-signing-key", b64u(reader.sign.seed)],
      ["device-encryption-key", b64u(reader.box.secretKey)],
    ]);
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        getSetting: store.getSetting.bind(store),
        setSetting: store.setSetting.bind(store),
        async acceptFrame(threadId, author, boot, n, at, now) {
          return acceptFrame({ thread: threadId, author, boot, n, at, now });
        },
      },
      secureStore: {
        async get(key) { return secrets.get(key) ?? null; },
        async set(key, value) { secrets.set(key, value); },
      },
    });
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    live.start();
    const { source } = live;

    await waitFor(async () => (await source.threads()).find(row => row.id === thread), "verified thread");
    const machine = await waitFor(async () => {
      const entry = (await source.machines()).find(row => row.id === f.machine.device);
      return entry?.online && entry.prCheckoutRefusalDetails === true ? entry : undefined;
    }, "verified machine advertising prCheckoutRefusalDetails");
    expect(machine.name).toBe(machineName);

    let confirmedBinding: { thread: string; writer: string; repo: string; number: number; expectedHeadSha: string } | undefined;
    let caught: unknown;
    try {
      await source.checkoutPullRequest!(thread, { repo, number: 7, expectedHeadSha: head }, async binding => {
        confirmedBinding = binding;
        return true;
      });
    } catch (error) {
      caught = error;
    }
    expect(confirmedBinding).toEqual({
      thread, writer: f.machine.device, repo, number: 7, expectedHeadSha: head,
    });
    expect(caught).toMatchObject({ code: "unavailable", detail: "partial_clone" });

    // 6. Exercise the desktop client refusal mapper (same path createPrCheckout invokes on error).
    const code = caught instanceof Error && "code" in caught && typeof caught.code === "string" ? caught.code : undefined;
    const detail = checkoutDetailOf(caught);
    expect(detail).toBe("partial_clone");
    const mapped = checkoutFailure(code, { machine: machine.name, repo, number: 7, title: "Partial clone thread", detail });
    expect(mapped).toEqual({
      title: "没有检出",
      text: `部分克隆的仓库无法检出：${machineName} 上的 ${repo} 是部分克隆（缺少部分文件内容），Bosun 不能在其中检出 PR。工作区没有被改动。请在 ${machineName} 上自己检出这个 PR，或在这个仓库的完整克隆项目里新开线程再试。\n线程：Partial clone thread`,
      refresh: false,
      uncertain: false,
    });

    // 7. Confirm zero fetches/switches, untouched HEAD/worktree, and no secret or path leakage in logs.
    expect([fetches, switches]).toEqual([0, 0]);
    expect(git(partial, "rev-parse", "HEAD")).toBe(base);
    expect(git(partial, "status", "--porcelain")).toBe("");
    expect(await Bun.file(join(partial, "history.txt")).text()).toBe("current base content\n");
    expect(f.logs.join("\n")).not.toContain(fakeSecret);
    expect(f.logs.join("\n")).not.toContain(partial);
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 25_000);
