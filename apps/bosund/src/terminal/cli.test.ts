import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addEntry, createDevice, DeviceList, deviceSigner, joinRequest, prepareFirstDevice, revokeEntry } from "@bosun/identity";
import { bosunPaths } from "../config.ts";
import { SqliteEventLog } from "../eventlog.ts";
import { loadMachineKey, persistMachinePair } from "../identity.ts";
import { FileProjectRegistry, projectsPath } from "../projects/index.ts";
import { terminalDirectory } from "./cwd.ts";
import { readLocalTerminalPolicy } from "./policy.ts";
import { TerminalPreferenceStore } from "./preference.ts";

async function withTerminalFixture(run: (fixture: Awaited<ReturnType<typeof terminalFixture>>) => Promise<void>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-terminal-cli-")));
  try {
    await run(await terminalFixture(home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function terminalFixture(home: string) {
  const paths = bosunPaths(join(home, ".bosun"));
  const machine = await loadMachineKey(paths);
  const first = prepareFirstDevice();
  const local = first.device.device;
  const account = first.keys.account;
  const list = DeviceList.verify([first.genesis], { account });
  const second = createDevice("client");
  const revoked = createDevice("client");
  const signer = deviceSigner(first.device);
  for (const device of [machine, second, revoked]) {
    list.append(addEntry(list, signer, joinRequest(device, account), Date.now()));
  }
  list.append(revokeEntry(list, signer, revoked.device, Date.now()));
  const log = new SqliteEventLog(paths.stateDb);
  try {
    persistMachinePair(log.db, { account, list, ckpt: list.checkpoint(), relay: "wss://relay.invalid" });
    log.db.query("INSERT INTO identity_state (k, v) VALUES ('terminal_local_client', ?)").run(local);
  } finally {
    log.close();
  }

  const file = projectsPath(paths);
  const policy = join(paths.home, "terminal-access.json");
  const localPolicy = join(paths.home, "terminal-policy.json");
  function writeProjects(projects: object[]) {
    writeFileSync(file, JSON.stringify({ version: 1, projects }), { mode: 0o600 });
  }
  async function runCli(args: string[], preload?: string) {
    const options = preload ? ["--preload", preload] : [];
    const child = Bun.spawn([process.execPath, "--no-env-file", ...options, join(import.meta.dir, "../cli.ts"), ...args], {
      cwd: home, env: { HOME: home, BOSUN_HOME: paths.home }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  const cli = (...args: string[]) => runCli(args);
  return { home, paths, account, file, policy, localPolicy, writeProjects, cli, runCli, local, second: second.device, revoked: revoked.device, machine: machine.device };
}

test("terminal CLI keeps withdrawal fences across disabling, inheritance, and reallow", async () => {
  await withTerminalFixture(async ({ home, paths, account, machine, localPolicy, writeProjects, cli, local }) => {
    const project = "prj_auto";
    const path = join(home, "auto");
    mkdirSync(path);
    const { path: _, ...terminalIdentity } = terminalDirectory(path)!;
    writeProjects([{ id: project, path, terminalIdentity, source: "discovered" }]);

    expect((await cli("terminal", "policy", "disabled")).code).toBe(0);
    expect((await cli("terminal", "deny", project, "--this-client")).code).toBe(0);
    expect((await cli("terminal", "policy", "account")).code).toBe(0);
    expect(readLocalTerminalPolicy(localPolicy)).toMatchObject({ localOverride: "account", machineFence: 1 });
    expect(readLocalTerminalPolicy(localPolicy)?.vetoes.get(project)).toEqual(new Set([local]));
    expect((await cli("terminal", "allow", project, "--this-client")).code).toBe(0);
    expect(readLocalTerminalPolicy(localPolicy)?.vetoes.get(project)).toBeUndefined();
    expect(readLocalTerminalPolicy(localPolicy)?.vetoFences.get(project)?.get(local)).toBe(1);

    const log = new SqliteEventLog(paths.stateDb);
    try { new TerminalPreferenceStore(log.db, account, machine).set("disabled", 0); }
    finally { log.close(); }
    expect((await cli("terminal", "policy", "inherit")).code).toBe(0);
    expect(readLocalTerminalPolicy(localPolicy)).toMatchObject({ localOverride: null, machineFence: 2 });
  });
});

test.each(["--this-client", "--device"])("terminal allow by listed ID with %s pins a legacy manual project for only the requested client", async flag => {
  await withTerminalFixture(async ({ home, file, policy, writeProjects, cli, local, second }) => {
    const project = "prj_demo-project";
    const path = join(home, "demo-project");
    mkdirSync(path);
    writeProjects([{ id: project, path, source: "manual" }]);
    const stale = flag === "--device" ? [second, local] : [second];
    writeFileSync(policy, JSON.stringify({ [project]: stale, prj_keep: [second] }), { mode: 0o600 });

    const listed = await cli("project", "list", "--json");
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.out)).toEqual([{ id: project, path }]);
    const registry = new FileProjectRegistry(file);
    expect(registry.terminalDirectory(project)).toBeUndefined();

    const flags = flag === "--this-client" ? [flag] : [flag, local];
    expect(await cli("terminal", "allow", project, ...flags)).toEqual({ code: 0, out: `已授权 ${project} ${local}\n`, err: "" });
    expect(registry.terminalDirectory(project)).toEqual(terminalDirectory(path));
    const grants = await cli("terminal", "list", "--json");
    expect(grants.code).toBe(0);
    expect(JSON.parse(grants.out)).toEqual([{ project: "prj_keep", device: second }, { project, device: local }]);
    const stat = statSync(policy);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.uid).toBe(process.geteuid!());
  });
});

test("terminal allow accepts an exact name or registered root and stores only project IDs", async () => {
  await withTerminalFixture(async ({ home, policy, writeProjects, cli, local, second }) => {
    const id = "prj_demo-project";
    const path = join(home, "demo-project");
    mkdirSync(path);
    writeProjects([{ id, path, name: "Demo Project" }, { id: "prj_other", path: join(home, "other"), name: id }]);

    expect(await cli("terminal", "allow", "Demo Project", "--this-client")).toEqual({ code: 0, out: `已授权 ${id} ${local}\n`, err: "" });
    expect((await cli("terminal", "allow", path, "--device", second)).code).toBe(0);
    expect((await cli("terminal", "allow", "--this-client", "--", "~/demo-project")).code).toBe(0);
    expect((await cli("terminal", "allow", id, "--this-client")).code).toBe(0);
    expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({ [id]: [local, second] });

    expect((await cli("terminal", "deny", "Demo Project", "--this-client")).code).toBe(0);
    writeProjects([]);
    expect((await cli("terminal", "deny", id, "--device", second)).code).toBe(0);
    expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({});
  });
});

test("terminal treats an ID-shaped project name as an ID and accepts the registered path instead", async () => {
  await withTerminalFixture(async ({ home, file, policy, writeProjects, cli, local, second }) => {
    const id = "prj_registered";
    const name = "prj_display-name";
    const path = join(home, "checkout");
    mkdirSync(path);
    writeProjects([{ id, path, name }]);
    writeFileSync(policy, JSON.stringify({ [name]: [second] }), { mode: 0o600 });

    const refused = await cli("terminal", "allow", name, "--this-client");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("请改用登记目录");
    expect(new FileProjectRegistry(file).terminalDirectory(id)).toBeUndefined();
    expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({ [name]: [second] });

    expect((await cli("terminal", "allow", path, "--this-client")).code).toBe(0);
    expect((await cli("terminal", "deny", name, "--device", second)).code).toBe(0);
    expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({ [id]: [local] });
    expect((await cli("terminal", "deny", path, "--this-client")).code).toBe(0);
    expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({});
  });
});

test.each(["re-register", "retry"])("a failed terminal pin write leaves no grant when the operator chooses to %s", async next => {
  await withTerminalFixture(async ({ home, file, policy, writeProjects, cli, runCli, local, second }) => {
    const id = "prj_checkout";
    const path = join(home, "checkout");
    mkdirSync(path);
    writeProjects([{ id, path }]);
    const originalProjects = readFileSync(file, "utf8");
    const unrelated = { prj_keep: [second] };
    writeFileSync(policy, JSON.stringify({ ...unrelated, [id]: [second] }), { mode: 0o600 });

    // Collide with only the registry's exclusive staging write in the real CLI process.
    const uuid = "00000000-0000-4000-8000-000000000000";
    const preload = join(home, "registry-write-failure.ts");
    writeFileSync(preload, `crypto.randomUUID = () => ${JSON.stringify(uuid)};\n`);
    writeFileSync(`${file}.${uuid}.tmp`, "fixture collision", { mode: 0o600 });
    const failed = await runCli(["terminal", "allow", id, "--this-client"], preload);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("EEXIST");
    expect(readFileSync(file, "utf8")).toBe(originalProjects);

    const registry = new FileProjectRegistry(file);
    if (next === "re-register") {
      const replacement = join(home, "replacement");
      mkdirSync(replacement);
      expect((await cli("project", "add", replacement, "--id", id)).code).toBe(1);
      expect(registry.terminalDirectory(id)).toBeUndefined();
      expect((await cli("project", "add", replacement)).code).toBe(0);
      expect(registry.terminalDirectory("prj_replacement")).toEqual(terminalDirectory(replacement));
      expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual(unrelated);
    } else {
      expect(registry.terminalDirectory(id)).toBeUndefined();
      expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual(unrelated);
      expect((await cli("terminal", "allow", id, "--this-client")).code).toBe(0);
      expect(registry.terminalDirectory(id)).toEqual(terminalDirectory(path));
      expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({ ...unrelated, [id]: [local] });
    }
  });
});

test("terminal allow leaves registry and policy untouched for ineligible projects or devices", async () => {
  await withTerminalFixture(async ({ home, file, policy, writeProjects, cli, local, second, revoked, machine }) => {
    const path = join(home, "legacy");
    const other = join(home, "other");
    const replaced = join(home, "replaced");
    const unregistered = join(home, "unregistered");
    for (const dir of [path, other, replaced, unregistered, join(path, "subdir")]) mkdirSync(dir);
    const { path: _, ...oldPin } = terminalDirectory(replaced)!;
    renameSync(replaced, join(home, "original"));
    mkdirSync(replaced);
    writeProjects([
      { id: "prj_legacy", path, name: "Legacy" },
      { id: "prj_named", path: other, name: "Duplicate" },
      { id: "prj_discovered", path: other, name: "Duplicate", source: "discovered" },
      { id: "prj_alias", path: other, name: "Other" },
      { id: "prj_replaced", path: replaced, terminalIdentity: oldPin },
      { id: "prj_invalid", path, terminalIdentity: { device: 1 } },
      { id: "prj_home", path: home },
      { id: "prj_missing", path: join(home, "missing") },
    ]);
    const originalProjects = readFileSync(file, "utf8");
    const originalPolicy = JSON.stringify({ prj_legacy: [second] });
    writeFileSync(policy, originalPolicy, { mode: 0o600 });
    for (const selector of ["prj_unknown", "Leg", "prj_missing", "prj_home", "prj_replaced", "prj_invalid",
      "prj_discovered", "Duplicate", other, join(path, "subdir"), unregistered]) {
      expect((await cli("terminal", "allow", selector, "--this-client")).code).toBe(1);
    }
    for (const device of [revoked, machine, prepareFirstDevice().device.device]) {
      expect(await cli("terminal", "allow", "prj_legacy", "--device", device)).toEqual({
        code: 1, out: "", err: "bosun: 此设备不是当前账号的有效客户端\n",
      });
    }
    expect(readFileSync(file, "utf8")).toBe(originalProjects);
    expect(readFileSync(policy, "utf8")).toBe(originalPolicy);

    chmodSync(policy, 0o644);
    expect((await cli("terminal", "allow", "prj_legacy", "--device", local)).err).toContain("终端授权文件的权限或格式不正确");
    expect(readFileSync(file, "utf8")).toBe(originalProjects);
    expect(readFileSync(policy, "utf8")).toBe(originalPolicy);
    expect(statSync(policy).mode & 0o777).toBe(0o644);
  });
}, 15_000);
