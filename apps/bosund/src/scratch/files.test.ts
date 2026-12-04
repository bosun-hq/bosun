import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { b64u } from "@bosun/protocol";
import { ScratchWorkspace } from "./files.ts";

const thread = "thr_abcdefghijklmnopqrstuvwxyz";
const second = "thr_bbcdefghijklmnopqrstuvwxyz";
const reserved = new Uint8Array(32).fill(17);
const marker = ".bosun-allocation";

function fixture() {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "bosun-scratch-files-")));
  return { state, workspace: new ScratchWorkspace(state), close: () => rmSync(state, { recursive: true, force: true }) };
}

test("scratch allocates privately, recovers its publication and retires the allocation marker after pinning", () => {
  const { state, workspace, close } = fixture();
  try {
    expect(workspace.available()).toBe(true);
    expect(readdirSync(state)).toEqual([]);
    const pin = workspace.prepare(thread, reserved);
    expect(pin.path).toBe(workspace.path(thread, reserved));
    expect(basename(pin.path)).toMatch(/^scr_[a-z2-7]{52}$/);
    expect(workspace.path(second, reserved)).not.toBe(pin.path);
    expect(statSync(workspace.root).mode & 0o777).toBe(0o700);
    expect(statSync(pin.path).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(pin.path, marker), "utf8")).toBe(b64u(reserved));

    const restarted = new ScratchWorkspace(state);
    expect(restarted.prepare(thread, reserved)).toEqual(pin);
    restarted.retireMarker(thread, reserved, pin);
    restarted.retireMarker(thread, reserved, pin);
    expect(readdirSync(pin.path)).toEqual([]);
    expect(restarted.validate(thread, reserved, pin)).toBe(true);
    expect(restarted.validate(thread, reserved, { ...pin, birthtimeNs: "1" })).toBe(false);
    expect(() => restarted.prepare(thread, reserved)).toThrow("Scratch directory is unavailable");
  } finally { close(); }
});

test("scratch reuses a marked stage and preserves unrelated entries", () => {
  const { state, workspace, close } = fixture();
  try {
    mkdirSync(workspace.root, { mode: 0o700 });
    const final = workspace.path(thread, reserved);
    const stage = join(workspace.root, ".stage-" + basename(final));
    mkdirSync(stage, { mode: 0o700 });
    writeFileSync(join(stage, marker), b64u(reserved), { mode: 0o600 });
    const stat = statSync(stage, { bigint: true });
    const pin = workspace.prepare(thread, reserved);
    expect(pin.ino).toBe(String(stat.ino));
    expect(existsSync(stage)).toBe(false);

    const collision = workspace.path(second, reserved);
    mkdirSync(collision, { mode: 0o700 });
    writeFileSync(join(collision, "local-file"), "untouched");
    expect(() => workspace.prepare(second, reserved)).toThrow("Scratch directory is unavailable");
    expect(readFileSync(join(collision, "local-file"), "utf8")).toBe("untouched");
    renameSync(pin.path, join(workspace.root, "retained"));
    symlinkSync(join(workspace.root, "retained"), pin.path);
    expect(new ScratchWorkspace(state).validate(thread, reserved, pin)).toBe(false);
    expect(() => workspace.retireMarker(thread, reserved, pin)).toThrow("Scratch directory is unavailable");
    expect(readFileSync(join(workspace.root, "retained", marker), "utf8")).toBe(b64u(reserved));
  } finally { close(); }
});

test("scratch recovers one reservation after interruptions before the marker became durable", () => {
  const { state, workspace, close } = fixture();
  try {
    mkdirSync(workspace.root, { mode: 0o700 });
    const final = workspace.path(thread, reserved);
    const stage = join(workspace.root, ".stage-" + basename(final));
    // mkdir reached disk, then the next attempt wrote only part of the marker.
    mkdirSync(stage, { mode: 0o700 });
    mkdirSync(stage + "-1", { mode: 0o700 });
    const partial = b64u(reserved).slice(0, 9);
    writeFileSync(join(stage + "-1", marker), partial, { mode: 0o600 });
    const restarted = new ScratchWorkspace(state);
    const pin = restarted.prepare(thread, reserved);
    expect(pin.path).toBe(final);
    expect(readdirSync(stage)).toEqual([]);
    expect(readFileSync(join(stage + "-1", marker), "utf8")).toBe(partial);
    expect(readFileSync(join(final, marker), "utf8")).toBe(b64u(reserved));
    expect(restarted.prepare(thread, reserved)).toEqual(pin);

    const unrelated = join(workspace.root, ".stage-" + basename(workspace.path(second, reserved)));
    mkdirSync(unrelated, { mode: 0o700 });
    writeFileSync(join(unrelated, "local-file"), "untouched");
    expect(() => restarted.prepare(second, reserved)).toThrow("Scratch directory is unavailable");
    expect(readFileSync(join(unrelated, "local-file"), "utf8")).toBe("untouched");
    expect(existsSync(unrelated + "-1")).toBe(false);
  } finally { close(); }
});

test("scratch capability proof cleans only its disposable probe directories", () => {
  const { state, workspace, close } = fixture();
  try {
    const retained = ".scratch-capability-retained";
    mkdirSync(join(state, retained), { mode: 0o700 });
    writeFileSync(join(state, retained, "local-file"), "untouched");
    expect(workspace.available()).toBe(true);
    expect(workspace.available()).toBe(true);
    expect(readdirSync(state)).toEqual([retained]);
    expect(readFileSync(join(state, retained, "local-file"), "utf8")).toBe("untouched");
  } finally { close(); }
});

test("scratch fails closed on nonprivate roots and unsafe ancestors", () => {
  const { state, workspace, close } = fixture();
  try {
    mkdirSync(workspace.root, { mode: 0o700 });
    chmodSync(workspace.root, 0o750);
    expect(workspace.available()).toBe(false);
    expect(() => workspace.prepare(thread, reserved)).toThrow("Scratch directory is unavailable");
    const unsafe = join(state, "unsafe");
    const other = join(unsafe, "state");
    mkdirSync(unsafe, { mode: 0o700 });
    chmodSync(unsafe, 0o777);
    mkdirSync(other, { mode: 0o700 });
    expect(new ScratchWorkspace(other).available()).toBe(false);
    expect(readdirSync(other)).toEqual([]);
  } finally { close(); }
});

test("scratch counts logical bytes in nested regular files and hard links without following symlinks", () => {
  const { state, workspace, close } = fixture();
  try {
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    const limit = 1_073_741_824;
    const directory = join(pin.path, "nested");
    const file = join(directory, "payload");
    const outside = join(state, "outside");
    mkdirSync(directory);
    writeFileSync(file, "");
    writeFileSync(outside, "");
    truncateSync(outside, limit);
    symlinkSync(outside, join(directory, "link"));
    truncateSync(file, limit / 2);
    expect(workspace.hasBudget(thread, reserved, pin)).toBe(true);
    linkSync(file, join(pin.path, "hardlink"));
    expect(workspace.hasBudget(thread, reserved, pin)).toBe(false);
    unlinkSync(join(pin.path, "hardlink"));
    truncateSync(file, limit - 1);
    expect(workspace.hasBudget(thread, reserved, pin)).toBe(true);
    truncateSync(file, limit);
    expect(workspace.hasBudget(thread, reserved, pin)).toBe(false);
  } finally { close(); }
});

test("scratch refuses a directory whose entry count exceeds the inspection bound", () => {
  const { workspace, close } = fixture();
  try {
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    for (let entry = 0; entry < 100_000; entry++) writeFileSync(join(pin.path, `fixture-${entry}`), "");
    expect(workspace.hasBudget(thread, reserved, pin)).toBe(true);
    writeFileSync(join(pin.path, "beyond-bound"), "");
    expect(workspace.hasBudget(thread, reserved, pin)).toBe(false);
  } finally { close(); }
}, 60_000);

const quarantineNonce = b64u(new Uint8Array(16).fill(7));

test("scratch measures verified logical bytes within the shared listing budget", () => {
  const { workspace, close } = fixture();
  try {
    expect(workspace.managementAvailable()).toBe(true);
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    const file = join(pin.path, "file");
    writeFileSync(file, "fixture");
    linkSync(file, join(pin.path, "hardlink"));
    symlinkSync("/", join(pin.path, "link"));
    expect(workspace.measure(thread, reserved, pin, 2)).toEqual({ bytes: null, entries: 2 });
    expect(workspace.measure(thread, reserved, pin, 3)).toEqual({ bytes: 14, entries: 3 });
    truncateSync(file, 1_073_741_825);
    expect(workspace.measure(thread, reserved, pin, 3)).toMatchObject({ bytes: 1_073_741_824 });
    expect(workspace.measure(thread, reserved, pin, 0)).toEqual({ bytes: null, entries: 0 });
  } finally { close(); }
});

test("a capped nested measurement requires unchanged directory metadata while unwinding", () => {
  const { workspace, close } = fixture();
  try {
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    const nested = join(pin.path, "nested");
    mkdirSync(nested, { mode: 0o700 });
    const file = join(nested, "large");
    writeFileSync(file, "");
    truncateSync(file, 1_073_741_825);
    expect(workspace.measure(thread, reserved, pin, 2)).toEqual({ bytes: 1_073_741_824, entries: 2 });
    const outer = statSync(pin.path, { bigint: true });
    const inner = statSync(nested, { bigint: true });
    const fstat = fs.fstatSync;
    // Return fresh metadata for the same pinned inode after visiting its child.
    let checkedInner = false;
    const changed = spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
      const stat = fstat(fd, options);
      if ("mtimeNs" in stat) {
        if (stat.ino === inner.ino && stat.dev === inner.dev) checkedInner = true;
        if (checkedInner && stat.ino === outer.ino && stat.dev === outer.dev) {
          return Object.assign(stat, { mtimeNs: stat.mtimeNs + 1n });
        }
      }
      return stat;
    }) as typeof fs.fstatSync);
    try {
      expect(workspace.measure(thread, reserved, pin, 2)).toEqual({ bytes: null, entries: 2 });
    } finally { changed.mockRestore(); }
  } finally { close(); }
});

test("scratch recovery verifies its quarantine and unlinks only the pinned tree", async () => {
  const { state, workspace, close } = fixture();
  try {
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    const other = workspace.prepare(second, reserved);
    workspace.retireMarker(second, reserved, other);
    const nested = join(pin.path, "nested");
    const outside = join(other.path, "retained");
    mkdirSync(nested);
    writeFileSync(outside, "retained");
    symlinkSync(outside, join(nested, "external-link"));
    writeFileSync(join(nested, "internal"), "removed");
    expect(workspace.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("original");
    expect(await workspace.purge(thread, reserved, pin, quarantineNonce, () => true)).toBe(false);
    expect(await workspace.detach(thread, reserved, pin, quarantineNonce, () => true)).toBe(true);
    expect(existsSync(pin.path)).toBe(false);

    const restarted = new ScratchWorkspace(state);
    expect(restarted.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("detached");
    expect(await restarted.detach(thread, reserved, pin, quarantineNonce, () => true)).toBe(true);
    expect(await restarted.purge(thread, reserved, pin, quarantineNonce, () => true)).toBe(true);
    expect(restarted.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("absent");
    expect(await restarted.purge(thread, reserved, pin, quarantineNonce, () => true)).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("retained");
  } finally { close(); }
});

test("scratch refuses an unrelated quarantine or a symlink at the original path", async () => {
  const { workspace, close } = fixture();
  try {
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    const quarantine = join(workspace.root, ".scr-remove-" + quarantineNonce);
    mkdirSync(quarantine, { mode: 0o700 });
    writeFileSync(join(quarantine, "other"), "retained");
    expect(workspace.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("unsafe");
    expect(await workspace.detach(thread, reserved, pin, quarantineNonce, () => true)).toBe(false);
    expect(await workspace.purge(thread, reserved, pin, quarantineNonce, () => true)).toBe(false);
    expect(readFileSync(join(quarantine, "other"), "utf8")).toBe("retained");
    renameSync(pin.path, join(workspace.root, "moved"));
    symlinkSync(quarantine, pin.path);
    expect(workspace.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("unsafe");
    expect(await workspace.purge(thread, reserved, pin, quarantineNonce, () => true)).toBe(false);
    expect(readdirSync(quarantine)).toEqual(["other"]);
  } finally { close(); }
});

test("scratch stops on lost authority and can resume its exact partially purged quarantine", async () => {
  const { workspace, close } = fixture();
  try {
    const pin = workspace.prepare(thread, reserved);
    workspace.retireMarker(thread, reserved, pin);
    for (let file = 0; file < 130; file++) writeFileSync(join(pin.path, `fixture-${file}`), "");
    let allowed = true;
    const expiration = setTimeout(() => { allowed = false; }, 0);
    try { expect(await workspace.detach(thread, reserved, pin, quarantineNonce, () => allowed)).toBe(false); }
    finally { clearTimeout(expiration); }
    expect(workspace.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("original");
    expect(readdirSync(pin.path)).toHaveLength(130);
    expect(await workspace.detach(thread, reserved, pin, quarantineNonce, () => true)).toBe(true);
    const quarantine = join(workspace.root, ".scr-remove-" + quarantineNonce);
    expect(await workspace.purge(thread, reserved, pin, quarantineNonce, () => readdirSync(quarantine).length === 130)).toBe(false);
    expect(workspace.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("detached");
    expect(readdirSync(quarantine)).toHaveLength(129);
    expect(await workspace.purge(thread, reserved, pin, quarantineNonce, () => true)).toBe(true);
    expect(workspace.removalPosition(thread, reserved, pin, quarantineNonce)).toBe("absent");
  } finally { close(); }
});
