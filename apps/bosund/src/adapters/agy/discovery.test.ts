import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advertisedProfiles, profileMachine } from "../../profiles.ts";
import { currentAgyRow, probeRuntimes } from "../../inventory/runtimes-probe.ts";
import { ManagedAcpState } from "../managed-acp/state.ts";
import { listedDialect } from "./questions.fixture.ts";
import { AgyState, openAgyState } from "./state.ts";

const cleanup: string[] = [];
afterEach(async () => { for (const directory of cleanup.splice(0)) await rm(directory, { recursive: true, force: true }); });

/** A directory with an `agy` that answers `--version` and otherwise runs the hermetic ACP peer. */
async function installed(options: { version?: string; printed?: string; versionExit?: number; reports?: string; loggedOut?: boolean; acp?: "exit" | "hang" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "bosun-agy-discovery-"));
  cleanup.push(directory);
  const received = join(directory, "received.jsonl");
  const fixture = join(import.meta.dir, "fixture.ts");
  await writeFile(join(directory, "agy"), `#!${process.execPath}
if (process.argv[2] === "--version") { if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(4); process.stdout.write(${JSON.stringify(options.printed ?? `${options.version ?? "1.5.25"}\n`)}); process.exit(${options.versionExit ?? 0}); }
${options.acp === "exit" ? "process.exit(1);" : options.acp === "hang" ? "await new Promise(() => setInterval(() => {}, 1000));" : ""}
Object.assign(globalThis, { agyFixture: ${JSON.stringify({ received, version: options.reports ?? options.version ?? "1.5.25", loggedOut: options.loggedOut ?? false })} });
await import(${JSON.stringify(fixture)});
`);
  await chmod(join(directory, "agy"), 0o700);
  const probe = (agy: AgyState, timeoutMs = 10_000) => probeRuntimes({
    env: { PATH: directory, HOME: directory }, extraDirs: [], extraCandidates: {}, agy, skipQuota: true, timeoutMs,
  });
  const methods = async () => (await readFile(received, "utf8").catch(() => "")).split("\n").filter(Boolean)
    .map(line => JSON.parse(line).method).filter(Boolean);
  return { directory, probe, methods };
}

const tested = () => openAgyState({ cacheDirectory: null });
const agyOf = (result: Awaited<ReturnType<typeof probeRuntimes>>) => result.runtimes.find(runtime => runtime.id === "agy")!;

test("a CLI older than the supported minimum is reported outdated by version, and never started over ACP", async () => {
  const cli = await installed({ version: "1.5.20" });
  const row = agyOf(await cli.probe(tested()));
  expect(row).toMatchObject({
    id: "agy", name: "Antigravity", installed: true, version: "1.5.20", login: "unknown", accounts: [], buildState: "outdated",
    health: { ok: false, failure: { class: "runtime_unavailable", retryable: false, message: "Antigravity 1.5.20 is older than 1.5.25, the oldest version Bosun supports" } },
  });
  expect(row).not.toHaveProperty("models");
  expect(await cli.methods()).toEqual([]);
  expect(advertisedProfiles(row, profileMachine(undefined))).toEqual([]);
});

test("a supported version checks sign-in, closes its catalog session and reuses the cached result", async () => {
  const cli = await installed();
  const state = tested();
  const row = agyOf(await cli.probe(state));
  expect(row).toMatchObject({ installed: true, version: "1.5.25", login: "logged_in", health: { ok: true } });
  expect(row.models?.find(model => model.default)?.id).toBe("gemini-4-neon");
  expect(row).not.toHaveProperty("buildState");
  expect(await cli.methods()).toEqual(["initialize", "session/list", "initialize", "session/new", "session/close"]);
  expect(advertisedProfiles(row, profileMachine(undefined))).toEqual(["agy_native_default"]);
  expect(advertisedProfiles(row, profileMachine(["dsh_native_default"]))).toEqual([]);
  expect(advertisedProfiles(row, profileMachine(false))).toEqual([]);
  await cli.probe(state);
  expect(await cli.methods()).toEqual(["initialize", "session/list", "initialize", "session/new", "session/close"]);
  // A quarantine shows at once, before any new probe.
  state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
  const now = currentAgyRow(row, state, 1);
  expect(now).toMatchObject({ buildState: "quarantined", health: { ok: false } });
  expect(advertisedProfiles(now, profileMachine(undefined))).toEqual([]);
});

test("signed out is -32000 at session/list; a CLI that reports another version at initialize is gated before listing", async () => {
  const signedOut = await installed({ loggedOut: true });
  const row = agyOf(await signedOut.probe(tested()));
  expect(row.login).toBe("logged_out");
  expect(advertisedProfiles(row, profileMachine(undefined))).toEqual([]);
  const downgraded = await installed({ version: "1.5.25", reports: "1.5.20" });
  const gated = agyOf(await downgraded.probe(tested()));
  expect(gated).toMatchObject({ version: "1.5.20", login: "unknown", buildState: "outdated", health: { ok: false } });
  expect(await downgraded.methods()).toEqual(["initialize"]);
  const unparsable = await installed({ version: "1.5.25", reports: "next" });
  const unknown = agyOf(await unparsable.probe(tested()));
  expect(unknown).toMatchObject({ login: "unknown", health: { ok: false, failure: { message: "Antigravity did not report a version Bosun can check" } } });
  expect(unknown).not.toHaveProperty("buildState");
  expect(await unparsable.methods()).toEqual(["initialize"]);
});

test("an unparsable --version does not decide: the version initialize reports does", async () => {
  for (const printed of ["v1.5.25", "1.5.25-beta", "01.5.25", "agy version unknown"]) {
    const cli = await installed({ version: printed, reports: "1.5.25" });
    const row = agyOf(await cli.probe(tested()));
    expect(row).toMatchObject({ installed: true, version: "1.5.25", login: "logged_in", health: { ok: true } });
    expect(await cli.methods()).toEqual(["initialize", "session/list", "initialize", "session/new", "session/close"]);
  }
  // Only a parsable lower --version ends the probe early; "v1.4.0" is not parsable and so is checked at initialize.
  const prefixed = await installed({ version: "v1.4.0", reports: "1.5.25" });
  expect(agyOf(await prefixed.probe(tested()))).toMatchObject({ version: "1.5.25", health: { ok: true } });
  const outdated = await installed({ version: "v1.5.25", reports: "1.5.20" });
  expect(agyOf(await outdated.probe(tested()))).toMatchObject({ version: "1.5.20", buildState: "outdated", health: { ok: false } });
  // A parsable quarantined --version ends the probe before any process starts.
  const state = tested();
  state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
  const quarantined = await installed();
  expect(agyOf(await quarantined.probe(state))).toMatchObject({ buildState: "quarantined", health: { ok: false } });
  expect(await quarantined.methods()).toEqual([]);
});

test("only the literal first line of --version can end the probe early; a failed --version starts the process", async () => {
  // A parsable lower first line, with either line terminator, ends the probe before any process starts.
  for (const printed of ["1.5.20\n", "1.5.20\r\n", "1.5.20"]) {
    const cli = await installed({ printed, reports: "1.5.25" });
    expect(agyOf(await cli.probe(tested()))).toMatchObject({ version: "1.5.20", buildState: "outdated" });
    expect(await cli.methods()).toEqual([]);
  }
  // A blank first line, surrounding spaces or an empty output are not trimmed into a version: initialize decides.
  for (const printed of ["\n1.5.20\n", " 1.5.20\n", "1.5.20 \n", "", "\n"]) {
    const cli = await installed({ printed, reports: "1.5.25" });
    expect(agyOf(await cli.probe(tested()))).toMatchObject({ version: "1.5.25", login: "logged_in", health: { ok: true } });
    expect(await cli.methods()).toEqual(["initialize", "session/list", "initialize", "session/new", "session/close"]);
  }
  // A --version that fails does not decide either, whatever it printed.
  const failed = await installed({ printed: "1.5.20\n", versionExit: 1, reports: "1.5.25" });
  expect(agyOf(await failed.probe(tested()))).toMatchObject({ version: "1.5.25", login: "logged_in", health: { ok: true } });
  expect(await failed.methods()).toEqual(["initialize", "session/list", "initialize", "session/new", "session/close"]);
  const gated = await installed({ printed: "", versionExit: 2, reports: "1.5.20" });
  expect(agyOf(await gated.probe(tested()))).toMatchObject({ version: "1.5.20", buildState: "outdated", health: { ok: false } });
  expect(await gated.methods()).toEqual(["initialize"]);
});

test("a supported printed version whose ACP check ends before initialize reports one leaves the row unavailable", async () => {
  for (const acp of ["exit", "hang"] as const) {
    const cli = await installed({ acp });
    const state = tested();
    const row = agyOf(await cli.probe(state, acp === "hang" ? 500 : 10_000));
    expect(row).toMatchObject({ installed: true, version: "1.5.25", login: "unknown",
      health: { ok: false, failure: { class: "runtime_unavailable", message: "Antigravity did not report a version Bosun can check" } } });
    expect(row).not.toHaveProperty("buildState");
    expect(row).not.toHaveProperty("models");
    expect(advertisedProfiles(row, profileMachine(undefined))).toEqual([]);
    // Nothing was cached: the next probe checks over ACP again.
    expect(state.cachedLogin(join(cli.directory, "agy"), "1.5.25")).toBeUndefined();
  }
});

/** The shared state of a writer whose release lists `versions` for questions; no release lists any. */
const relaying = (versions: readonly string[] = ["1.5.25"], questions?: unknown) =>
  new ManagedAcpState(listedDialect({ versions }), { cacheDirectory: null, ...(questions !== undefined && { questions }) }) as AgyState;

test("a row says it relays questions only on a listed version, printed and reported, with the switch on and signed in", async () => {
  const relays = async (state: AgyState, options: Parameters<typeof installed>[0] = {}) => {
    const row = agyOf(await (await installed(options)).probe(state));
    return "relaysQuestions" in row;
  };
  expect(await relays(relaying())).toBe(true);
  expect(await relays(relaying(["1.5.25"], true))).toBe(true);
  expect(await relays(relaying(["1.5.25"], false))).toBe(false);
  expect(await relays(relaying(["1.5.25"], "yes"))).toBe(false);
  expect(await relays(relaying([]))).toBe(false);
  expect(await relays(tested())).toBe(false);
  expect(await relays(relaying(["1.5.26"]), { reports: "1.5.26" })).toBe(false);
  expect(await relays(relaying(), { reports: "1.5.26" })).toBe(false);
  expect(await relays(relaying(), { loggedOut: true })).toBe(false);
});

test("a quarantine takes the relay off the row at once", async () => {
  const state = relaying();
  const row = agyOf(await (await installed()).probe(state));
  expect(row.relaysQuestions).toBe(true);
  expect(currentAgyRow(row, state, 1).relaysQuestions).toBe(true);
  state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
  expect(currentAgyRow(row, state, 1)).not.toHaveProperty("relaysQuestions");
});
