import { expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { addEntry, buildCommand, createDevice, DeviceList, deviceSigner, joinRequest, openCommand, revokeEntry } from "@bosun/identity";
import { commandDigest, resultCommandId } from "@bosun/protocol";
import { TestClient, fixture, until, type Fixture } from "../testing/e2e.ts";
import { PR_ITEM } from "./watchers.ts";

const repo = "fixture/pr";
const number = 42;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const branch = "preview";
const marker = "unique private diff fixture";
const patchHeader = "diff --git a/script.ts b/script.ts\n--- a/script.ts\n+++ b/script.ts\n@@ -0,0 +1 @@\n";
const patchText = `${patchHeader}+${marker}\n`;

async function fakeGitHub(f: Fixture) {
  for (const args of [
    ["init", `--initial-branch=${branch}`],
    ["remote", "add", "origin", `https://github.com/${repo}.git`],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: f.project.path });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  const executable = join(f.dir, "fake-gh");
  const state = join(f.dir, "fake-gh.json");
  const trace = join(f.dir, "fake-gh.calls");
  const compareStarted = join(f.dir, "compare-started");
  const compareRelease = join(f.dir, "compare-release");
  const base = {
    number, url: `https://github.com/${repo}/pull/${number}`, title: "Fixture PR", state: "OPEN", isDraft: false,
    headRefName: branch, headRefOid: headSha, baseRefName: "main", baseRefOid: baseSha,
    isCrossRepository: false, mergeStateStatus: "CLEAN",
    changedFiles: 1, additions: 1, deletions: 0,
    commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: { contexts: { nodes: [
      { name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://example.test/unit" },
    ] } } } }] },
  };
  await Bun.write(executable, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(argv) + "\\n");
const state = await Bun.file(${JSON.stringify(state)}).json();
switch (argv.at(-1)) {
  case "graphql":
    console.log(JSON.stringify({ data: { repository: { pullRequest: state.pr } } }));
    break;
  case "repos/${repo}/pulls":
    const open = argv.includes("state=open");
    const numbers = (open ? state.open : state.closed) ?? ((state.pr.state === "OPEN") === open ? [${number}] : []);
    console.log(JSON.stringify(numbers.map(number => ({ repo: "${repo}", number }))));
    break;
  case "repos/${repo}/compare/${baseSha}...${headSha}":
    if (!argv.includes("GET") || !argv.includes("Accept: application/vnd.github.diff")) process.exit(2);
    if (state.hold) {
      await Bun.write(${JSON.stringify(compareStarted)}, "started");
      while (!existsSync(${JSON.stringify(compareRelease)})) await Bun.sleep(10);
    }
    await Bun.write(Bun.stdout, Buffer.concat([
      Buffer.from("HTTP/2.0 " + (state.status ?? "200 OK") + "\\r\\nContent-Type: application/vnd.github.diff\\r\\n" +
        (state.headers ?? "") + "\\r\\n"),
      Buffer.from(state.patch, "base64"),
    ]));
    break;
  default:
    process.exit(2);
}
`);
  chmodSync(executable, 0o700);
  const set = (pr: object = {}, diff: string | Buffer = patchText, response: {
    hold?: boolean; status?: string; headers?: string; open?: number[]; closed?: number[];
  } = {}) =>
    Bun.write(state, JSON.stringify({ pr: { ...base, ...pr }, patch: Buffer.from(diff).toString("base64"), ...response }));
  await set();
  return {
    set, base, executable, compareStarted, compareRelease,
    calls: async (): Promise<string[][]> => (await Bun.file(trace).text()).trim().split("\n").map((line) => JSON.parse(line)),
  };
}

test("uses a verified project to return sealed PR detail and checks to the exact signed relay requester", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeGitHub(f);
    const { bosund, identity, store } = await f.bosund({ github: { executable: fake.executable } });
    const thread = await f.createThread();
    const viewer = createDevice("client");
    const entry = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(viewer, f.account), Date.now());
    f.client.list.append(entry);
    await f.client.publish(entry);
    const reader = new TestClient(viewer, () => f.relay.port!, f.machine, f.client.list, true);
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await reader.connect();
    await peer.connect();
    try {
      const request = { op: "pr.detail", thread };
      expect(await peer.call(request)).toMatchObject({ outcome: "rejected", reason: "not_client" });
      expect(await reader.call({ ...request, repo })).toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(await reader.call({ ...request, thread: f.newThread().thread })).toMatchObject({ outcome: "rejected", reason: "not_found" });
      const response = await reader.call(request);
      const result = store.ledger(viewer.device, response.id)!;
      const opened = openCommand(JSON.parse(result.result!), { list: f.client.list, me: viewer });
      expect(opened.envelope).toMatchObject({
        from: f.machine.device, to: viewer.device, id: resultCommandId({ from: viewer.device, to: f.machine.device, id: response.id }),
      });
      expect(opened.body).toMatchObject({
        replyTo: response.id, thread, outcome: "accepted",
        pr: { repo, number, headSha, title: fake.base.title },
      });
      expect(() => openCommand(JSON.parse(result.result!), { list: f.client.list, me: f.client.keys })).toThrow();
      expect(f.client.replies.has(response.id)).toBeFalse();
      expect(result.result).not.toContain(fake.base.title);
      expect(store.readScope(viewer.device, response.id)).toMatchObject({ kind: "pr", thread, root: f.project.path });

      const legacyId = "cmd_legacy_pr";
      const legacyResultId = resultCommandId({ from: viewer.device, to: f.machine.device, id: legacyId });
      const legacyResult = identity.buildCommand(viewer.device, legacyResultId, { ...opened.body, replyTo: legacyId });
      store.recordCommand({
        sender: viewer.device, id: legacyId, digest: commandDigest(request), outcome: "accepted:applied",
        resultId: legacyResultId, result: JSON.stringify(legacyResult),
      }, Date.now());
      await reader.command(request, { id: legacyId });
      const check = await reader.call({ op: "pr.checks", thread });
      expect(reader.replies.get(check.id)![0]!.body.pr).toEqual({
        headSha, checks: [{ name: "unit", state: "SUCCESS", url: "https://example.test/unit" }],
      });
      expect(reader.replies.has(legacyId)).toBeFalse();

      // An exact replay can only reuse its original sealed result. Losing the project also blocks a new read.
      await until(() => store.ledger(viewer.device, response.id)?.resultQueued === true);
      const original = f.project.path;
      f.project.path = join(f.dir, "moved");
      const duplicate = buildCommand({ list: reader.list, from: viewer, to: f.machine.device, id: response.id, body: request });
      await bosund.handleCommand({ ...duplicate });
      expect(store.ledger(viewer.device, response.id)).toMatchObject({ resultQueued: true, result: result.result });
      expect(await reader.call(request)).toMatchObject({ outcome: "rejected", reason: "not_found" });
      f.project.path = original;
      await bosund.handleCommand({ ...duplicate });
      expect(store.ledger(viewer.device, response.id)?.result).toBe(result.result);

      const interrupted = "cmd_interrupted_pr";
      store.recordProgress(viewer.device, interrupted, commandDigest(request), thread, { kind: "pr_read" }, Date.now());
      expect(await reader.call(request, { id: interrupted })).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      store.recordProgress(viewer.device, "cmd_expired_pr", commandDigest(request), thread, { kind: "pr_read" }, cutoff - 1);
      store.recordProgress(viewer.device, "cmd_retained_pr", commandDigest(request), thread, { kind: "pr_read" }, cutoff);
      store.pruneCommands(cutoff);
      expect(store.pendingCommand(viewer.device, "cmd_expired_pr")).toBeNull();
      expect(store.pendingCommand(viewer.device, "cmd_retained_pr")?.progress.kind).toBe("pr_read");
      expect(f.logs.join("\n")).not.toContain(fake.base.title);
    } finally {
      reader.disconnect();
      peer.disconnect();
    }
  } finally {
    await f.cleanup();
  }
});

test("bounds PR summary and check metadata before sealing and publishing", async () => {
  const f = await fixture();
  try {
    const fake = await fakeGitHub(f);
    // GitHub strings are untrusted. Use multibyte output whose UTF-16 length is below the byte budget.
    const size = "文".repeat(36 * 1024);
    await fake.set({ title: size });
    await f.bosund({ github: { executable: fake.executable } });
    const thread = await f.createThread();
    const detail = await f.client.call({ op: "pr.detail", thread });
    expect(detail).toMatchObject({ outcome: "rejected", reason: "too_large" });
    expect(f.client.replies.get(detail.id)![0]!.body.pr).toBeUndefined();
    const snapshot = await f.client.waitFor(thread, ({ item }) => item === PR_ITEM);
    expect(snapshot.data).toMatchObject({ snapshot: null, syncError: "too_large" });
    expect(await f.client.call({ op: "pr.checks", thread })).toMatchObject({ outcome: "accepted" });
  } finally {
    await f.cleanup();
  }
});

test("private PR diff matches the canonical target and returns only a complete bounded comparison", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeGitHub(f);
    await f.bosund({ github: { executable: fake.executable, env: { HOME: f.dir, GH_CONFIG_DIR: f.dir } } });
    const thread = await f.createThread();
    const request = { op: "pr.diff", thread, repo, number, expectedHeadSha: headSha };
    expect(await f.client.call({ ...request, repo: "other/repo" })).toMatchObject({ reason: "not_found" });
    expect(await f.client.call({ ...request, repo: "Fixture/pr" })).toMatchObject({ reason: "invalid" });
    expect(await f.client.call({ ...request, number: 17 })).toMatchObject({ reason: "not_found" });
    expect(await f.client.call({ ...request, thread: f.newThread().thread })).toMatchObject({ reason: "not_found" });
    expect(await f.client.call({ ...request, expectedHeadSha: baseSha })).toMatchObject({ reason: "stale" });
    expect(await f.client.call({ ...request, expectedHeadSha: "--hostname=invalid" })).toMatchObject({ reason: "invalid" });
    expect(await f.client.call({ ...request, path: "script.ts" })).toMatchObject({ reason: "invalid" });
    expect((await fake.calls()).some((argv) => argv.at(-1)?.includes("/compare/"))).toBeFalse();

    const diff = await f.client.call(request);
    expect(f.client.replies.get(diff.id)![0]!.body.pr).toEqual({ repo, number, headSha, baseSha, diff: patchText });
    expect(f.client.bodies(thread).some(({ data }) => JSON.stringify(data).includes(marker))).toBeFalse();
    expect(f.logs.join("\n")).not.toContain(marker);
    expect((await fake.calls()).find((argv) => argv.at(-1)?.includes("/compare/"))?.slice(-2))
      .toEqual(["--", `repos/${repo}/compare/${baseSha}...${headSha}`]);

    await fake.set({}, patchText + "文".repeat(33 * 1024));
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "too_large" });
    await fake.set({}, patchText + "Z".repeat(128 * 1024));
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "too_large" });
    await fake.set({}, `${patchHeader}+${"\\".repeat(52 * 1024)}\n`);
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "too_large" });
    await fake.set({ changedFiles: 0, additions: 0 }, "");
    const empty = await f.client.call(request);
    expect(f.client.replies.get(empty.id)![0]!.body.pr).toEqual({ repo, number, headSha, baseSha, diff: "" });
    await fake.set({ changedFiles: 2 });
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await fake.set({ additions: 2 });
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await fake.set({}, patchHeader);
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await fake.set({}, patchText, { status: "206 Partial Content" });
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await fake.set({}, patchText, { headers: "Content-Length: 9999\r\n" });
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await fake.set({}, Buffer.concat([Buffer.from(patchText), Buffer.from([0xff])]));
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unsupported_content" });
    await fake.set({ baseRefOid: "branch-moving" });
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    const moved = { headRefOid: baseSha, commits: { nodes: [{ commit: { oid: baseSha } }] } };
    await fake.set(moved);
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "stale" });
  } finally {
    await f.cleanup();
  }
});

test("private PR diff is requester-only and checks checkout before delivery and authorization on replay", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeGitHub(f);
    const { bosund, identity, store } = await f.bosund({ github: { executable: fake.executable, env: { HOME: f.dir, GH_CONFIG_DIR: f.dir } } });
    const thread = await f.createThread();
    const viewer = createDevice("client");
    const signer = deviceSigner(f.client.keys);
    const entry = addEntry(f.client.list, signer, joinRequest(viewer, f.account), Date.now());
    f.client.list.append(entry);
    await f.client.publish(entry);
    const reader = new TestClient(viewer, () => f.relay.port!, f.machine, f.client.list, true);
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await reader.connect();
    await peer.connect();
    try {
      const request = { op: "pr.diff", thread, repo, number, expectedHeadSha: headSha };
      expect(await peer.call(request)).toMatchObject({ outcome: "rejected", reason: "not_client" });
      const wrongRecipient = buildCommand({ list: reader.list, from: viewer, to: f.peer.device, id: "cmd_pr_other_writer", body: request });
      await bosund.handleCommand({ ...wrongRecipient });
      expect(store.ledger(viewer.device, wrongRecipient.id)).toBeNull();
      const invalidList = new DeviceList(f.account);
      for (const member of reader.list.entries) invalidList.append(member);
      const checkpoint = invalidList.checkpoint();
      invalidList.checkpoint = () => ({ ...checkpoint, seq: -1 });
      expect(await reader.call(request, { list: invalidList })).toMatchObject({ outcome: "rejected", reason: "invalid" });

      const accepted = await reader.call(request);
      const ledger = store.ledger(viewer.device, accepted.id)!;
      expect(ledger.result).not.toContain(marker);
      const opened = openCommand(JSON.parse(ledger.result!), { list: reader.list, me: viewer });
      expect(opened.envelope).toMatchObject({
        from: f.machine.device, to: viewer.device, id: resultCommandId({ from: viewer.device, to: f.machine.device, id: accepted.id }),
      });
      expect(opened.body).toMatchObject({ thread, pr: { repo, number, headSha, baseSha, diff: patchText } });
      expect(() => openCommand(JSON.parse(ledger.result!), { list: reader.list, me: f.client.keys })).toThrow();
      expect(f.client.replies.has(accepted.id)).toBeFalse();
      expect(store.readScope(viewer.device, accepted.id)).toMatchObject({ kind: "pr", thread, epoch: 0, root: f.project.path });
      await until(() => store.ledger(viewer.device, accepted.id)?.resultQueued === true);

      await fake.set({}, patchText, { hold: true });
      const pending = reader.call(request);
      await until(() => existsSync(fake.compareStarted));
      const git = Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/other/repo.git"], { cwd: f.project.path });
      expect(git.exitCode).toBe(0);
      await Bun.write(fake.compareRelease, "release");
      const rejected = await pending;
      expect(rejected).toMatchObject({ outcome: "rejected", reason: "not_found" });
      expect(reader.replies.get(rejected.id)![0]!.body.pr).toBeUndefined();

      const exactReplay = buildCommand({ list: reader.list, from: viewer, to: f.machine.device, id: accepted.id, body: request });
      const rewind = revokeEntry(f.client.list, signer, viewer.device, Date.now());
      f.client.list.append(rewind);
      await f.client.publish(rewind);
      await until(() => !identity.list.isActive(viewer.device));
      const calls = await fake.calls();
      await bosund.handleCommand({ ...exactReplay });
      expect(await fake.calls()).toEqual(calls);
      expect(store.ledger(viewer.device, accepted.id)).toMatchObject({ resultQueued: true, result: ledger.result });
    } finally {
      reader.disconnect();
      peer.disconnect();
    }
  } finally {
    await f.cleanup();
  }
});

test("private PR diff resolves the current tracked PR both before acquisition and before delivery", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeGitHub(f);
    const closed = { state: "CLOSED", closedAt: new Date().toISOString() };
    await fake.set(closed);
    await f.bosund({ github: { executable: fake.executable, env: { HOME: f.dir, GH_CONFIG_DIR: f.dir } } });
    const thread = await f.createThread();
    const snapshot = await f.client.waitFor(thread, ({ item }) => item === PR_ITEM);
    expect(snapshot.data).toMatchObject({ snapshot: { number, headSha, state: "CLOSED" } });
    const request = { op: "pr.diff", thread, repo, number, expectedHeadSha: headSha };

    // The old PR still has the same branch and head, but the branch now tracks an open PR.
    await fake.set(closed, patchText, { open: [number + 1] });
    expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "not_found" });
    expect((await fake.calls()).some(args => args.at(-1)?.includes("/compare/"))).toBeFalse();

    await fake.set(closed, patchText, { hold: true });
    const pending = f.client.call(request);
    await until(() => existsSync(fake.compareStarted));
    await fake.set(closed, patchText, { open: [number + 1] });
    await Bun.write(fake.compareRelease, "release");
    const rejected = await pending;
    expect(rejected).toMatchObject({ outcome: "rejected", reason: "not_found" });
    expect(f.client.replies.get(rejected.id)![0]!.body.pr).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});
