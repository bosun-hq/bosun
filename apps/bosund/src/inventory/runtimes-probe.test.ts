// The two sign-in probes that must not overstate: Claude Code's account is read from the one home a launch uses, and a
// Codex API-key login is not reported as signed in. No runtime command or credential is involved.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeLaunchPolicy } from "../adapters/claude/launch.ts";
import type { Env } from "../config.ts";
import { accountId, claudeAccountKey, codexAccountKey } from "./accounts.ts";
import { InventoryService } from "./index.ts";
import { probeClaude, probeRuntimes } from "./runtimes-probe.ts";

let root: string;
let bin: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-signin-probe-"));
  bin = join(root, "bin");
  home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(home);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const env = (extra: Env = {}): Env => ({ PATH: bin, HOME: home, ...extra });
const account = (name: string) => JSON.stringify({ oauthAccount: { accountUuid: `uuid-${name}`, emailAddress: `${name}@example.com` } });
const claude = (inherited: Env, policy?: ClaudeLaunchPolicy) =>
  probeClaude("claude", inherited, async () => { throw new Error("the Claude probe runs nothing"); }, 1_000, policy);

test("a policy's config directory is the only Claude home read: an unreadable file there never falls through to ~", async () => {
  writeFileSync(join(home, ".claude.json"), account("home"));
  const configDir = join(root, "policy");
  mkdirSync(configDir);
  const nothing = { login: "unknown", accounts: [], problem: null };
  // No file at all, then one that cannot be parsed, then a directory where the file should be.
  expect<unknown>(await claude(env(), { configDir })).toEqual(nothing);
  writeFileSync(join(configDir, ".claude.json"), "{ not json");
  expect<unknown>(await claude(env(), { configDir })).toEqual(nothing);
  rmSync(join(configDir, ".claude.json"));
  mkdirSync(join(configDir, ".claude.json"));
  expect<unknown>(await claude(env(), { configDir })).toEqual(nothing);
});

test("a policy's config directory with its own account reports that account", async () => {
  writeFileSync(join(home, ".claude.json"), account("home"));
  writeFileSync(join(root, ".claude.json"), account("policy"));
  expect(await claude(env(), { configDir: root })).toMatchObject({
    login: "logged_in", accounts: [{ id: accountId("claude", claudeAccountKey("uuid-policy")), label: "policy@example.com" }],
  });
});

test("without a policy the launch uses ~, whatever CLAUDE_CONFIG_DIR the daemon inherited", async () => {
  writeFileSync(join(home, ".claude.json"), account("home"));
  writeFileSync(join(root, ".claude.json"), account("inherited"));
  expect(await claude(env({ CLAUDE_CONFIG_DIR: root }))).toMatchObject({
    login: "logged_in", accounts: [{ id: accountId("claude", claudeAccountKey("uuid-home")) }],
  });
});

test.each([
  ["apiKey", "unknown", 0],
  ["chatgpt", "logged_in", 1],
] as const)("a Codex app-server account of type %s reads as %s", async (type, login, accounts) => {
  const server = join(root, "fake-app-server.ts");
  const response = {
    account: { type, ...(type === "chatgpt" && { email: "someone@example.com", planType: "pro" }) },
    userId: "user-fixture", workspaceRouting: { chatgptAccountId: "acct-fixture" }, requiresOpenaiAuth: true,
  };
  writeFileSync(server, `let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id === undefined) continue;
    const result = message.method === "initialize" ? { userAgent: "fixture" }
      : message.method === "account/read" ? ${JSON.stringify(response)}
      : message.method === "account/rateLimits/read" ? { rateLimits: null }
      : message.method === "model/list" ? { data: [], nextCursor: null } : undefined;
    process.stdout.write(JSON.stringify(result ? { id: message.id, result }
      : { id: message.id, error: { code: -32601, message: "nope" } }) + "\\n");
  }
}`);
  const codex = join(bin, "codex");
  writeFileSync(codex, `#!/bin/sh
case "$1" in
  --version) echo "codex-cli 0.169.0" ;;
  app-server) exec "${process.execPath}" "${server}" ;;
esac
`);
  chmodSync(codex, 0o755);
  const { runtimes } = await probeRuntimes({ env: env(), extraDirs: [], extraCandidates: {}, timeoutMs: 10_000 });
  const row = runtimes.find(runtime => runtime.id === "codex");
  expect(row).toMatchObject({ login, health: { ok: true } });
  expect(row?.accounts.map(entry => entry.id)).toEqual(
    accounts ? [accountId("codex", codexAccountKey("user-fixture", "acct-fixture"))] : []);
});

test("the first scan exposes a verified runtime while a slower CLI still probes", async () => {
  for (const cli of ["claude", "codex"]) writeFileSync(join(bin, cli), "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
  const slow = Promise.withResolvers<void>();
  const fast = Promise.withResolvers<void>();
  const service = new InventoryService({
    paths: null, env: env(), probe: {
      extraDirs: [], extraCandidates: {},
      readClaudeModels: async () => { await slow.promise; return undefined; },
      readCodexAccount: async () => ({ account: null, rateLimits: null }),
    },
  });
  const scan = service.refreshRuntimes(true, fast.resolve);
  try {
    await fast.promise;
    expect(service.inventory().map(row => row.id)).toEqual(["codex"]);
    slow.resolve();
    await scan;
    expect(service.inventory().filter(row => row.installed).map(row => row.id)).toEqual(["claude", "codex"]);
  } finally {
    slow.resolve();
    await scan;
    service.close();
  }
});
