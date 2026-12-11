import { expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes, ed25519Sign, sealBox, sha256 } from "@bosun/crypto";
import { buildCommand, threadIdOf } from "@bosun/identity";
import { b64u, parsePrCheckoutReply, type PrCheckoutRequest } from "@bosun/protocol";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { checkoutDirectoryPin, runPrCheckoutSwitch } from "./checkout.ts";
import { runBoundedGh } from "./github.ts";

const repo = "fixture/repo";
const fakeSecret = "local-fixture-checkout-secret";
const baseEnv = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, env: baseEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

async function setup(f: Fixture, submodule?: { before: string; after: string }, extraFiles = 0) {
  const root = join(f.dir, "checkout");
  const upstream = join(f.dir, "upstream");
  mkdirSync(root);
  mkdirSync(upstream);
  const setupGit = (path: string) => {
    git(path, "init", "-b", "main");
    git(path, "config", "user.email", "fixture@example.invalid");
    git(path, "config", "user.name", "Fixture");
  };
  setupGit(upstream);
  setupGit(root);
  await Bun.write(join(upstream, ".gitignore"), "ignored.txt\n");
  await Bun.write(join(upstream, "tracked"), "base\n");
  for (let index = 0; index < extraFiles; index++) {
    await Bun.write(join(upstream, `tracked-${String(index).padStart(4, "0")}.txt`), "fixture\n");
  }
  if (submodule) await Bun.write(join(upstream, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/sub.git\n');
  git(upstream, "add", "--", ".");
  if (submodule) git(upstream, "update-index", "--add", "--cacheinfo", "160000," + submodule.before + ",sub");
  git(upstream, "commit", "-m", "base");
  const base = git(upstream, "rev-parse", "HEAD");
  git(root, "fetch", "--", upstream, "refs/heads/main");
  git(root, "checkout", "-B", "main", base);
  f.project.path = root;
  await Bun.write(join(upstream, "tracked"), "PR content\n");
  await Bun.write(join(upstream, "ignored.txt"), "tracked in PR\n");
  git(upstream, "add", "-f", "--", "tracked", "ignored.txt");
  if (submodule) git(upstream, "update-index", "--cacheinfo", "160000," + submodule.after + ",sub");
  git(upstream, "commit", "-m", "PR");
  const head = git(upstream, "rev-parse", "HEAD");
  git(upstream, "update-ref", "refs/pull/7/head", head);
  git(upstream, "update-ref", "refs/pull/8/head", head);
  let remote = "github.com/" + repo;
  const mode = join(f.dir, "gh-mode");
  const gh = join(f.dir, "stub-gh");
  await Bun.write(mode, "ok");
  await Bun.write(gh, `#!${process.execPath}
const args = process.argv.slice(2);
const mode = await Bun.file(${JSON.stringify(mode)}).text();
if (["GH_TOKEN", "GH_CONFIG_DIR", "GH_HOST", "GIT_CONFIG_COUNT"].some(key => process.env[key] !== undefined)) process.exit(7);
if (args[args.indexOf("--hostname") + 1] !== "github.com") process.exit(8);
if (mode === "overflow" && args[0] !== "auth") console.error("x".repeat(16_385));
if (mode === "hang" && args[0] !== "auth") await Bun.sleep(20_000);
if (args[0] === "auth") {
  if (mode === "logged-out") process.exit(1);
  console.log(${JSON.stringify(fakeSecret)});
} else {
  const number = Number(args.find(arg => arg.startsWith("number=")).slice(7));
  const record = { nameWithOwner: mode === "mismatch" ? "different/repo" : "Fixture/Repo", pullRequest: mode === "absent" ? null : {
    number: mode === "wrong-number" ? number + 1 : number, headRefOid: mode === "head-moved" ? "a".repeat(40) : ${JSON.stringify(head)},
    headRepository: number === 8 ? { nameWithOwner: "someone/fork" } : { nameWithOwner: "Fixture/Repo" },
  } };
  await Bun.write(Bun.stdout, "HTTP/2.0 " + (mode === "404" ? 404 : 200) + "\\r\\n\\r\\n" + JSON.stringify({ data: { repository: record } }));
}
`);
  chmodSync(gh, 0o700);
  let afterFetch: (() => void | Promise<void>) | undefined;
  let beforeFetch: ((env: Record<string, string>) => void) | undefined;
  let beforeSwitch: (() => void | Promise<void>) | undefined;
  let loseSwitch = false;
  let failSwitch = false;
  let fetches = 0;
  let switches = 0;
  let offset = 0;
  const now = () => Date.now() + offset;
  const options: NonNullable<Parameters<Fixture["bosund"]>[0]> = {
    now,
    projects: {
      resolve: id => id === f.project.id ? f.project : undefined,
      list: () => [{ ...f.project, remote }],
    },
    github: { executable: gh, env: { HOME: f.dir, GH_CONFIG_DIR: f.dir, GH_TOKEN: "ignored", GH_HOST: "example.invalid" } },
    prCheckoutFixtureRunner: async (argv, env, limit, timeout, cwd, prepare, keepStdoutNulRecord) => {
      expect(argv.join(" ")).not.toContain(fakeSecret);
      expect(limit).toBe(64 * 1024);
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(argv.includes("fetch") ? 20_000 : 8_000);
      if (argv.includes("fetch")) {
        fetches++;
        expect(argv).toContain("--");
        const url = argv.indexOf("https://github.com/fixture/repo.git");
        expect(url).toBeGreaterThan(0);
        expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
        expect(env.GIT_CONFIG_VALUE_0).toContain("Authorization: Basic ");
        const local = argv.slice();
        local[url] = upstream;
        beforeFetch?.(env as Record<string, string>);
        const result = await runBoundedGh(local, { ...env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "0" }, limit, timeout, cwd);
        await afterFetch?.();
        return result;
      }
      if (argv.includes("checkout")) {
        switches++;
        await beforeSwitch?.();
        if (failSwitch) throw new Error("fixture interrupted before completing the switch");
      }
      const result = await runBoundedGh(argv, env, limit, timeout, cwd, prepare, keepStdoutNulRecord);
      if (loseSwitch && argv.includes("checkout")) throw new Error("fixture lost switch status");
      return result;
    },
  };
  const request = (thread: string, patch: Partial<PrCheckoutRequest> = {}): PrCheckoutRequest =>
    ({ op: "pr.checkout", thread, repo, number: 7, expectedHeadSha: head, origin: "user", expiresAt: now() + 40_000, ...patch });
  return {
    options, root, upstream, base, head, request, setMode: (value: string) => Bun.write(mode, value),
    get fetches() { return fetches; }, get switches() { return switches; },
    advance: (ms: number) => { offset += ms; },
    relink: (value: string) => { remote = value; },
    afterFetch: (fn?: () => void | Promise<void>) => { afterFetch = fn; },
    beforeSwitch: (fn?: () => void | Promise<void>) => { beforeSwitch = fn; },
    beforeFetch: (fn?: (env: Record<string, string>) => void) => { beforeFetch = fn; },
    loseSwitch: () => { loseSwitch = true; }, failSwitch: () => { failSwitch = true; },
  };
}

async function reply(client: TestClient, request: PrCheckoutRequest | Record<string, unknown>) {
  const id = await client.command(request as PrCheckoutRequest);
  await client.result(id, 8_000);
  const { body } = client.replies.get(id)![0]!;
  client.list.acceptCheckpoint(body.ckpt);
  return { id, result: parsePrCheckoutReply(body, request.thread as string, request.refusalDetails === true ? true : undefined) };
}

function branch(thread: string, head: string, number = 7) {
  return `bosun/pr-checkout/${thread}/${number}/${head}`;
}

test("signed checkout pins the fetched PR, scopes its result, and replays after expiry and restart", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { bosund, store } = await f.bosund(s.options);
    const thread = await f.createThread();
    const request = s.request(thread);
    const { id, result } = await reply(f.client, request);
    expect(result).toMatchObject({ outcome: "accepted", prCheckout: { repo, number: 7, headSha: s.head } });
    expect(git(s.root, "symbolic-ref", "--short", "HEAD")).toBe(branch(thread, s.head));
    expect(git(s.root, "rev-parse", "main")).toBe(s.base);
    expect(git(s.root, "remote")).toBe("");
    expect(git(s.root, "for-each-ref", "refs/bosun", "refs/remotes")).toBe("");
    expect(readdirSync(join(f.dir, "pr-checkout"))).toEqual([]);
    expect((await reply(f.client, request)).result.outcome).toBe("accepted");
    expect([s.fetches, s.switches]).toEqual([1, 1]);

    const sealed = store.ledger(f.client.keys.device, id)?.result;
    const redelivery = (body: PrCheckoutRequest) => buildCommand({
      from: f.client.keys, list: f.client.list, to: f.machine.device, id, body,
    });
    s.advance(41_000);
    await bosund.handleCommand({ ...redelivery(request) });
    await bosund.handleCommand({ ...redelivery({ ...request, number: 8 }) });
    await bosund.stop();
    const restarted = await f.bosund(s.options);
    await restarted.bosund.handleCommand({ ...redelivery(request) });
    expect(restarted.store.ledger(f.client.keys.device, id)?.result).toBe(sealed);
    expect(s.switches).toBe(1);
    expect(f.logs.join("\n")).not.toContain(fakeSecret);
    expect(f.logs.join("\n")).not.toContain(s.root);
    expect(f.client.bodies(thread).some(item => JSON.stringify(item).includes("prCheckout"))).toBe(false);
  } finally { await f.cleanup(); }
}, 20_000);

test("signed checkout validates and switches a worktree with a large index", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f, undefined, 1_600);
    expect(git(s.root, "ls-files", "--stage", "-v", "-z").length).toBeGreaterThan(64 * 1024);
    await f.bosund(s.options);
    const thread = await f.createThread();

    git(s.root, "update-index", "--assume-unchanged", "--", "tracked-1599.txt");
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "rejected", reason: "conflict" });
    expect(git(s.root, "rev-parse", "HEAD")).toBe(s.base);
    git(s.root, "update-index", "--no-assume-unchanged", "--", "tracked-1599.txt");

    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "accepted" });
    expect(git(s.root, "rev-parse", "HEAD")).toBe(s.head);
  } finally { await f.cleanup(); }
}, 20_000);

test("signed checkout refuses role, origin, deadline, unknown writer and repository mismatches", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { bosund, store } = await f.bosund(s.options);
    const thread = await f.createThread();
    const request = s.request(thread);
    const reason = async (body: Record<string, unknown>) => (await reply(f.client, body)).result;
    const wrongWriter = threadIdOf({ account: f.account, writer: f.peer.device, nonce: f.newThread().nonce });
    expect(await reason({ ...request, thread: wrongWriter })).toMatchObject({ outcome: "rejected", reason: "not_found" });
    expect(await reason({ ...request, origin: "agent" })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await reason({ ...request, path: s.root })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await reason({ ...request, repo: "other/repo" })).toMatchObject({ outcome: "rejected", reason: "not_found" });
    expect(await reason({ ...request, expiresAt: request.expiresAt + 60_000 })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await reason({ ...request, expiresAt: request.expiresAt - 40_000 })).toMatchObject({ outcome: "rejected", reason: "expired" });
    const id = "cmd_checkout_no_checkpoint";
    const header = { v: 0, t: "cmd", from: f.client.keys.device, to: f.machine.device, id, nonce: b64u(crypto.getRandomValues(new Uint8Array(24))) };
    const ct = sealBox(f.machine.box.publicKey, canonicalBytes(request));
    const sig = ed25519Sign(f.client.keys.sign.seed, sha256(canonicalBytes(header), ct));
    await bosund.handleCommand({ ...header, ct: b64u(ct), sig: b64u(sig) });
    expect(store.ledger(f.client.keys.device, id)?.outcome).toBe("rejected:missing_checkpoint");
    const scratch = await f.createThread("fake", { project: null });
    expect(await reason(s.request(scratch))).toMatchObject({ outcome: "rejected", reason: "unknown_project" });
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await peer.connect();
    try { expect((await reply(peer, request)).result).toMatchObject({ reason: "not_client" }); }
    finally { peer.disconnect(); }
    for (const [mode, code] of [["mismatch", "not_found"], ["wrong-number", "not_found"], ["absent", "not_found"],
      ["head-moved", "stale"], ["logged-out", "gh_not_logged_in"], ["404", "github_no_access"]]) {
      await s.setMode(mode!);
      expect(await reason(request)).toMatchObject({ outcome: "rejected", reason: code });
    }
    expect([s.fetches, s.switches]).toEqual([0, 0]);
    expect(git(s.root, "rev-parse", "HEAD")).toBe(s.base);
  } finally { await f.cleanup(); }
}, 20_000);

test("checkout leaves staged, unstaged, untracked, ignored, and conflicting branches alone", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    await f.bosund(s.options);
    const thread = await f.createThread();
    const reject = async () => expect((await reply(f.client, s.request(thread))).result).toMatchObject({ reason: "conflict" });
    await Bun.write(join(s.root, "tracked"), "dirty\n");
    await reject();
    git(s.root, "add", "--", "tracked");
    await reject();
    git(s.root, "restore", "--staged", "--worktree", "--", "tracked");
    await Bun.write(join(s.root, "untracked"), "local\n");
    await reject();
    rmSync(join(s.root, "untracked"));
    await Bun.write(join(s.root, ".git", "MERGE_HEAD"), s.base + "\n");
    await reject();
    rmSync(join(s.root, ".git", "MERGE_HEAD"));
    git(s.root, "branch", branch(thread, s.head), s.base);
    await reject();
    git(s.root, "branch", "-d", "--", branch(thread, s.head));
    expect([s.fetches, s.switches]).toEqual([0, 0]);
    await Bun.write(join(s.root, "ignored.txt"), "keep local data\n");
    await reject();
    expect(await Bun.file(join(s.root, "ignored.txt")).text()).toBe("keep local data\n");
    expect(git(s.root, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(s.root, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
  } finally { await f.cleanup(); }
}, 20_000);

test("checkout rejects a moved fetch, changed registration, or expired acquisition before switching", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    await f.bosund(s.options);
    const thread = await f.createThread();
    git(s.upstream, "update-ref", "refs/pull/7/head", s.base);
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ reason: "stale" });
    s.afterFetch(() => { s.relink("github.com/other/repo"); });
    expect((await reply(f.client, s.request(thread, { number: 8 }))).result).toMatchObject({ reason: "stale" });
    s.relink("github.com/" + repo);
    s.afterFetch(() => s.advance(45_000));
    expect((await reply(f.client, s.request(thread, { number: 8 }))).result).toMatchObject({ reason: "expired" });
    expect(s.switches).toBe(0);
    expect(readdirSync(join(f.dir, "pr-checkout"))).toEqual([]);
  } finally { await f.cleanup(); }
}, 20_000);

test("an in-flight duplicate joins one checkout; an uncertain switch answers only with verified evidence", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { bosund, store } = await f.bosund(s.options);
    const thread = await f.createThread();
    const request = s.request(thread, { number: 8 });
    const { promise, resolve } = Promise.withResolvers<void>();
    s.beforeSwitch(() => promise);
    s.loseSwitch();
    const id = await f.client.command(request);
    await until(() => s.switches === 1, 4_000, "one admitted switch");
    const duplicate = buildCommand({ from: f.client.keys, list: f.client.list, to: f.machine.device, id, body: request });
    let joined = false;
    const waiting = bosund.handleCommand({ ...duplicate }).then(() => { joined = true; });
    await Bun.sleep(25);
    expect(joined).toBe(false);
    resolve();
    await waiting;
    await f.client.result(id, 5_000);
    expect(parsePrCheckoutReply(f.client.replies.get(id)![0]!.body, thread)).toMatchObject({ outcome: "accepted" });
    expect([s.fetches, s.switches]).toEqual([1, 1]);
    expect(store.pendingCommand(f.client.keys.device, id)).toBeNull();
  } finally { await f.cleanup(); }
}, 20_000);

test("a possible switch with no verified evidence yields a closed indeterminate result", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    await f.bosund(s.options);
    const thread = await f.createThread();
    s.failSwitch();
    const { result } = await reply(f.client, s.request(thread));
    expect(result).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", thread });
    expect(git(s.root, "symbolic-ref", "--short", "HEAD")).toBe("main");
  } finally { await f.cleanup(); }
}, 20_000);

test("a registered isolated worktree switches without moving its project root and stays protected from cleanup", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { bosund, store } = await f.bosund(s.options);
    const thread = await f.createThread("fake", { workspace: "worktree", base: "main" });
    const cwd = store.thread(thread)!.cwd;
    expect(cwd).not.toBe(s.root);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    s.afterFetch(async () => { entered.resolve(); await release.promise; });
    const pending = reply(f.client, s.request(thread));
    void pending.catch(() => {});
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error("checkout finished before the fetch gate"); })]);
      const id = "cmd_competing_workspace_cleanup";
      const cleanup = buildCommand({ from: f.client.keys, list: f.client.list, to: f.machine.device, id,
        body: { op: "workspace_action", action: "clean_now", workspace: thread } });
      await bosund.handleCommand({ ...cleanup });
      expect(store.ledger(f.client.keys.device, id)?.outcome).toBe("rejected:busy");
    } finally { release.resolve(); }
    expect((await pending).result).toMatchObject({ outcome: "accepted" });
    expect(git(cwd, "symbolic-ref", "--short", "HEAD")).toBe(branch(thread, s.head));
    expect(git(s.root, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(s.root, "rev-parse", "bosun/" + thread)).toBe(s.base);
    await bosund.sweepWorkspaces();
    const clean = await f.client.call({ op: "workspace_action", action: "clean_now", workspace: thread });
    expect(clean).toMatchObject({ outcome: "rejected", reason: "conflict" });
    expect(git(cwd, "rev-parse", "HEAD")).toBe(s.head);
  } finally { await f.cleanup(); }
}, 20_000);

test("a worktree replaced between inspection and switch abandons the checkout", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { store } = await f.bosund(s.options);
    const thread = await f.createThread("fake", { workspace: "worktree", base: "main" });
    const cwd = store.thread(thread)!.cwd;
    s.afterFetch(() => {
      renameSync(cwd, `${cwd}-moved`);
      mkdirSync(cwd);
      cpSync(join(`${cwd}-moved`, ".git"), join(cwd, ".git"));
    });
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "rejected", reason: "stale" });
    expect(s.switches).toBe(0);
    expect(git(`${cwd}-moved`, "symbolic-ref", "--short", "HEAD")).toBe(`bosun/${thread}`);
    rmSync(cwd, { recursive: true });
    renameSync(`${cwd}-moved`, cwd);
  } finally { await f.cleanup(); }
}, 20_000);

// The stated exception: objects fetched into the verified store cannot be recalled, and nothing else changes.
test("a common directory replaced before the fetch receives only objects, and the checkout is abandoned", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    await f.bosund(s.options);
    const thread = await f.createThread();
    const common = join(s.root, ".git");
    let objects = "";
    s.beforeFetch(env => {
      objects = env.GIT_OBJECT_DIRECTORY!;
      renameSync(common, `${common}-verified`);
      cpSync(`${common}-verified`, common, { recursive: true });
    });
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "rejected", reason: "stale" });
    expect(objects).toBe(join(common, "objects"));
    expect(s.switches).toBe(0);
    expect(git(s.root, "cat-file", "-t", s.head)).toBe("commit");
    expect(git(s.root, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(readdirSync(join(f.dir, "pr-checkout"))).toEqual([]);
    rmSync(common, { recursive: true });
    renameSync(`${common}-verified`, common);
    expect(Bun.spawnSync(["git", "cat-file", "-e", s.head], { cwd: s.root, env: baseEnv }).exitCode).not.toBe(0);
  } finally { await f.cleanup(); }
}, 20_000);

test("the switch subprocess refuses a directory that is not the pinned one", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "bosun-switch-pin-")));
  try {
    git(directory, "init", "-q", "-b", "main");
    const sha = "a".repeat(40);
    const thread = "thr_" + "a".repeat(26);
    const pin = checkoutDirectoryPin(directory).split(":");
    pin[1] = String(BigInt(pin[1]!) + 1n);
    expect(await runPrCheckoutSwitch([directory, pin.join(":"), `bosun/pr-checkout/${thread}/7/${sha}`, sha, crypto.randomUUID()])).toBe(78);
    expect(git(directory, "symbolic-ref", "--short", "HEAD")).toBe("main");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("checkout refuses other runs on the shared tree and an unretained detached commit", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { store } = await f.bosund(s.options);
    const thread = await f.createThread();
    const neighbor = await f.createThread();
    const sent = await f.client.call({ op: "send", thread: neighbor, text: "hold", delivery: "new" });
    expect(sent.outcome).toBe("accepted");
    await until(() => store.items(neighbor, "run").some(item => item.status === "running"), 3_000, "neighbor running");
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ reason: "busy" });
    const running = store.items(neighbor, "run").find(item => item.status === "running")!;
    expect((await f.client.call({ op: "interrupt", thread: neighbor, run: running.item })).outcome).toBe("accepted");
    await until(() => store.items(neighbor, "run").some(item => item.status === "interrupted"), 3_000, "neighbor interrupted");
    git(s.root, "checkout", "--detach", s.base);
    git(s.root, "commit", "--allow-empty", "-m", "local detached commit");
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ reason: "conflict" });
    expect([s.fetches, s.switches]).toEqual([0, 0]);
  } finally { await f.cleanup(); }
}, 20_000);

test("an intent with a lost ledger commit reconciles after daemon restart without another switch", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { bosund, store } = await f.bosund(s.options);
    const thread = await f.createThread();
    const request = s.request(thread);
    const id = "cmd_checkout_lost_ledger";
    const envelope = buildCommand({ from: f.client.keys, list: f.client.list, to: f.machine.device, id, body: request });
    const record = store.recordCommand.bind(store);
    store.recordCommand = (entry, now, payload) => {
      if (entry.id === id) throw new Error("fixture lost commitment");
      return record(entry, now, payload);
    };
    await expect(bosund.handleCommand({ ...envelope })).rejects.toThrow("fixture lost commitment");
    expect(store.pendingCommand(f.client.keys.device, id)?.progress).toMatchObject({ kind: "pr_checkout", phase: "switching" });
    await bosund.stop();
    const orphan = join(f.dir, "pr-checkout", crypto.randomUUID());
    mkdirSync(orphan);
    git(orphan, "init", "--bare");
    git(orphan, "fetch", "--", s.upstream, "refs/pull/7/head:refs/bosun/pr-checkout/head");
    s.advance(41_000);
    const restarted = await f.bosund(s.options);
    await restarted.bosund.handleCommand({ ...envelope });
    expect(readdirSync(join(f.dir, "pr-checkout"))).toEqual([]);
    expect(restarted.store.ledger(f.client.keys.device, id)?.outcome).toBe("accepted:applied");
    expect(restarted.store.pendingCommand(f.client.keys.device, id)).toBeNull();
    expect([s.fetches, s.switches]).toEqual([1, 1]);
  } finally { await f.cleanup(); }
}, 20_000);

test("checkout refuses executable local Git config and subprocess exhaustion before any mutation", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    await f.bosund(s.options);
    const thread = await f.createThread();
    git(s.root, "config", "filter.fixture.process", "invalid-fixture-driver");
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ reason: "unavailable" });
    git(s.root, "config", "--remove-section", "filter.fixture");
    await s.setMode("overflow");
    const overflow = (await reply(f.client, s.request(thread, { refusalDetails: true }))).result;
    expect(overflow).toMatchObject({ reason: "unavailable" });
    expect(overflow).not.toHaveProperty("detail");
    await s.setMode("hang");
    expect((await reply(f.client, s.request(thread, { expiresAt: Date.now() + 1_000 }))).result)
      .toMatchObject({ reason: "expired" });
    expect([s.fetches, s.switches]).toEqual([0, 0]);
  } finally { await f.cleanup(); }
}, 20_000);

test("signed checkout classifies refused configurations only on opt-in and accepts a shallow checkout", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { bosund, store } = await f.bosund(s.options);
    const thread = await f.createThread();
    const optedIn = s.request(thread, { refusalDetails: true });
    for (const [key, detail] of [
      ["extensions.partialclone", "partial_clone"], ["Remote.X.Promisor", "partial_clone"],
      ["Core.SparseCheckout", "sparse_checkout"], ["filter.fixture.process", "git_filter"],
      ["merge.fixture.driver", "unsupported_config"],
    ] as const) {
      git(s.root, "config", key, "true");
      const { id, result } = await reply(f.client, s.request(thread));
      expect(result).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      expect(Object.keys(f.client.replies.get(id)![0]!.body).sort())
        .toEqual(["at", "ckpt", "op", "outcome", "reason", "replyTo"]);
      expect((await reply(f.client, optedIn)).result).toMatchObject({ outcome: "rejected", reason: "unavailable", detail });
      git(s.root, "config", "--unset", key);
    }
    git(s.root, "config", "filter.fixture.process", "true");
    git(s.root, "config", "Core.SparseCheckout", "true");
    git(s.root, "config", "Remote.X.Promisor", "true");
    const mixed = await reply(f.client, optedIn);
    expect(mixed.result).toMatchObject({ detail: "partial_clone" });
    const sealed = store.ledger(f.client.keys.device, mixed.id)?.result;
    expect(sealed).toBeString();
    const alternates = join(s.root, ".git", "objects", "info", "alternates");
    mkdirSync(alternates);
    expect((await reply(f.client, optedIn)).result).toMatchObject({ detail: "unsupported_config" });
    rmSync(alternates, { recursive: true });
    for (const key of ["filter.fixture.process", "Core.SparseCheckout", "Remote.X.Promisor"]) {
      git(s.root, "config", "--unset", key);
    }
    await bosund.stop();
    const restarted = await f.bosund(s.options);
    await restarted.bosund.handleCommand({ ...buildCommand({
      from: f.client.keys, list: f.client.list, to: f.machine.device, id: mixed.id, body: optedIn,
    }) });
    expect(restarted.store.ledger(f.client.keys.device, mixed.id)?.result).toBe(sealed);
    expect([s.fetches, s.switches]).toEqual([0, 0]);

    git(s.root, "fetch", "--depth=1", "--", s.upstream, s.base);
    expect(git(s.root, "rev-parse", "--is-shallow-repository")).toBe("true");
    const { id, result } = await reply(f.client, s.request(thread, { refusalDetails: true }));
    expect(result).toMatchObject({ outcome: "accepted", prCheckout: { repo, number: 7, headSha: s.head } });
    expect(f.client.replies.get(id)![0]!.body).not.toHaveProperty("detail");
  } finally { await f.cleanup(); }
}, 20_000);

test("checkout sees initialized submodule changes hidden by parent status", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const sub = join(s.root, "sub");
    const subGit = join(s.root, ".git", "modules", "sub");
    mkdirSync(sub);
    mkdirSync(join(s.root, ".git", "modules"));
    git(sub, "init", "--separate-git-dir", subGit);
    git(sub, "config", "user.email", "fixture@example.invalid");
    git(sub, "config", "user.name", "Fixture");
    await Bun.write(join(sub, "file"), "original\n");
    git(sub, "add", "--", "file");
    git(sub, "commit", "-m", "submodule");
    const gitlink = git(sub, "rev-parse", "HEAD");
    await Bun.write(join(s.root, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/sub.git\n');
    git(s.root, "add", "--", ".gitmodules");
    git(s.root, "update-index", "--add", "--cacheinfo", "160000," + gitlink + ",sub");
    git(s.root, "commit", "-m", "register synthetic submodule");
    await Bun.write(join(sub, "file"), "local edit\n");
    await f.bosund(s.options);
    const thread = await f.createThread();
    git(sub, "config", "Remote.X.Promisor", "true");
    const unsafeSubmodule = (await reply(f.client, s.request(thread, { refusalDetails: true }))).result;
    expect(unsafeSubmodule).toMatchObject({ reason: "unavailable" });
    expect(unsafeSubmodule).not.toHaveProperty("detail");
    git(sub, "config", "--unset", "Remote.X.Promisor");
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "rejected", reason: "conflict" });
    expect([s.fetches, s.switches]).toEqual([0, 0]);
    expect(await Bun.file(join(sub, "file")).text()).toBe("local edit\n");
  } finally { await f.cleanup(); }
}, 20_000);

test("a non-recursive checkout can leave a clean initialized submodule at its original gitlink", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const source = join(f.dir, "submodule-source");
    mkdirSync(source);
    git(source, "init", "-b", "main");
    git(source, "config", "user.email", "fixture@example.invalid");
    git(source, "config", "user.name", "Fixture");
    git(source, "commit", "--allow-empty", "-m", "original submodule");
    const before = git(source, "rev-parse", "HEAD");
    git(source, "commit", "--allow-empty", "-m", "updated submodule");
    const after = git(source, "rev-parse", "HEAD");
    const s = await setup(f, { before, after });
    const sub = join(s.root, "sub");
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(s.root, ".git", "modules"));
    git(sub, "init", "--separate-git-dir", join(s.root, ".git", "modules", "sub"));
    git(sub, "fetch", "--", source, "refs/heads/main");
    git(sub, "checkout", "--detach", before);
    await f.bosund(s.options);
    const thread = await f.createThread();
    expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "accepted" });
    expect(git(s.root, "rev-parse", "HEAD")).toBe(s.head);
    expect(git(sub, "rev-parse", "HEAD")).toBe(before);
    expect(git(sub, "status", "--porcelain")).toBe("");
  } finally { await f.cleanup(); }
}, 20_000);

test("checkout from either kind of attacher refuses before fetching or changing refs", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { store } = await f.bosund(s.options);
    const owner = await f.createThread("fake", { workspace: "worktree" });
    const linked = join(f.dir, "user-worktree");
    git(s.root, "worktree", "add", "-b", "user-worktree", linked);
    const listing = await f.client.call({ op: "project_workspaces", project: f.project.id });
    const listed = listing.projectWorkspaces!.worktrees;
    const linkedId = listed.find(row => row.branch === "refs/heads/user-worktree")!.worktree;
    const managed = store.thread(owner)!.cwd;
    const refs = git(s.root, "for-each-ref");
    for (const [worktree, path] of [[owner, managed], [linkedId, linked]] as const) {
      const thread = await f.createThread("fake", { workspace: "attach", worktree });
      const head = git(path, "symbolic-ref", "HEAD");
      expect((await reply(f.client, s.request(thread))).result).toMatchObject({ outcome: "rejected", reason: "conflict" });
      expect(git(path, "symbolic-ref", "HEAD")).toBe(head);
      expect(git(s.root, "for-each-ref")).toBe(refs);
      expect([s.fetches, s.switches]).toEqual([0, 0]);
    }
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("a running attacher makes its owner's checkout busy before fetch", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const s = await setup(f);
    const { store } = await f.bosund(s.options);
    const owner = await f.createThread("fake", { workspace: "worktree" });
    const attacher = await f.createThread("fake", { workspace: "attach", worktree: owner });
    expect(await f.client.call({ op: "send", thread: attacher, text: "hold", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await until(() => store.items(attacher, "run").some(item => item.status === "running"), 3_000, "attacher running");
    expect((await reply(f.client, s.request(owner))).result).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect([s.fetches, s.switches]).toEqual([0, 0]);
  } finally {
    await f.cleanup();
  }
}, 20_000);
