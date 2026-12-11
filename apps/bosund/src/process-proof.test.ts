// The process proof of a cancelled paused attempt (protocol §5.7), with throwaway processes and a made-up procfs.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootId, evaluate, pidNamespace, processKey, VERIFIED_CONTAINMENT, type BoundProcess, type ProcessKey, type ProofRow,
  type ProofSystem,
} from "./process-proof.ts";

const supported = process.platform === "darwin" || process.platform === "linux";
const children: Bun.Subprocess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill(9); await child.exited; }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "bosun-proof-"));
  dirs.push(dir);
  return dir;
}

const present = (pid: number) => {
  const now = processKey(pid);
  if (now.kind !== "present") throw new Error(`process ${pid} is ${now.kind}`);
  return now;
};

test.skipIf(!supported)("an in-place exec keeps the identity and changes only the executable", async () => {
  const script = join(temp(), "exec.ts");
  writeFileSync(script, [
    `process.stdout.write("ready\\n");`,
    `await Bun.stdin.stream().getReader().read();`,
    `process.execve("/bin/sh", ["/bin/sh", "-c", "echo replaced; exec /bin/sleep 30"], {});`,
  ].join("\n"));
  const child = Bun.spawn([process.execPath, script], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  children.push(child);
  const reader = child.stdout.getReader();
  let output = "";
  const until = async (line: string) => {
    while (!output.includes(line)) {
      const { value, done } = await reader.read();
      if (done) throw new Error("child ended early");
      output += new TextDecoder().decode(value);
    }
  };
  await until("ready");
  const before = present(child.pid);
  child.stdin.write("go\n");
  child.stdin.flush();
  await until("replaced");
  let after = present(child.pid);
  for (let i = 0; i < 200 && after.exe === before.exe; i++) {
    await Bun.sleep(10);
    after = present(child.pid);
  }
  expect(after.key).toBe(before.key);
  expect(after.group).toBe(before.group);
  expect(after.exe).not.toBe(before.exe);
});

test.skipIf(!supported)("a live process is present, a reaped one absent, and an impossible pid unreadable", async () => {
  const child = Bun.spawn(["/bin/sleep", "30"]);
  children.push(child);
  expect(present(child.pid).key).toBeTruthy();
  expect(present(child.pid).key).not.toBe(present(process.pid).key);
  child.kill(9);
  await child.exited;
  expect(processKey(child.pid)).toEqual({ kind: "absent" });
  expect(processKey(0)).toEqual({ kind: "unreadable" });
  expect(processKey(-child.pid)).toEqual({ kind: "unreadable" });
  expect(processKey(process.pid, "win32")).toEqual({ kind: "unreadable" });
});

test.skipIf(!supported || process.getuid!() === 0)("another user's process is unreadable, never absent", () => {
  expect(processKey(1)).toEqual({ kind: "unreadable" });
});

test.skipIf(!supported)("the host has a stable boot identifier and process namespace", () => {
  expect(bootId()).toBeTruthy();
  expect(bootId()).toBe(bootId());
  expect(pidNamespace()).toBeTruthy();
  expect(bootId("win32")).toBeNull();
  expect(pidNamespace("win32")).toBeNull();
});

/** A procfs of our own pid namespace as `linuxProcVisible` expects it, with one more process in it. */
function fakeProc(options: { hidepid?: boolean } = {}) {
  const proc = temp();
  const self = 4242;
  mkdirSync(join(proc, String(self)));
  writeFileSync(join(proc, String(self), "status"), `Name:\tbosund\nNSpid:\t${self}\n`);
  writeFileSync(join(proc, String(self), "mountinfo"),
    `22 28 0:21 / /proc rw,nosuid - proc proc rw${options.hidepid ? ",hidepid=2" : ""}\n`);
  symlinkSync(String(self), join(proc, "self"));
  const add = (pid: number, start: string, state = "S") => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    const fields = [state, "1", "77", ...Array(16).fill("0"), start, "0"];
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (a (name)) ${fields.join(" ")}\n`);
  };
  return { proc, self, add, read: (pid: number): ProcessKey => processKey(pid, "linux", proc, self) };
}

test("the Linux key reads present, absent and unreadable from procfs", () => {
  const host = fakeProc();
  host.add(100, "555");
  host.add(101, "555", "Z");
  mkdirSync(join(host.proc, "102"));
  writeFileSync(join(host.proc, "102", "stat"), "nonsense");
  expect(host.read(100)).toEqual({ kind: "present", key: "t:555", group: 77, exe: "" });
  expect(host.read(101)).toEqual({ kind: "absent" });
  expect(host.read(102)).toEqual({ kind: "unreadable" });
  expect(host.read(103)).toEqual({ kind: "absent" });
  // A restricted procfs can hide a live process, so nothing on it is ever absent.
  const restricted = fakeProc({ hidepid: true });
  expect(restricted.read(103)).toEqual({ kind: "unreadable" });
});

const bound: BoundProcess = { pid: 100, key: "t:555", group: 77, ns: "ns1", exe: "/x", mode: "inherited", version: "1.0.0" };
const row: ProofRow = { runtime: "fixture", purpose: "limit_resume", boot: "boot-a", process: bound };
const system = (now: ProcessKey, boot: string | null = "boot-a", ns = "ns1"): ProofSystem =>
  ({ platform: "linux", bootId: () => boot, pidNamespace: () => ns, processKey: () => now });
const LIST = [{ runtime: "fixture", version: "1.0.0", platform: "linux", launchMode: "inherited" }] as const;
const GONE: ProcessKey = { kind: "absent" };
const same: ProcessKey = { kind: "present", key: "t:555", group: 77, exe: "/other" };

test("the verified list ships empty, so an exited receiver settles nothing", () => {
  expect(VERIFIED_CONTAINMENT).toEqual([]);
  expect(evaluate(row, false, system(GONE))).toBeNull();
  expect(evaluate(row, false, system(GONE), LIST)).toBe("exited");
});

test("on a verified configuration only an absent or a different key counts as gone", () => {
  // The Linux key is a conservative match: an equal start tick may be another process, and it still holds.
  expect(evaluate(row, false, system(same), LIST)).toBeNull();
  expect(evaluate(row, false, system({ ...same, key: "t:556" }), LIST)).toBe("exited");
  expect(evaluate(row, false, system({ kind: "unreadable" }), LIST)).toBeNull();
  expect(evaluate(row, false, system(GONE, "boot-a", "ns2"), LIST)).toBeNull();
  expect(evaluate({ ...row, process: { ...bound, version: "1.0.1" } }, false, system(GONE), LIST)).toBeNull();
  const { version: _version, ...unversioned } = bound;
  expect(evaluate({ ...row, process: unversioned }, false, system(GONE), LIST)).toBeNull();
});

test("a changed boot settles; an unreadable or unstamped one holds", () => {
  expect(evaluate(row, false, system(same, "boot-b"))).toBe("rebooted");
  expect(evaluate(row, true, system(same, "boot-b"))).toBe("rebooted");
  expect(evaluate(row, false, system(GONE, null), LIST)).toBeNull();
  expect(evaluate({ ...row, boot: "" }, false, system(GONE, "boot-b"), LIST)).toBeNull();
});

test("an unbound row is unwritten only once its start is no longer in flight, and never for a legacy obligation", () => {
  const unbound = { ...row, process: null };
  expect(evaluate(unbound, true, system(GONE))).toBeNull();
  expect(evaluate(unbound, false, system(GONE))).toBe("never_written");
  expect(evaluate({ ...unbound, purpose: "legacy" }, false, system(GONE))).toBeNull();
  expect(evaluate({ ...unbound, purpose: "legacy" }, false, system(GONE, "boot-b"))).toBe("rebooted");
});
