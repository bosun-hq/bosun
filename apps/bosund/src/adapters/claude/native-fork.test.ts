import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, realpath, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeNativeFork, type NativePrefix } from "./native-fork.ts";

async function fixture(run: (fx: {
  cwd: string; state: string; directory: string; session: string; path: string; now: number;
}) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bosun-claude-fork-"));
  try {
    const cwd = join(root, "project");
    const state = join(root, "claude");
    const directory = join(state, "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(cwd);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const session = crypto.randomUUID();
    await run({ cwd, state, directory, session, path: join(directory, `${session}.jsonl`), now: Date.now() });
  } finally { await rm(root, { recursive: true, force: true }); }
}

function rows(cwd: string, session: string) {
  const first = crypto.randomUUID();
  const timestamp = new Date(Date.now() - 15 * 60_000).toISOString();
  return [
    { type: "user", uuid: first, parentUuid: null, sessionId: session, cwd, timestamp,
      message: { role: "user", content: "fixture prompt" } },
    { type: "assistant", uuid: crypto.randomUUID(), parentUuid: first, logicalParentUuid: first, sessionId: session, cwd,
      timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "fixture reply" }] } },
    { type: "assistant", uuid: crypto.randomUUID(), parentUuid: first, sessionId: session, cwd,
      timestamp, requestSessionId: crypto.randomUUID(), message: { role: "assistant", content: [{ type: "text", text: "fixture prior request" }] } },
  ];
}

async function write(path: string, history: unknown[], now: number): Promise<NativePrefix> {
  const text = history.map(row => JSON.stringify(row)).join("\n") + "\n";
  await Bun.write(path, text);
  await utimes(path, now / 1000, now / 1000);
  return { highWater: history.length, prefixDigest: new Bun.CryptoHasher("sha256").update(text).digest("hex") };
}

test("the pinned no-turn SDK remaps both IDs and links, publishing one verified private local fork", async () => {
  await fixture(async ({ cwd, state, directory, session, path, now }) => {
    const history = rows(cwd, session);
    const pin = await write(path, history, now - 15 * 60_000);
    const original = await Bun.file(path).bytes();
    const provider = claudeNativeFork({ CLAUDE_CONFIG_DIR: state }, "/fixture/claude", async () => null, async () => true);
    const before = await provider.scan(cwd, now);
    const file = before.files.get(session)!;
    const snapshot = await provider.source(file, session, cwd, pin);
    const marker = `Bosun fork ${crypto.randomUUID()}`;
    const id = await provider.fork(snapshot, session, cwd, before.directory, marker, async () => {
      await provider.source(file, session, cwd, pin);
    });
    expect(id).not.toBe(session);
    expect(await readdir(directory)).toHaveLength(2);
    expect(await Bun.file(path).bytes()).toEqual(original);
    const after = await provider.scan(cwd, now);
    const candidate = after.files.get(id)!;
    expect(await provider.matches(candidate, snapshot, session, marker)).toBe(true);
    expect(await provider.matches(candidate, snapshot, session, "different marker")).toBe(false);
    const parsed = (await Bun.file(candidate.path).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(parsed[0]).toMatchObject({ isSidechain: false });
    expect(parsed[1]).toMatchObject({ isSidechain: false, requestSessionId: session });
    expect(parsed[2]).toMatchObject({ isSidechain: false, requestSessionId: history[2]!.requestSessionId });
    for (const changes of [
      { isSidechain: true },
      { requestSessionId: id },
      { requestSessionId: undefined },
      { logicalParentUuid: null },
      { message: { role: "assistant", content: [{ type: "text", text: "changed reply" }] } },
    ]) {
      const modified = [...parsed];
      modified[1] = { ...parsed[1], ...changes };
      await write(candidate.path, modified, now);
      const changed = (await provider.scan(cwd, now)).files.get(id)!;
      expect(await provider.matches(changed, snapshot, session, marker)).toBe(false);
    }
  });
});

test("Claude strict comparison refuses edited prefixes or unapproved metadata changes before publishing", async () => {
  await fixture(async ({ cwd, state, directory, session, path, now }) => {
    const history = rows(cwd, session);
    const pin = await write(path, history, now - 15 * 60_000);
    const provider = claudeNativeFork({ CLAUDE_CONFIG_DIR: state }, "/fixture/claude", async () => null, async () => true);
    const before = await provider.scan(cwd, now);
    await expect(provider.source(before.files.get(session)!, session, cwd, { ...pin, highWater: 1 })).rejects.toThrow("unavailable");
    for (const changes of [
      { isSidechain: true },
      { isSidechain: null },
      { requestSessionId: "malformed" },
      { requestSessionId: null },
      { forkedFrom: { sessionId: session, messageUuid: history[1]!.uuid } },
    ]) {
      const unsupported = await write(path, [history[0], { ...history[1], ...changes }], now - 15 * 60_000);
      const fresh = await provider.scan(cwd, now);
      await expect(provider.source(fresh.files.get(session)!, session, cwd, unsupported)).rejects.toThrow("unavailable");
    }
    const unsupported = await write(path, [{ ...history[0], requestSessionId: session }], now - 15 * 60_000);
    const fresh = await provider.scan(cwd, now);
    await expect(provider.source(fresh.files.get(session)!, session, cwd, unsupported)).rejects.toThrow("unavailable");
    expect(await readdir(directory)).toEqual([`${session}.jsonl`]);
  });
});

test("old Claude rollouts do not consume the current fork candidate budget", async () => {
  await fixture(async ({ cwd, state, directory, session, path, now }) => {
    const old = now - 31 * 24 * 60 * 60_000;
    for (let i = 0; i < 51; i++) {
      const id = crypto.randomUUID();
      await write(join(directory, `${id}.jsonl`), rows(cwd, id), old);
    }
    const pin = await write(path, rows(cwd, session), now - 15 * 60_000);
    const provider = claudeNativeFork({ CLAUDE_CONFIG_DIR: state }, "/fixture/claude", async () => null, async () => true);
    const { files } = await provider.scan(cwd, now);
    expect([...files.keys()]).toEqual([session]);
    await expect(provider.source(files.get(session)!, session, cwd, pin)).resolves.toMatchObject({ digest: pin.prefixDigest });
  });
});
