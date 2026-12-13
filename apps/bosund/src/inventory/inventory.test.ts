import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codexLaunch } from "../adapters/codex/launch.ts";
import type { Env } from "../config.ts";
import { accountId, claudeAccountKey, codexAccountKey } from "./accounts.ts";
import { defaultUsageSources, InventoryService, inventoryPaths } from "./index.ts";
import { type CodexAccountReader, matchedCodexQuota, probeClaude, probeRuntimes, readCodexAccountViaAppServer, readCodexResetCreditDetails } from "./runtimes-probe.ts";
import { normalizeModelCatalog, readClaudeModels } from "./model-catalog.ts";

let root: string;
let bin: string;
let home: string;

const EMAIL = "someone@example.com";
const CLAUDE_UUID = "00000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-11-25T01:00:00Z");

/** Fake runtime: a tiny sh script. The code under test spawns it by argv. */
function fakeBinary(name: string, script: string): string {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function fakeClaude(loggedIn = true) {
  fakeBinary(
    "claude",
    `case "$1" in
  --version) echo "2.1.325 (Claude Code)" ;;
  auth) echo '{"loggedIn":${loggedIn},"authMethod":"claude.ai","apiProvider":"firstParty","email":"${EMAIL}","orgId":"org-fixture","orgName":"Secret Org","subscriptionType":"max","configDirectory":"${home}/.claude"}' ;;
  --print)
    [ "$DISABLE_TELEMETRY" = "1" ] && [ "$DISABLE_ERROR_REPORTING" = "1" ] || exit 41
    [ -z "$CLAUDE_CONFIG_DIR" ] || exit 42
    IFS= read -r request
    case "$request" in
      *'"request_id":"bosun_model_catalog"'*'"subtype":"initialize"'*)
        echo '{"type":"control_response","response":{"request_id":"bosun_model_catalog","subtype":"success","response":{"models":[{"value":"default","displayName":"Fixture alias","supportedEffortLevels":["max","low"],"supportsFastMode":true}]}}}'
        ;;
    esac
    ;;
esac`,
  );
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: CLAUDE_UUID, emailAddress: EMAIL, organizationName: "Secret Org" }, projects: {} }),
  );
}

const codexAccount = {
  account: {
    account: { type: "chatgpt", email: EMAIL, planType: "pro", workspaceName: null },
    userId: "user-fixture",
    requiresOpenaiAuth: true,
    workspaceRouting: { chatgptAccountId: "acct-fixture" },
  },
  rateLimits: {
    rateLimits: { limitId: "codex", primary: { usedPercent: 13, windowDurationMins: 10_080, resetsAt: 1_796_041_258 }, secondary: null },
  },
};
const fakeReader: CodexAccountReader = async () => codexAccount;

function env(extra: Env = {}): Env {
  return { PATH: bin, HOME: home, ...extra };
}

const hermetic = { extraDirs: [] as string[], extraCandidates: {}, now: () => NOW };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-inventory-"));
  bin = join(root, "bin");
  home = join(root, "home");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("nothing installed: every runtime is runtime_unavailable", async () => {
  const { runtimes } = await probeRuntimes({ env: env(), ...hermetic });
  expect(runtimes.map((r) => [r.id, r.installed, r.health.failure?.class])).toEqual([
    ["claude", false, "runtime_unavailable"],
    ["codex", false, "runtime_unavailable"],
    ["dsh", false, "runtime_unavailable"],
    ["agy", false, "runtime_unavailable"],
    ["cursor", false, "runtime_unavailable"],
    ["opencode", false, "runtime_unavailable"],
    ["grok", false, "runtime_unavailable"],
    ["kiro", false, "runtime_unavailable"],
    ["pi", false, "runtime_unavailable"],
    ["muse", false, "runtime_unavailable"],
    ["fx", false, "runtime_unavailable"],
  ]);
});

test("Codex catalogs choose one visible default and retain a late native default within the wire limit", () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    model: `test-${index}`, displayName: "a".repeat(41), description: "b".repeat(81),
  }));
  const fallback = normalizeModelCatalog([{ model: "hidden", hidden: true, isDefault: true }, ...rows], "codex");
  expect(fallback?.filter(row => row.default).map(row => row.id)).toEqual(["test-0"]);
  const defaultModel = { ...rows.at(-1), isDefault: true };
  const catalog = normalizeModelCatalog([...rows.slice(0, -1), defaultModel], "codex");
  expect(catalog).toHaveLength(32);
  expect(catalog?.at(-1)).toEqual({
    id: "test-39", label: "a".repeat(40), description: "b".repeat(80), default: true,
  });
  const duplicateDefaults = normalizeModelCatalog([{ ...rows[0], isDefault: true }, defaultModel], "codex");
  expect(duplicateDefaults?.map(row => [row.id, row.default])).toEqual([["test-0", true], ["test-39", undefined]]);
  expect(normalizeModelCatalog([defaultModel, defaultModel], "codex")).toBeUndefined();
});

test("finds the CLIs, reads version, login and an opaque account id per runtime", async () => {
  fakeClaude();
  fakeBinary("codex", `[ "$1" = "--version" ] && echo "codex-cli 0.169.0-alpha.11.1"`);
  fakeBinary("dsh", `[ "$DSH_TELEMETRY_DISABLED" = "1" ] &&
    [ -z "\${DEEPSEEK_BASE_URL+x}" ] && [ -z "\${DEEPSEEK_SEARCH_BASE_URL+x}" ] &&
    [ -z "\${CUSTOM_GATEWAY_TOKEN+x}" ] && echo "dsh 0.2.2-rc.5" || exit 9`);
  mkdirSync(join(home, ".dsh"));
  writeFileSync(join(home, ".dsh", ".credentials.yaml"), "fixture: true\n");

  const { runtimes, rateLimits } = await probeRuntimes({
    env: { ...env({ CLAUDE_CONFIG_DIR: join(root, "inherited") }),
      DEEPSEEK_BASE_URL: "fixture", DEEPSEEK_SEARCH_BASE_URL: "fixture", CUSTOM_GATEWAY_TOKEN: "fixture" },
    ...hermetic, readCodexAccount: fakeReader,
  });
  const byId = Object.fromEntries(runtimes.map((r) => [r.id, r]));
  expect(byId.claude).toMatchObject({
    installed: true, path: join(bin, "claude"), version: "2.1.325", login: "logged_in", health: { ok: true, failure: null },
    // Read from Claude Code's own config, never from `claude auth status`; the plan is not recorded there.
    accounts: [{ id: accountId("claude", claudeAccountKey(CLAUDE_UUID)), runtime: "claude", plan: null, method: "claude.ai", label: EMAIL }],
    models: [{ id: "default", label: "Fixture alias", default: true, efforts: ["low", "max"], fast: true }],
  });
  expect(byId.codex).toMatchObject({
    version: "0.169.0-alpha.11.1", login: "logged_in",
    accounts: [{ id: accountId("codex", codexAccountKey("user-fixture", "acct-fixture")), plan: "pro", method: "chatgpt", label: EMAIL }],
  });
  expect(byId.dsh).toMatchObject({ version: "0.2.2-rc.5", login: "logged_in", accounts: [], health: { ok: true } });
  expect(rateLimits).toEqual([
    expect.objectContaining({ native: "codex:primary", windowMinutes: 10_080, utilization: 0.13, source: "probe" }),
  ]);
});

test("Claude reads effort caps without a user turn and applies the lowest native cap per model", async () => {
  const models = ["default", "opus", "sonnet", "haiku"].map(value => ({
    value, displayName: value, resolvedModel: value === "default" ? "claude-opus-5-5" : `claude-${value}-5-5`,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "xhigh",
  }));
  const response = (id: string, data: unknown) => JSON.stringify({
    type: "control_response", response: { request_id: id, subtype: "success", response: data },
  });
  const caps = {
    sources: [
      { settings: { maxEffortLevel: "medium", modelSettings: { sonnet: { maxEffortLevel: "max" } } } },
      { settings: { maxEffortLevel: "high", modelSettings: {
        "us.anthropic.claude-opus-5-5-20261101-v1:0[1m]": { maxEffortLevel: "low" },
      } } },
    ],
  };
  const read = async (settings: unknown) => {
    const binary = fakeBinary("claude-caps", `
      [ "$1" = "--print" ] && [ "$2" = "--bare" ] && [ "$DISABLE_TELEMETRY" = "1" ] || exit 1
      IFS= read -r init && IFS= read -r settings || exit 2
      case "$init" in *'"subtype":"initialize"'*) ;; *) exit 3 ;; esac
      case "$settings" in *'"subtype":"get_settings"'*) ;; *) exit 4 ;; esac
      if IFS= read -r extra; then exit 5; fi
      printf '%s\\n' '${response("bosun_model_catalog", { models })}' '${response("bosun_effort_settings", settings)}'`);
    const rows = normalizeModelCatalog(await readClaudeModels(binary, env(), 1_000), "claude");
    return rows?.map(row => [row.id, row.efforts, row.defaultEffort]);
  };
  expect(await read(caps)).toEqual([
    ["default", ["low"], "low"], ["opus", ["low"], "low"],
    ["sonnet", ["low", "medium", "high"], "high"], ["haiku", ["low", "medium"], "medium"],
  ]);
  expect(await read({ effective: {
    maxEffortLevel: "medium", modelSettings: { "claude-sonnet-5-5": { maxEffortLevel: "invalid" } },
  } })).toEqual(models.map(row => [row.value, ["low", "medium"], "medium"]));
});

test("Codex probes preserve the login-shell environment without running a login command", async () => {
  fakeClaude();
  fakeBinary("codex", 'echo "codex-cli 0.169.0"');
  const inherited = env({
    ANTHROPIC_API_KEY: "fixture", CLAUDE_CODE_OAUTH_TOKEN: "fixture", CLAUDECODE: "fixture",
    CLAUDE_CONFIG_DIR: join(root, "inherited"), OPENAI_API_KEY: "fixture",
    OPENAI_BASE_URL: "https://fixture.example.test", OPENAI_ORG_ID: "fixture-org", OPENAI_PROJECT_ID: "fixture-project",
    CODEX_API_KEY: "fixture", CODEX_ACCESS_TOKEN: "fixture", CODEX_THREAD_ID: "fixture",
    CODEX_HOME: join(home, ".codex"), BOSUN_RELAY_TOKEN: "fixture",
  });
  const launches = new Map<string, Env>();
  const run: Parameters<typeof probeClaude>[2] = async (argv, options) => {
    launches.set(argv.join(" "), options?.env ?? {});
    return { exitCode: 0, timedOut: false, stdout: "0.169.0", stderr: "" };
  };
  await probeRuntimes({
    ...hermetic, env: inherited, run,
    readCodexAccount: async (_binary, childEnv) => {
      launches.set("app-server", childEnv);
      throw new Error("fixture: app-server unreachable");
    },
  });
  // T3 Code / Orca (#126): Bosun reads what the runtime exposes and never runs its login commands.
  expect([...launches.keys()]).toEqual(expect.arrayContaining([`${join(bin, "codex")} --version`, "app-server"]));
  expect([...launches.keys()].filter(key => key !== "app-server" && !key.endsWith(" --version"))).toEqual([]);
  expect(launches.get(`${join(bin, "codex")} --version`)).toEqual(inherited);
  expect(launches.get("app-server")).toEqual(inherited);
});

test("health is the CLI running; login state never makes a runtime unhealthy", async () => {
  fakeClaude(false);
  rmSync(join(home, ".claude.json"), { force: true });
  fakeBinary("codex", `case "$1" in --version) echo "codex-cli 0.169.0" ;; login) echo "Not logged in" ;; esac`);
  fakeBinary("dsh", `exit 3`);
  const failingReader: CodexAccountReader = async () => {
    throw new Error("spawn failed");
  };
  const { runtimes } = await probeRuntimes({ env: env(), ...hermetic, readCodexAccount: failingReader });
  const byId = Object.fromEntries(runtimes.map((r) => [r.id, r]));
  expect(byId.claude).toMatchObject({ login: "unknown", health: { ok: true, failure: null } });
  expect(byId.codex).toMatchObject({ login: "unknown", accounts: [], health: { ok: true, failure: null } });
  expect(byId.dsh?.health.failure).toMatchObject({ class: "runtime_unavailable", message: "--version exited with 3" });
});

test("a known login without verified identity does not produce an account or inherit another account’s quota", async () => {
  fakeClaude();
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    oauthAccount: { accountUuid: CLAUDE_UUID, emailAddress: "other@example.com" },
  }));
  fakeBinary("codex", `[ "$1" = "--version" ] && echo "codex-cli 0.169.0"`);
  const mismatch = await probeRuntimes({
    env: env(), ...hermetic,
    readCodexAccount: async () => ({
      account: codexAccount.account,
      rateLimits: { ...codexAccount.rateLimits, accountId: "another-workspace" },
    }),
  });
  // Claude's account comes from its own config record (no CLI login command), so it is bound.
  expect(mismatch.runtimes.find((r) => r.id === "claude")?.accounts).toHaveLength(1);
  expect(mismatch.runtimes.find((r) => r.id === "codex")?.accounts).toHaveLength(1);
  expect(mismatch.rateLimits).toEqual([]);
  const unidentified = await probeRuntimes({
    env: env(), ...hermetic,
    readCodexAccount: async () => ({
      account: { ...codexAccount.account, userId: undefined },
      rateLimits: { ...codexAccount.rateLimits, accountId: "acct-fixture" },
    }),
  });
  expect(unidentified.runtimes.find((r) => r.id === "codex")).toMatchObject({ login: "logged_in", accounts: [] });
  expect(unidentified.rateLimits).toEqual([]);
});

test.each(["valid", "routing-ready", "repeated-cursor", "changed-account", "account-notice", "rpc-error"])(
  "the Codex reader follows app-server model pages (%s)", async (scenario) => {
  const server = join(root, "fake-app-server.ts");
  writeFileSync(
    server,
    `const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const reply = (id, result) => write({ id, result });
const scenario = ${JSON.stringify(scenario)};
let reads = 0;
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "initialize") reply(msg.id, { userAgent: "fixture" });
    else if (msg.method === "account/read") {
      const account = ${JSON.stringify(codexAccount.account)};
      if (++reads === 1 && scenario === "routing-ready") write({ method: "account/updated",
        params: { authMode: "chatgpt", planType: "pro", reason: "workspaceRoutingReady" } });
      if (reads === 3 && scenario === "changed-account") account.userId = "other-account";
      reply(msg.id, account);
    }
    else if (msg.method === "account/rateLimits/read") reply(msg.id, ${JSON.stringify(codexAccount.rateLimits)});
    else if (msg.method === "model/list" && msg.params.limit === 32 && msg.params.includeHidden === false) {
      if (scenario === "account-notice") write({ method: "account/updated", params: { reason: "unknown" } });
      if (scenario === "rpc-error") {
        write({ id: msg.id, error: { code: -32601, message: "fixture diagnostic must not surface" } });
        continue;
      }
      if (msg.params.cursor === undefined) reply(msg.id, { data: [
        { model: "fixture-codex", displayName: "Fixture Codex", isDefault: true, supportedReasoningEfforts: [
          { reasoningEffort: "xhigh" }, { reasoningEffort: "none" }, { reasoningEffort: "low" },
        ], defaultReasoningEffort: "low", serviceTiers: [{ id: "priority" }] },
        { model: "not-visible", hidden: true },
      ], nextCursor: "page-2" });
      else if (msg.params.cursor === "page-2") reply(msg.id, { data: [
        { model: "fixture-page-two", displayName: "Fixture Page Two", isDefault: true },
      ], nextCursor: scenario === "repeated-cursor" ? "page-2" : null });
    }
    else if (msg.id !== undefined) process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "nope" } }) + "\\n");
  }
}`,
  );
  fakeBinary(
    "codex",
    `case "$1" in
  --version) echo "codex-cli 0.169.0" ;;
  app-server)
    [ "$2" = "--listen" ] && [ "$3" = "stdio://" ] || exit 41
    shift 3
    [ "$*" = '-c analytics.enabled=false -c feedback.enabled=false -c otel.exporter="none" -c otel.trace_exporter="none" -c otel.metrics_exporter="none" -c otel.log_user_prompt=false' ] || exit 42
    exec "${process.execPath}" "${server}" ;;
esac`,
  );
  const { runtimes, rateLimits } = await probeRuntimes({ env: env(), ...hermetic, timeoutMs: 10_000 });
  const codex = runtimes.find(r => r.id === "codex");
  const user = scenario === "changed-account" ? "other-account" : "user-fixture";
  expect(codex).toMatchObject({
    login: "logged_in", health: { ok: true }, accounts: [{ id: accountId("codex", codexAccountKey(user, "acct-fixture")) }],
  });
  expect(codex?.models).toEqual(scenario === "valid" || scenario === "routing-ready" ? [
    { id: "fixture-codex", label: "Fixture Codex", default: true, efforts: ["low", "xhigh"], defaultEffort: "low", fast: true },
    { id: "fixture-page-two", label: "Fixture Page Two" },
  ] : undefined);
  const problem = scenario === "changed-account" || scenario === "account-notice" ? "account_changed"
    : scenario === "repeated-cursor" ? "invalid_response" : scenario === "rpc-error" ? "rpc_error" : undefined;
  expect(codex?.catalogProblem).toBe(problem);
  expect(rateLimits).toHaveLength(["changed-account", "account-notice", "routing-ready"].includes(scenario) ? 0 : 1);
});

test.each(["ready", "switch", "repeated", "late", "identity-change", "wrong-workspace"])(
  "quota rechecks the expected owner only for a single initial routing notice (%s)", async scenario => {
    const server = join(root, "quota-server.ts");
    const calls = join(root, "calls");
    writeFileSync(server, `
      import { appendFileSync } from "node:fs";
      const send = frame => console.log(JSON.stringify(frame));
      const scenario = ${JSON.stringify(scenario)};
      let reads = 0;
      for await (const line of console) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const notice = () => send({ method: "account/updated", params: {
          reason: scenario === "switch" ? "accountChanged" : "workspaceRoutingReady",
        }});
        if (method === "account/read") {
          appendFileSync(${JSON.stringify(calls)}, "A");
          if (++reads === 1 || (reads === 2 && scenario === "repeated")) notice();
          const result = ${JSON.stringify(codexAccount.account)};
          if (scenario === "identity-change" && reads === 2) result.userId = "somebody-else";
          send({ id, result });
        } else if (method === "account/rateLimits/read") {
          appendFileSync(${JSON.stringify(calls)}, "Q");
          if (scenario === "late") notice();
          send({ id, result: { ...${JSON.stringify(codexAccount.rateLimits)},
            accountId: scenario === "wrong-workspace" ? "other" : "acct-fixture" } });
        } else send({ id, result: { userAgent: "fixture" } });
      }
    `);
    const path = fakeBinary("codex", `exec "${process.execPath}" "${server}"`);
    const account = accountId("codex", codexAccountKey("user-fixture", "acct-fixture"));
    const result = await readCodexAccountViaAppServer(path, env(), 5000, "quota", account);
    expect(await Bun.file(calls).text()).toBe(scenario === "switch" ? "A" :
      scenario === "identity-change" || scenario === "repeated" ? "AA" : "AAQA");
    expect(!!matchedCodexQuota(result)).toBe(scenario === "ready");
  });

test("Codex catalog refresh retains the last good list only across failures for the same account and binary", async () => {
  fakeBinary("codex", 'echo "codex-cli 0.172.0"');
  let response: Awaited<ReturnType<CodexAccountReader>> = { ...codexAccount,
    models: [{ model: "fixture-model", displayName: "Fixture Model", isDefault: true }] };
  const reported: unknown[] = [];
  const service = new InventoryService({ paths: null, env: env(),
    probe: { ...hermetic, readCodexAccount: async () => response },
    onCodexCatalogProblem: (problem, cached) => reported.push([problem, cached]),
  });
  const refresh = async () => (await service.refreshRuntimes(true)).find(r => r.id === "codex")!;
  try {
    expect((await refresh()).models).toEqual([{ id: "fixture-model", label: "Fixture Model", default: true }]);
    response = { ...codexAccount, catalogProblem: "timeout" };
    expect(await refresh()).toMatchObject({ catalogProblem: "timeout", models: [{ id: "fixture-model" }] });
    await refresh();
    response = { ...codexAccount, account: { ...codexAccount.account, userId: "other-fixture-user" }, catalogProblem: "timeout" };
    expect((await refresh()).models).toBeUndefined();
    expect(reported).toEqual([["timeout", true], ["timeout", false]]);

    response = { ...codexAccount, models: [{ model: "fixture-new", displayName: "Fixture New" }] };
    expect((await refresh()).models).toEqual([{ id: "fixture-new", label: "Fixture New", default: true }]);
    response = { ...codexAccount, models: [] };
    expect((await refresh()).models).toBeUndefined();
    expect(reported.at(-1)).toEqual(["empty", false]);
  } finally {
    service.close();
  }
});

test("Codex fetches private details only on demand and rejects observed account transitions", async () => {
  const server = join(root, "fake-credit-app-server.ts");
  const detailRequested = join(root, "detail-requested");
  const expiresAt = NOW / 1_000 + 60_000;
  const quota = { ...codexAccount.rateLimits, accountId: "acct-fixture", rateLimitResetCredits: {
    availableCount: 1, credits: [{ id: "fixture-only", title: "Reset credit", description: "Ignore", status: "available", resetType: "codexRateLimits", expiresAt }],
  } };
  writeFileSync(server, `
const write = event => process.stdout.write(JSON.stringify(event) + "\\n");
const reply = (id, result) => write({ id, result });
const mode = process.env.FIXTURE_DETAIL_MODE;
const reader = new TextDecoder();
let reads = 0;
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += reader.decode(chunk, { stream: true });
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "initialize") reply(msg.id, { userAgent: "fixture" });
    else if (msg.method === "account/read" && msg.params.refreshToken === false) {
      const login = ${JSON.stringify(codexAccount.account)};
      if (++reads === 2 && mode === "switch-user") login.userId = "other-user";
      reply(msg.id, login);
    } else if (msg.method === "account/rateLimits/read" && reads === 1 && msg.params.supportsLunaReserve === false &&
      msg.params.excludeResetCreditDetails === (mode === "background")) {
      const quota = ${JSON.stringify(quota)};
      if (mode !== "background") await Bun.write(${JSON.stringify(detailRequested)}, "requested");
      if (mode === "switch-notice") write({ method: "account/updated", params: {} });
      if (mode === "wrong-workspace") quota.accountId = "different-workspace";
      reply(msg.id, quota);
    } else if (msg.method === "model/list" && mode === "background") reply(msg.id, { data: [], nextCursor: null });
    else if (msg.id !== undefined) write({ id: msg.id, error: { code: -32601, message: "unavailable" } });
  }
}
`);
  fakeBinary("codex", `case "$1" in
  --version) echo "codex-cli 0.172.0" ;;
  app-server) [ "$2" = "--listen" ] && [ "$3" = "stdio://" ] || exit 41
    exec "${process.execPath}" "${server}" ;;
esac`);
  const options = (mode: string) => ({ ...hermetic, env: env({ FIXTURE_DETAIL_MODE: mode }), timeoutMs: 1_000 });
  const localAccount = accountId("codex", codexAccountKey("user-fixture", "acct-fixture"));
  const background = await probeRuntimes(options("background"));
  expect(background.runtimeQuota.codex?.resetCreditCount).toBe(1);
  expect(JSON.stringify(background)).not.toContain("Reset credit");
  expect(await readCodexResetCreditDetails(options("detail"), localAccount)).toEqual({
    account: localAccount, observedAt: NOW, availableCount: 1,
    earliestExpiryAt: expiresAt * 1_000, credits: [{ title: "Reset credit", expiresAt: expiresAt * 1_000 }], complete: true,
  });
  for (const mode of ["switch-user", "switch-notice", "wrong-workspace"]) {
    expect(await readCodexResetCreditDetails(options(mode), localAccount)).toBeNull();
  }
  rmSync(detailRequested);
  expect(await readCodexResetCreditDetails(options("detail"), "acct_wrong")).toBeNull();
  expect(await Bun.file(detailRequested).exists()).toBe(false);
});

test("service snapshot keeps account labels local and reports limits separately from binary health", async () => {
  fakeClaude();
  const paths = inventoryPaths(join(root, "bosun"));
  let now = NOW;
  const service = new InventoryService({
    paths,
    env: env(),
    sources: { claudeProjects: [join(import.meta.dir, "fixtures", "claude", "projects")], codexSessions: [join(import.meta.dir, "fixtures", "codex", "sessions")] },
    probe: { ...hermetic, readCodexAccount: fakeReader },
    timeZone: "UTC",
    now: () => now,
  });
  await service.refreshRuntimes();
  await service.scanUsage();
  const claudeAccount = service.accountFor("claude");
  expect(claudeAccount).toBe(accountId("claude", claudeAccountKey(CLAUDE_UUID)));

  // Adapter event through the quota sink (Claude `rate_limit_event`).
  const sink = service.quotaSink();
  sink({ runtime: "claude", status: "rejected", window: "five_hour", utilization: 1, resetsAt: NOW + 3_600_000, at: NOW });

  const snapshot = service.snapshot();
  const json = JSON.stringify(snapshot);
  expect(json).not.toContain(EMAIL);
  expect(json).not.toContain("Secret Org");
  expect(json).not.toContain("org-fixture");
  expect(snapshot).toMatchObject({ kind: "inventory", v: 0, updatedAt: NOW });
  const claude = snapshot.runtimes.find((r) => r.id === "claude");
  expect(claude?.accounts).toEqual([{ id: claudeAccount, runtime: "claude", plan: null, method: "claude.ai" }]);
  expect(claude?.health).toMatchObject({ ok: true, failure: null });
  expect(snapshot.accountLimits).toContainEqual({ account: claudeAccount, runtime: "claude", limited: { window: "five_hour", resetAt: NOW + 3_600_000 } });
  expect(snapshot.usage?.rows.some((r) => r.account === claudeAccount && r.runtime === "claude")).toBe(true);

  const labels = await Bun.file(paths.accounts).json();
  expect(labels.accounts[claudeAccount]).toMatchObject({ runtime: "claude", label: EMAIL });
  for (const file of [paths.accounts, paths.usageDb, paths.rateLimits]) expect(statSync(file).mode & 0o777).toBe(0o600);

  // The quota clears at reset while probe health stays the same.
  now = NOW + 3_600_000;
  const afterReset = service.snapshot({ includeUsage: false });
  expect(afterReset.accountLimits.find(row => row.account === claudeAccount)?.limited).toBeNull();
  expect(afterReset.runtimes.find(r => r.id === "claude")?.health).toEqual(claude?.health);
  service.close();

  // The rate-limit book survives a restart.
  const reopened = new InventoryService({ paths, env: env(), sources: {}, probe: hermetic, timeZone: "UTC", now: () => NOW });
  expect(reopened.rateLimits().some((s) => s.account === claudeAccount && s.limited)).toBe(true);
  reopened.close();
});

test("limit error text resolves to the runtime's current account", async () => {
  fakeClaude();
  const service = new InventoryService({ paths: null, env: env(), sources: {}, probe: hermetic, now: () => NOW });
  await service.refreshRuntimes();
  const resetAt = service.noteLimitText("claude", "You've hit your limit · resets 6pm (Asia/Tokyo)");
  expect(resetAt).toBe(Date.parse("2026-11-25T09:00:00Z"));
  expect(service.snapshot({ includeUsage: false }).accountLimits).toEqual([
    { account: service.accountFor("claude"), runtime: "claude", limited: { window: "unknown", resetAt } },
  ]);
  service.close();
});

test("Claude SDK probes before a turn, and a reset-only event never invents utilization", async () => {
  fakeClaude();
  const script = join(root, "fake-claude-usage.ts");
  const sent = join(home, "usage-requested");
  const reset = "2026-11-30T13:40:00+09:00";
  const at = Date.parse("2026-11-30T10:51:09+09:00");
  writeFileSync(script, `
if (process.env.DISABLE_TELEMETRY !== "1" || process.env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false") process.exit(1);
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let end;
  while ((end = buffer.indexOf("\\n")) !== -1) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.type !== "control_request") process.exit(2);
    const { request } = message;
    let response;
    if (request.subtype === "initialize") response = { account: { email: ${JSON.stringify(EMAIL)} }, models: [], commands: [] };
    else if (request.subtype === "get_usage" && request.skip_behaviors === true) {
      await Bun.write(${JSON.stringify(sent)}, "get_usage");
      response = { rate_limits_available: true, rate_limits: { five_hour: { utilization: 37, resets_at: ${JSON.stringify(reset)} },
        seven_day: { utilization: null, resets_at: ${JSON.stringify(reset)} } } };
    } else process.exit(3);
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } }));
  }
}
`);
  fakeBinary("claude", `case "$1" in
    --version) echo "2.1.325 (Claude Code)" ;;
    *) exec "${process.execPath}" "${script}" ;;
  esac`);
  const service = new InventoryService({ paths: null, env: env(), sources: {}, now: () => at + 1,
    probe: { ...hermetic, now: () => at, readClaudeModels: async () => undefined, timeoutMs: 3_000 } });
  const unknown = new InventoryService({ paths: null, env: env(), sources: {}, now: () => at + 1,
    probe: { ...hermetic, now: () => at, readClaudeModels: async () => undefined,
      readClaudeUsage: async () => ({ rate_limits_available: true, rate_limits: null }) } });
  try {
    await service.refreshRuntimes();
    expect(await Bun.file(sent).text()).toBe("get_usage");
    expect(service.rateLimits()).toEqual([expect.objectContaining({ native: "five_hour", utilization: 0.37, resetAt: Date.parse(reset) })]);
    const event = { runtime: "claude", status: "allowed", window: "five_hour", utilization: null, resetsAt: Date.parse(reset), at: at + 1 } as const;
    const claudeAccount = service.accountFor("claude");
    service.quotaSink()({ ...event, account: claudeAccount });
    expect(service.rateLimits()[0]).toMatchObject({ source: "event", utilization: 0.37 });

    await unknown.refreshRuntimes();
    expect(unknown.rateLimits()).toEqual([]);
    unknown.quotaSink()({ ...event, account: claudeAccount });
    expect(unknown.rateLimits()).toEqual([expect.objectContaining({ utilization: null, resetAt: Date.parse(reset), limited: false })]);
    expect(unknown.inventory().find(row => row.id === "claude")?.health.ok).toBe(true);
  } finally { service.close(); unknown.close(); }
});

test("unavailable Claude usage stays unknown without changing login or health", async () => {
  fakeClaude();
  const reported = { rate_limits: { five_hour: { utilization: 37, resets_at: "2026-11-30T13:40:00+09:00" } } };
  let readUsage = async (): Promise<unknown> => ({ ...reported, rate_limits_available: true });
  const service = new InventoryService({
    paths: null, env: env(), sources: {}, now: () => NOW,
    probe: { ...hermetic, readClaudeModels: async () => undefined, readClaudeUsage: () => readUsage() },
  });
  try {
    for (const unavailable of [
      async () => ({ ...reported, rate_limits_available: false }),
      async () => { throw new Error("fixture: old CLI has no get_usage control request"); },
      async () => ({ rate_limits_available: true, rate_limits: [reported] }),
    ]) {
      readUsage = async () => ({ ...reported, rate_limits_available: true });
      await service.refreshRuntimes();
      expect(service.rateLimits()[0]?.utilization).toBe(0.37);
      readUsage = unavailable;
      await service.refreshRuntimes();
      expect(service.rateLimits()).toEqual([]);
      expect(service.inventory().find(row => row.id === "claude")).toMatchObject({ login: "logged_in", health: { ok: true } });
    }
  } finally { service.close(); }
});

test("a Claude account switch during get_usage cannot attach the reading to either login", async () => {
  fakeClaude();
  const second = "00000000-0000-4000-8000-000000000002";
  const { rateLimits, runtimes } = await probeRuntimes({ ...hermetic, env: env(), readClaudeModels: async () => undefined,
    readClaudeUsage: async () => {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: second, emailAddress: EMAIL } }));
      return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 37 } } };
    },
  });
  expect(rateLimits).toEqual([]);
  expect(runtimes.find(row => row.id === "claude")).toMatchObject({
    login: "logged_in", accounts: [{ id: accountId("claude", claudeAccountKey(second)) }], health: { ok: true },
  });
});

test("late quota events retain their verified account after the Codex login switches", async () => {
  fakeBinary("codex", `[ "$1" = "--version" ] && echo "codex-cli 0.169.0"`);
  const at = Date.parse("2026-11-30T10:51:37+09:00");
  let account = codexAccount.account;
  const service = new InventoryService({ paths: null, env: env(), sources: {}, now: () => at,
    probe: { ...hermetic, now: () => at, readCodexAccount: async () => ({ account, rateLimits: null }) } });
  try {
    await service.refreshRuntimes();
    const old = service.accountFor("codex");
    account = { ...account, userId: "second-user" };
    await service.refreshRuntimes();
    const current = service.accountFor("codex");
    expect(current).not.toBe(old);
    const reset = Date.parse("2026-12-04T00:38:00+09:00");
    const event = { runtime: "codex", window: "codex:primary", windowMinutes: 10_080, status: "rejected", utilization: 1, resetsAt: reset, at } as const;
    const sink = service.quotaSink();
    sink({ ...event, account: old });
    sink(event);
    expect(service.rateLimits()).toEqual([expect.objectContaining({ account: old, limited: true })]);
    expect(service.inventory().find(row => row.id === "codex")?.health.ok).toBe(true);
    sink({ ...event, account: current });
    const snapshot = service.snapshot({ includeUsage: false });
    expect(snapshot.rateLimits).toContainEqual(expect.objectContaining({
      account: current, native: "codex:primary", status: "rejected", utilization: 1, resetAt: reset, limited: true,
    }));
    expect(snapshot.accountLimits).toContainEqual({
      account: current, runtime: "codex", limited: { window: "weekly", resetAt: reset },
    });
    expect(snapshot.runtimes.find(row => row.id === "codex")?.health).toEqual({ ok: true, checkedAt: at, failure: null });
  } finally { service.close(); }
});

test("a Codex account block remains visible without changing CLI health or its model catalog", async () => {
  fakeBinary("codex", `[ "$1" = "--version" ] && echo "codex-cli 0.172.0"`);
  const service = new InventoryService({
    paths: null, env: env(), sources: {}, now: () => NOW,
    probe: {
      ...hermetic,
      readCodexAccount: async () => ({
        account: codexAccount.account,
        rateLimits: { ordinaryUsageAllowed: false },
        models: [{ model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }],
      }),
    },
  });
  try {
    await service.refreshRuntimes();
    const account = service.accountFor("codex");
    const snapshot = service.snapshot({ includeUsage: false });
    expect(snapshot.rateLimits).toEqual([expect.objectContaining({
      account, native: "account", status: "rejected", utilization: null, resetAt: null, limited: true,
    })]);
    expect(snapshot.accountLimits).toEqual([{ account, runtime: "codex", limited: { window: "unknown", resetAt: null } }]);
    expect(snapshot.runtimes.find(row => row.id === "codex")).toMatchObject({
      installed: true, login: "logged_in", health: { ok: true, checkedAt: NOW, failure: null },
      models: [{ id: "gpt-5.4", label: "GPT-5.4", default: true }],
    });
  } finally { service.close(); }
});

test("a rate-limited quota read in combined Codex probe mode keeps login, health and model catalog", async () => {
  const server = join(root, "fake-rate-limited-codex.ts");
  writeFileSync(server, `
const write = event => process.stdout.write(JSON.stringify(event) + "\\n");
const reader = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += reader.decode(chunk, { stream: true });
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "initialize") write({ id: msg.id, result: { userAgent: "fixture" } });
    else if (msg.method === "account/read") write({ id: msg.id, result: ${JSON.stringify(codexAccount.account)} });
    else if (msg.method === "account/rateLimits/read") {
      write({ id: msg.id, error: { code: 429, message: "HTTP 429 Too Many Requests; Retry-After: 90" } });
    } else if (msg.method === "model/list") {
      write({ id: msg.id, result: { data: [{ model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }], nextCursor: null } });
    }
  }
}
`);
  fakeBinary("codex", `case "$1" in
  --version) echo "codex-cli 0.172.0" ;;
  app-server) exec "${process.execPath}" "${server}" ;;
esac`);
  const service = new InventoryService({
    paths: null, env: env(), sources: {}, now: () => NOW, probe: { ...hermetic, timeoutMs: 3_000 },
  });
  try {
    await service.refreshRuntimes();
    expect(service.inventory().find(row => row.id === "codex")).toMatchObject({
      installed: true, login: "logged_in", health: { ok: true, checkedAt: NOW, failure: null },
      models: [{ id: "gpt-5.4", label: "GPT-5.4", default: true }],
    });
    expect(await service.refreshRuntimeQuotaDetailed("codex", () => true)).toMatchObject({
      ok: false, rateLimited: true,
    });
    expect(service.inventory().find(row => row.id === "codex")).toMatchObject({
      installed: true, login: "logged_in", health: { ok: true, checkedAt: NOW, failure: null },
      models: [{ id: "gpt-5.4", label: "GPT-5.4", default: true }],
    });
  } finally { service.close(); }
});

test("a Codex paid route preserves native window denial without marking the account unhealthy", async () => {
  fakeBinary("codex", `[ "$1" = "--version" ] && echo "codex-cli 0.172.0"`);
  const resetAt = NOW + 3_600_000;
  const service = new InventoryService({ paths: null, env: env(), sources: {}, now: () => NOW,
    probe: { ...hermetic, readCodexAccount: async () => ({ ...codexAccount, rateLimits: {
      ordinaryUsageAllowed: false, rateLimitsByLimitId: { codex: {
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetAt / 1000 },
        rateLimitReachedType: "rate_limit_reached", spendControlReached: false,
        credits: { hasCredits: true, unlimited: false, balance: "10.5" },
      } },
    } }) } });
  try {
    await service.refreshRuntimes();
    expect(service.runtimeQuota().codex?.access).toBe("paid_only");
    expect(service.rateLimits()).toContainEqual(expect.objectContaining({ native: "codex:primary", limited: true, resetAt }));
    expect(service.inventory().find(row => row.id === "codex")?.health.ok).toBe(true);
    expect(service.snapshot({ includeUsage: false }).accountLimits[0]?.limited).toEqual({ window: "five_hour", resetAt });
    service.quotaSink()({ runtime: "codex", account: service.accountFor("codex"), window: "spend_control",
      status: "rejected", utilization: null, resetsAt: null, at: NOW });
    expect(service.runtimeQuota().codex).toMatchObject({ access: "blocked", spendControlReached: true });
    expect(service.inventory().find(row => row.id === "codex")?.health.ok).toBe(true);
  } finally { service.close(); }
});


test("an unavailable Codex quota read preserves the verified weekly balance only until its original reset", async () => {
  fakeBinary("codex", 'echo "codex-cli 0.172.0"');
  let at = NOW;
  let fail = false;
  const service = new InventoryService({
    paths: null, sources: {}, env: env(), now: () => at,
    probe: { ...hermetic, now: () => at, readCodexAccount: async () => {
      if (fail) throw new Error("app-server probe timed out");
      return codexAccount;
    } },
  });
  try {
    await service.refreshRuntimes(true);
    expect(await service.refreshRuntimeQuota("codex", () => true)).toBeTrue();
    const previous = service.rateLimits();
    expect(previous).toMatchObject([{ window: "weekly", at, utilization: 0.13 }]);
    at += 30_000;
    fail = true;
    expect(await service.refreshRuntimeQuota("codex", () => true)).toBeFalse();
    expect(service.rateLimits()).toEqual(previous);
    at = previous[0]!.resetAt!;
    expect(service.rateLimits()[0]?.utilization).toBeNull();
  } finally { service.close(); }
});

test("a retry cannot restore a signed-out account, outlive a connection or retry a valid login response", async () => {
  const delayed = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  let mode = "signed-in";
  const service = new InventoryService({
    paths: null, sources: {}, env: env(),
    probe: { ...hermetic, extraCandidates: { codex: [process.execPath] },
      run: async () => ({ exitCode: 0, timedOut: false, stdout: "0.172.0", stderr: "" }),
      readCodexAccount: async () => {
        calls++;
        if (mode === "timeout") throw new Error("transport");
        if (mode === "429") throw Object.assign(new Error("HTTP 429"), { status: 429 });
        if (mode === "account_changed") return { account: null, rateLimits: null, catalogProblem: "account_changed" };
        if (mode === "signed-out") return { account: { account: null }, rateLimits: null };
        if (mode === "apiKey") return { account: { account: { type: "apiKey" } }, rateLimits: null };
        if (mode === "delayed") { started.resolve(); await delayed.promise; }
        return codexAccount;
      },
    },
  });
  const retry = () => service.retryCodexInventory(() => true);
  try {
    await service.refreshRuntimes(true);
    expect(service.accountFor("codex")).not.toBe("unknown");
    mode = "timeout";
    await service.refreshRuntimes(true);
    expect(service.accountFor("codex")).toBe("unknown");
    mode = "delayed";
    const pending = retry();
    await started.promise;
    mode = "signed-out";
    await service.refreshRuntimes(true);
    delayed.resolve();
    expect(await pending).toBeFalse();
    expect(service.inventory().find(row => row.id === "codex")?.login).toBe("logged_out");
    expect(service.accountFor("codex")).toBe("unknown");
    expect(await retry()).toBeFalse();
    for (const scenario of ["apiKey", "429", "account_changed"]) {
      mode = scenario;
      await service.refreshRuntimes(true);
      expect(await retry()).toBeFalse();
      expect(service.accountFor("codex")).toBe("unknown");
    }
    mode = "timeout";
    await service.refreshRuntimes(true);
    let connected = true;
    const disconnected = service.retryCodexInventory(() => connected);
    connected = false;
    expect(await disconnected).toBeFalse();
    expect(await retry()).toBeFalse();
    await service.refreshRuntimes(true);
    const closing = retry();
    service.close();
    expect(await closing).toBeFalse();
    expect(calls).toBe(9);
  } finally { delayed.resolve(); service.close(); }
});

test("refreshing a known account drops previous probe quotas when the runtime no longer reports them", async () => {
  fakeBinary("codex", `[ "$1" = "--version" ] && echo "codex-cli 0.169.0"`);
  let response: Awaited<ReturnType<CodexAccountReader>> = codexAccount;
  const service = new InventoryService({
    paths: null, env: env(), sources: {}, probe: { ...hermetic, readCodexAccount: async () => response }, now: () => NOW,
  });
  try {
    await service.refreshRuntimes();
    expect(service.rateLimits()).toHaveLength(1);
    response = { account: response.account, rateLimits: null };
    await service.refreshRuntimes();
    expect(service.accountFor("codex")).not.toBe("unknown");
    expect(service.rateLimits()).toEqual([]);
  } finally {
    service.close();
  }
});

test("an inventory refresh leaves the native quota read to the separate scheduled probe", async () => {
  fakeBinary("codex", 'echo "codex-cli 0.172.0"');
  const modes: string[] = [];
  const service = new InventoryService({
    paths: null, sources: {}, env: env(), now: () => NOW,
    probe: { ...hermetic, readCodexAccount: async (_binary, _env, _deadline, mode = "both") => {
      modes.push(mode);
      return mode === "inventory" ? { account: codexAccount.account, rateLimits: null } : codexAccount;
    } },
  });
  try {
    await service.refreshRuntimes(true);
    expect(service.runtimeQuota().codex).toBeUndefined();
    expect(service.canProbeRuntimeQuota("codex")).toBe(true);
    expect(await service.refreshRuntimeQuota("codex", () => false)).toBe(false);
    expect(await service.refreshRuntimeQuota("codex", () => true)).toBe(true);
    expect(service.runtimeQuota().codex).toMatchObject({ observedAt: NOW, plan: "pro" });
    expect(modes).toEqual(["inventory", "quota"]);
  } finally { service.close(); }
});


test("published rate limits omit cached Codex observations with incomplete account identity", async () => {
  const paths = inventoryPaths(join(root, "bosun"));
  mkdirSync(join(root, "bosun"), { recursive: true });
  const legacy = accountId("codex", "user:user-fixture:");
  const complete = accountId("codex", codexAccountKey("user-fixture", "acct-fixture"));
  const states = [legacy, complete].map(account => ({
    runtime: "codex", account, native: "codex:primary", window: "weekly", status: "allowed",
    utilization: 0.25, limited: false, source: "session_log", resetAt: NOW + 10_000, windowMinutes: 10_080, at: NOW,
  }));
  writeFileSync(paths.rateLimits, JSON.stringify(states), { mode: 0o600 });
  const service = new InventoryService({
    paths, env: env(), timeZone: "UTC", now: () => NOW,
    sources: { codexSessions: [join(import.meta.dir, "fixtures", "codex", "sessions")] },
  });
  expect(service.rateLimits()).toEqual([]);
  await service.scanUsage();
  expect(service.rateLimits().map(limit => limit.account)).toEqual([complete]);
  service.close();
});

test("usage calendar reads only retained days outside the 90-day history", async () => {
  const dir = join(root, "calendar");
  mkdirSync(dir);
  const day = (age: number) => new Date(NOW - age * 86_400_000).toISOString();
  writeFileSync(join(dir, "usage.jsonl"), [0, 89, 90, 370, 371].map(age => JSON.stringify({
    type: "assistant", sessionId: "calendar", timestamp: day(age),
    message: { id: "m" + age, model: "claude-sonnet-4-6", usage: { input_tokens: 11, output_tokens: 2 } },
  })).join("\n") + "\n");
  const service = new InventoryService({ paths: null, env: env(), timeZone: "UTC", now: () => NOW,
    sources: { claudeProjects: [dir] } });
  try {
    const report = (await service.refreshUsage())!;
    const dates = (ages: number[]) => ages.map(age => day(age).slice(0, 10));
    expect(report.calendar?.rows.map(row => row.day)).toEqual(dates([370, 90]));
    expect(report.rows.map(row => row.day)).toEqual(dates([89, 0]));
    expect(report.publicModels?.days.map(row => row.day)).toEqual(dates([89, 0]));
  } finally {
    service.close();
  }
});

test("usage roots include custom Claude history and match the Codex launch account", () => {
  const inherited = { HOME: home, CLAUDE_CONFIG_DIR: join(root, "secondary"), CODEX_HOME: "relative-codex" };
  const launch = codexLaunch({ cwd: root, env: inherited });
  expect(launch.env.CODEX_HOME).toBe(resolve("relative-codex"));
  expect(defaultUsageSources(inherited)).toEqual({
    claudeProjects: [join(home, ".claude", "projects"), join(root, "secondary", "projects")],
    codexSessions: [join(launch.env.CODEX_HOME!, "sessions"), join(launch.env.CODEX_HOME!, "archived_sessions")],
    agyConversations: ["antigravity", "antigravity-cli", "antigravity-ide"].map(name => join(home, ".gemini", name, "conversations")),
    opencodeDb: join(home, ".local", "share", "opencode", "opencode.db"),
    grokSessions: join(home, ".grok", "sessions"),
  });
});
