import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountId, claudeAccountKey } from "../../inventory/accounts.ts";
import { NativeSessionMissing } from "../types.ts";
import { openClaudeAdapter } from "./adapter.ts";
import { readClaudeHistory } from "./history.ts";
import { claudeLaunchEnv } from "./launch.ts";

async function writeTranscript(state: string, cwd: string, session: string, {
  project = cwd.replace(/[^A-Za-z0-9]/g, "-"), recordedCwd = cwd, recordedSession = session, owner,
}: { project?: string; recordedCwd?: string; recordedSession?: string; owner?: string } = {}) {
  const uuid = crypto.randomUUID();
  const message = {
    type: "user", uuid, parentUuid: null, sessionId: recordedSession, cwd: recordedCwd, timestamp: new Date().toISOString(),
    message: { role: "user", content: "fixture" },
  };
  const transcript = join(state, "projects", project, session + ".jsonl");
  const ownerLine = owner ? JSON.stringify({ type: "session-owner", sessionId: session, accountUuid: owner }) + "\n" : "";
  await Bun.write(transcript, ownerLine + JSON.stringify(message) + "\n");
  return uuid;
}

test("Claude validates and reads resumed sessions from the explicitly selected store", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bosun-claude-history-"));
  try {
    const cwd = join(root, "project");
    const home = join(root, "home");
    const configDir = join(root, "selected");
    await mkdir(cwd);
    const session = crypto.randomUUID();
    const project = "selected-project";
    const uuid = await writeTranscript(configDir, cwd, session, { project });
    const inherited = { HOME: home, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_PROJECT_DIR_NAME: project };
    const launchPolicy = { configDir };
    const config = {
      thread: "thr_fixture", cwd, runtimeGen: "fixture", resume: session, executable: process.execPath,
      env: inherited, sink: { record() {}, frame() {} },
    };
    const daemonHome = process.env.HOME;
    const daemonConfig = process.env.CLAUDE_CONFIG_DIR;

    await expect(openClaudeAdapter(config)).rejects.toBeInstanceOf(NativeSessionMissing);
    await expect(openClaudeAdapter({ ...config, launchPolicy, env: { HOME: home } }))
      .rejects.toBeInstanceOf(NativeSessionMissing);
    await expect(openClaudeAdapter({ ...config, launchPolicy, resume: crypto.randomUUID() }))
      .rejects.toBeInstanceOf(NativeSessionMissing);
    const adapter = await openClaudeAdapter({ ...config, launchPolicy });
    try {
      expect(adapter.nativeThreadId).toBe(session);
      const job = { kind: "messages", session, cwd } as const;
      expect(await readClaudeHistory(claudeLaunchEnv(inherited), job)).toEqual([]);
      expect(await readClaudeHistory(claudeLaunchEnv(inherited, launchPolicy), job))
        .toEqual([expect.objectContaining({ type: "user", uuid, session_id: session })]);
      expect(process.env.HOME).toBe(daemonHome);
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(daemonConfig);
    } finally {
      await adapter.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty inherited config directory cannot redirect the default history lookup", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bosun-claude-empty-config-"));
  try {
    const home = join(root, "home");
    const cwd = join(root, "project");
    await mkdir(cwd);
    const session = crypto.randomUUID();
    const uuid = await writeTranscript(join(home, ".claude"), cwd, session);
    const child = Bun.spawn([process.execPath, "-e", `
      import { readClaudeHistory } from './history.ts';
      import { claudeLaunchEnv } from './launch.ts';
      const [session, cwd] = process.argv.slice(1);
      const env = claudeLaunchEnv(process.env);
      const exists = await readClaudeHistory(env, { kind: 'exists', session, cwd });
      const [message] = await readClaudeHistory(env, { kind: 'messages', session, cwd });
      console.log(JSON.stringify({ exists, uuid: message?.uuid, configDir: process.env.CLAUDE_CONFIG_DIR }));
    `, session, cwd], {
      cwd: import.meta.dir, env: { HOME: home, CLAUDE_CONFIG_DIR: "" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, output, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(output)).toEqual({ exists: true, uuid, configDir: "" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy Claude binding repair rejects ambiguous sessions and account or profile switches", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bosun-claude-legacy-"));
  try {
    const home = join(root, "home");
    const cwd = join(root, "project");
    const otherCwd = join(root, "other-project");
    const state = join(home, ".claude");
    const legacy = join(root, "old-binding");
    await mkdir(cwd);
    await mkdir(otherCwd);
    const owner = "fixture-owner";
    const account = accountId("claude", claudeAccountKey(owner));
    const resume = crypto.randomUUID();
    const config = {
      thread: "thr_fixture", cwd, runtimeGen: "fixture", resume, executable: process.execPath,
      env: { HOME: home, CLAUDE_CONFIG_DIR: "../old-binding" }, nativeStateKey: state, account,
      expectedSession: { state: legacy, account, allowLegacyClaudeState: true as const },
      sink: { record() {}, frame() {} },
    };
    const denied = (overrides = {}) => expect(openClaudeAdapter({ ...config, ...overrides }))
      .rejects.toBeInstanceOf(NativeSessionMissing);
    await denied(); // No transcript in the default store.
    const alternate = join(root, "alternate-profile");
    await writeTranscript(alternate, cwd, resume, { owner });
    await mkdir(state, { recursive: true });
    const projects = join(state, "projects");
    await symlink(join(alternate, "projects"), projects, "dir");
    await denied(); // The SDK lookup can see this transcript, but it belongs to another store.
    await unlink(projects);
    await writeTranscript(state, cwd, resume, { recordedCwd: "" });
    await denied();
    await writeTranscript(state, cwd, resume, { recordedCwd: otherCwd });
    await denied();
    await writeTranscript(state, cwd, resume, { recordedSession: crypto.randomUUID() });
    await denied();
    await writeTranscript(state, cwd, resume, { owner: "other-owner" });
    await denied();
    await writeTranscript(state, cwd, resume, { owner });
    const adapter = await openClaudeAdapter(config);
    expect(adapter.nativeThreadId).toBe(resume);
    expect(adapter.nativeStateKey).toBe(state);
    expect(adapter.legacyNativeStateKey).toBe(legacy);
    await adapter.close();

    await denied({ env: { HOME: home } });
    await denied({ account: "different-account" });
    await denied({ account: undefined, expectedSession: { ...config.expectedSession, account: null } });
    await denied({ expectedSession: { state: legacy, account } });
    await denied({ launchPolicy: { configDir: state } });
    await writeTranscript(legacy, otherCwd, resume);
    await denied(); // A transcript with this ID in the previous store makes the binding ambiguous.
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
