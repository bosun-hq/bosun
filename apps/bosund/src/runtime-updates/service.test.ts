import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { bosunPaths } from "../config.ts";
import { RuntimeUpdates } from "./service.ts";
import { CLAUDE_PACKAGE, machine, type Machine } from "./testkit.ts";

let m: Machine;

beforeEach(() => {
  m = machine();
  m.nodeInstall(m.prefix);
  m.npmInstall(CLAUDE_PACKAGE, "claude", "2.0.0");
  m.npmInstall("opencode-ai", "opencode", "2.0.0");
});

afterEach(() => {
  m.cleanup();
});

test("RuntimeUpdates skips hidden non-V1 runtimes in installations and never queries updates for them", async () => {
  const bosunHome = join(m.root, "bosun-home");
  mkdirSync(bosunHome, { mode: 0o700 });
  const paths = bosunPaths(bosunHome);
  const db = new Database(paths.stateDb, { create: true });
  chmodSync(paths.stateDb, 0o600);
  const requests: string[] = [];
  let now = 1_796_074_800_000;
  try {
    const updates = new RuntimeUpdates({
      host: {
        env: m.env,
        localOff: false,
        fs: m.fs,
        brewPrefixes: [m.brew],
        appCandidates: [],
        extraDirs: () => [],
        candidates: () => ({}),
        systemRoots: { include: [], exclude: [] },
        brewSystemEnv: `${m.root}/etc/homebrew/brew.env`,
        fetch: async url => {
          requests.push(url.href);
          return new Response(JSON.stringify({ latest: "2.1.0" }));
        },
        random: () => 0,
        schedule: () => () => {},
      },
      db,
      paths,
      account: "acct_test",
      machine: "dev_test",
      now: () => now,
      runtimes: () => [
        { id: "claude", installed: true, path: `${m.prefix}/bin/claude`, version: "2.0.0" },
        { id: "opencode", installed: true, path: `${m.prefix}/bin/opencode`, version: "2.0.0" },
      ],
      projectRoots: () => [],
      changed: () => {},
      log: () => {},
    });
    updates.set(true, 0);
    updates.applied();
    await updates.refresh();
    now += 10 * 60_000 + 1;
    await updates.refresh();
    expect(requests).toEqual(["https://registry.npmjs.org/-/package/%40anthropic-ai%2Fclaude-code/dist-tags"]);
    const pub = updates.publication();
    expect(pub.updates.has("claude")).toBe(true);
    expect(pub.updates.has("opencode")).toBe(false);
    updates.stop();
  } finally {
    db.close();
  }
});
