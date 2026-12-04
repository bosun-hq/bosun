import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevice } from "@bosun/identity";
import { changeTerminalAccess, readLocalTerminalPolicy, readTerminalAccess, setLocalTerminalOverride, setLocalTerminalVeto } from "./policy.ts";

test("reading a replaced policy reopens it and keeps unrelated terminal grants", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "bosun-terminal-policy-"));
  const path = join(dir, "terminal-access.json");
  const replacement = join(dir, "replacement.json");
  const client = createDevice("client").device;
  const updated = createDevice("client").device;
  const fstat = fs.fstatSync;
  let replaced = false;
  try {
    fs.writeFileSync(path, JSON.stringify({ prj_keep: [client] }), { mode: 0o600 });
    fs.writeFileSync(replacement, JSON.stringify({ prj_keep: [client], prj_update: [updated] }), { mode: 0o600 });
    const race = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      if (!replaced) {
        fs.renameSync(replacement, path);
        replaced = true;
      }
      return fstat(fd);
    }) as typeof fstat);
    try {
      expect(readTerminalAccess(path)).toEqual(new Map([
        ["prj_keep", new Set([client])], ["prj_update", new Set([updated])],
      ]));
      expect(replaced).toBe(true);
    } finally { race.mockRestore(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("retains machine and device withdrawal fences after access is restored", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "bosun-terminal-policy-"));
  const path = join(dir, "terminal-policy.json");
  const grants = join(dir, "terminal-access.json");
  const project = "prj_demo";
  const client = createDevice("client").device;
  const other = createDevice("client").device;
  try {
    expect(readLocalTerminalPolicy(path)).toEqual({
      localOverride: null, machineFence: 0, vetoes: new Map(), vetoFences: new Map(),
    });
    setLocalTerminalOverride(path, "account", "disabled");
    setLocalTerminalOverride(path, null, "disabled");
    setLocalTerminalOverride(path, "account", "disabled");
    expect(readLocalTerminalPolicy(path)).toMatchObject({ localOverride: "account", machineFence: 1 });
    setLocalTerminalOverride(path, null, "account");
    expect(readLocalTerminalPolicy(path)).toMatchObject({ localOverride: null, machineFence: 1 });
    setLocalTerminalOverride(path, "disabled", "account");
    setLocalTerminalOverride(path, "disabled", "account");
    expect(readLocalTerminalPolicy(path)).toMatchObject({ localOverride: "disabled", machineFence: 2 });

    setLocalTerminalVeto(path, project, client, true);
    setLocalTerminalVeto(path, project, other, true);
    changeTerminalAccess(grants, project, client, true);
    expect(readLocalTerminalPolicy(path)?.vetoes.get(project)).toEqual(new Set([client, other]));
    setLocalTerminalVeto(path, project, client, false);
    expect(readLocalTerminalPolicy(path)?.vetoes.get(project)).toEqual(new Set([other]));
    expect(readLocalTerminalPolicy(path)?.vetoFences.get(project)).toEqual(new Map([[client, 1], [other, 1]]));
    setLocalTerminalVeto(path, project, client, true);
    expect(readLocalTerminalPolicy(path)?.vetoFences.get(project)?.get(client)).toBe(2);
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("rejects unsafe or malformed local policy instead of inheriting the default", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "bosun-terminal-policy-"));
  const path = join(dir, "terminal-policy.json");
  const target = join(dir, "target");
  try {
    fs.writeFileSync(target, JSON.stringify({ version: 1, localOverride: null, machineFence: 0, vetoes: {} }), { mode: 0o600 });
    fs.symlinkSync(target, path);
    expect(readLocalTerminalPolicy(path)).toBeUndefined();
    expect(() => setLocalTerminalOverride(path, "disabled", "account")).toThrow();
    fs.unlinkSync(path);

    fs.writeFileSync(path, fs.readFileSync(target), { mode: 0o644 });
    expect(readLocalTerminalPolicy(path)).toBeUndefined();
    fs.chmodSync(path, 0o600);
    fs.writeFileSync(path, JSON.stringify({ version: 1, localOverride: "bad", machineFence: 0, vetoes: {} }));
    expect(readLocalTerminalPolicy(path)).toBeUndefined();
    fs.writeFileSync(path, " ".repeat(64 * 1024 + 1));
    expect(readLocalTerminalPolicy(path)).toBeUndefined();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
