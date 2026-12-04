import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { linuxGroupMembers } from "./system.ts";

test("Linux stop inventory requires complete membership and matching credentials", () => {
  const proc = mkdtempSync(`${tmpdir()}/bosun-proc-`);
  const mount = "1 0 0:1 / /proc rw - proc proc rw";
  const add = (pid: number, group: number, uid: number) => {
    mkdirSync(`${proc}/${pid}`);
    const fields = ["S", "1", String(group), ...Array(16).fill("0"), "42"];
    writeFileSync(`${proc}/${pid}/stat`, `${pid} (worker) ${fields.join(" ")}\n`);
    writeFileSync(`${proc}/${pid}/status`, `Uid:\t${Array(4).fill(uid).join("\t")}\n`);
  };
  try {
    add(10, 10, 1000);
    symlinkSync("10", `${proc}/self`);
    writeFileSync(`${proc}/self/status`, "NSpid:\t10\nUid:\t1000\t1000\t1000\t1000\n");
    writeFileSync(`${proc}/self/mountinfo`, mount);
    add(11, 11, 2000);
    expect(linuxGroupMembers(10, 1000, proc, 10)?.map(member => member.pid)).toEqual([10]);

    symlinkSync("vanished", `${proc}/13`);
    expect(linuxGroupMembers(10, 1000, proc, 10)?.map(member => member.pid)).toEqual([10]);

    add(12, 10, 2000);
    expect(linuxGroupMembers(10, 1000, proc, 10)).toBeNull();

    rmSync(`${proc}/12/stat`);
    expect(linuxGroupMembers(10, 1000, proc, 10)).toBeNull();

    rmSync(`${proc}/12`, { recursive: true });
    writeFileSync(`${proc}/self/mountinfo`, `${mount},hidepid=2`);
    expect(linuxGroupMembers(10, 1000, proc, 10)).toBeNull();
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});
