import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ancestorChain, CHAIN_MAX_BYTES, CHAIN_MAX_ENTRIES, chainContains, directoryIdentityAt, identityCapable, linkedId,
  readLinkedIdentity, systemReaders, type ChainEntry, type IdentityReaders,
} from "./linked-identity.ts";

const MAX_UINT64 = "18446744073709551615";
const MAX_BIRTH = "9223372036854775807999999999";
const identity = { device: "16777234", inode: "101", birthtimeNs: "1700000000000000001" };

const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-linked-identity-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Readers for a filesystem that exists only here: every path is a directory with the same identity. */
function fake(patch: Partial<IdentityReaders> & { dev?: bigint; ino?: bigint } = {}): IdentityReaders {
  const { dev = 1n, ino = 2n, ...readers } = patch;
  return {
    lstat: () => ({ dev, ino, isDirectory: () => true }) as unknown as BigIntStats,
    birthtime: () => 3n, fileSystem: () => "apfs", now: () => 0, ...readers,
  };
}

test("device, inode and birth time are accepted at their 64-bit bounds and rejected beyond them", () => {
  const max = { device: MAX_UINT64, inode: MAX_UINT64, birthtimeNs: MAX_BIRTH };
  expect(readLinkedIdentity(max)).toEqual(max);
  expect(readLinkedIdentity({ device: "0", inode: "0", birthtimeNs: "1" })).toEqual({ device: "0", inode: "0", birthtimeNs: "1" });
  for (const patch of [
    { device: "18446744073709551616" }, { inode: "18446744073709551616" }, { birthtimeNs: "9223372036854775808000000000" },
    { device: "01" }, { inode: "007" }, { birthtimeNs: "01" }, { device: "-1" }, { inode: "+1" }, { birthtimeNs: "-5" },
    { device: "" }, { inode: "1_000" }, { device: 7 as unknown as string }, { birthtimeNs: undefined as unknown as string },
  ]) expect(readLinkedIdentity({ ...identity, ...patch })).toBeUndefined();
  expect(readLinkedIdentity(null)).toBeUndefined();
  expect(readLinkedIdentity("identity")).toBeUndefined();
});

test("a birth time of 0 is read only where a directory may be birthless", () => {
  const birthless = { ...identity, birthtimeNs: "0" };
  expect(readLinkedIdentity(birthless)).toBeUndefined();
  expect(readLinkedIdentity(birthless, { birthless: true })).toEqual(birthless);
});

test("a directory identity is read without following a link", () => {
  const directory = join(root, "directory");
  mkdirSync(directory);
  writeFileSync(join(root, "file"), "");
  symlinkSync(directory, join(root, "link"));
  const read = directoryIdentityAt(directory)!;
  expect(readLinkedIdentity(read, { birthless: true })).toEqual(read);
  expect(directoryIdentityAt(join(root, "file"))).toBeUndefined();
  expect(directoryIdentityAt(join(root, "link"))).toBeUndefined();
  expect(() => directoryIdentityAt(join(root, "absent"))).toThrow(expect.objectContaining({ code: "ENOENT" }));
});

test("network, user-space and memory file systems and a missing birth time give no capability", () => {
  const capable = (type: string | number | undefined, platform: NodeJS.Platform, birthtimeNs = identity.birthtimeNs) =>
    identityCapable("/volume", { ...identity, birthtimeNs }, fake({ fileSystem: () => type }), platform);
  for (const type of ["apfs", "hfs"]) expect(capable(type, "darwin")).toBe(true);
  for (const type of [0xef53, 0x9123683e, 0x58465342]) expect(capable(type, "linux")).toBe(true);
  for (const type of ["nfs", "smbfs", "webdav", "macfuse", "tmpfs", undefined]) expect(capable(type, "darwin")).toBe(false);
  // nfs, smb2, fuse, tmpfs and overlayfs.
  for (const type of [0x6969, 0xfe534d42, 0x65735546, 0x01021994, 0x794c7630]) expect(capable(type, "linux")).toBe(false);
  // ext4 on a kernel or mount without STATX_BTIME, and a zero birth time elsewhere.
  expect(capable(0xef53, "linux", "0")).toBe(false);
  expect(capable("apfs", "darwin", "0")).toBe(false);
  expect(capable("apfs", "win32")).toBe(false);
});

/** The first usable directory on a file system of this type, so the real reader is exercised where one is available. */
function directoryOn(type: string | number): string | undefined {
  return [tmpdir(), process.cwd()].find(path => {
    try { return systemReaders.fileSystem(path) === type; } catch { return false; }
  });
}

describe("the system reader", () => {
  for (const [name, type, platform] of [
    ["APFS", "apfs", "darwin"], ["HFS+", "hfs", "darwin"],
    ["ext4", 0xef53, "linux"], ["btrfs", 0x9123683e, "linux"], ["xfs", 0x58465342, "linux"],
  ] as const) {
    const base = process.platform === platform ? directoryOn(type) : undefined;
    test.skipIf(!base)(`finds a directory on ${name} attachable, with a birth time`, () => {
      const directory = mkdtempSync(join(base!, "bosun-identity-fs-"));
      try {
        const read = directoryIdentityAt(directory)!;
        expect(read.birthtimeNs).not.toBe("0");
        expect(identityCapable(directory, read)).toBe(true);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

describe("ancestor chain", () => {
  test("runs from the directory to the root", () => {
    const directory = join(root, "chain", "a", "b");
    mkdirSync(directory, { recursive: true });
    const { ancestors, complete } = ancestorChain(directory);
    expect(complete).toBe(true);
    const names = [directory];
    while (dirname(names.at(-1)!) !== names.at(-1)) names.push(dirname(names.at(-1)!));
    expect(ancestors).toEqual(names.map(path => {
      const { device, inode, birthtimeNs } = directoryIdentityAt(path)!;
      return [device, inode, birthtimeNs];
    }));
  });

  test("stops incomplete after 64 entries", () => {
    const deep = join(root, ...Array<string>(CHAIN_MAX_ENTRIES + 4).fill("d"));
    mkdirSync(deep, { recursive: true });
    const { ancestors, complete } = ancestorChain(deep);
    expect(complete).toBe(false);
    expect(ancestors).toHaveLength(CHAIN_MAX_ENTRIES);
    // Exactly 64 entries including the root is complete.
    expect(ancestorChain("/" + Array<string>(CHAIN_MAX_ENTRIES - 1).fill("d").join("/"), fake()))
      .toMatchObject({ complete: true, ancestors: { length: CHAIN_MAX_ENTRIES } });
  });

  test("stops incomplete when the time bound passes before the root", () => {
    let clock = 0;
    const slow = fake({ now: () => (clock += 20) });
    const { ancestors, complete } = ancestorChain("/a/b/c/d/e", slow);
    expect(complete).toBe(false);
    expect(ancestors.length).toBeGreaterThan(0);
    expect(ancestors.length).toBeLessThan(6);
    clock = 0;
    expect(ancestorChain("/", slow).complete).toBe(true);
  });

  test("is incomplete at an ancestor that is unreadable, not a directory or out of range", () => {
    const denied = fake({ lstat: path => {
      if (path === "/a") throw Object.assign(new Error("denied"), { code: "EACCES" });
      return fake().lstat(path);
    } });
    expect(ancestorChain("/a/b", denied)).toMatchObject({ complete: false, ancestors: { length: 1 } });
    expect(ancestorChain("/a", fake({ lstat: () => ({ isDirectory: () => false }) as unknown as BigIntStats })))
      .toEqual({ complete: false, ancestors: [] });
    expect(ancestorChain("/a", fake({ ino: 1n << 64n }))).toEqual({ complete: false, ancestors: [] });
    expect(ancestorChain("/a", fake({ birthtime: () => BigInt(MAX_BIRTH) + 1n }))).toEqual({ complete: false, ancestors: [] });
    expect(ancestorChain("relative", fake())).toEqual({ complete: false, ancestors: [] });
    // A file system without birth times still gives a complete chain.
    expect(ancestorChain("/a", fake({ birthtime: () => 0n }))).toMatchObject({ complete: true, ancestors: [["1", "2", "0"], ["1", "2", "0"]] });
  });

  test.skipIf(process.getuid?.() === 0)("is incomplete below a directory without search permission", () => {
    const parent = join(root, "closed");
    const directory = join(parent, "inside");
    mkdirSync(directory, { recursive: true });
    chmodSync(parent, 0o000);
    try {
      expect(ancestorChain(directory)).toEqual({ complete: false, ancestors: [] });
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  test("never encodes more than 4 KiB, even with the largest values", () => {
    const largest = fake({ dev: BigInt(MAX_UINT64), ino: BigInt(MAX_UINT64), birthtime: () => BigInt(MAX_BIRTH) });
    const { ancestors, complete } = ancestorChain("/" + Array<string>(CHAIN_MAX_ENTRIES - 1).fill("d").join("/"), largest);
    expect(JSON.stringify(ancestors).length).toBeLessThanOrEqual(CHAIN_MAX_BYTES);
    expect(complete).toBe(false);
  });
});

test("containment is by device and inode, or by inode and a non-zero birth time on another device", () => {
  const chain = (...entries: ChainEntry[]) => entries;
  const above: ChainEntry = ["9", "1", "5"];
  const { device, inode, birthtimeNs } = identity;
  expect(chainContains(chain([device, inode, birthtimeNs], above), identity)).toBe(true);
  expect(chainContains(chain(above, [device, inode, "999"]), identity)).toBe(true);
  expect(chainContains(chain(["42", inode, birthtimeNs]), identity)).toBe(true);
  expect(chainContains(chain(["42", inode, "999"]), identity)).toBe(false);
  expect(chainContains(chain(["42", inode, "0"]), { ...identity, birthtimeNs: "0" })).toBe(false);
  expect(chainContains(chain([device, inode, "0"]), { ...identity, birthtimeNs: "0" })).toBe(true);
  expect(chainContains(chain([device, "102", birthtimeNs], above), identity)).toBe(false);
  expect(chainContains([], identity)).toBe(false);
});

test("a user-made worktree id is a stable function of the key, the project, the location and three identities", () => {
  const key = Uint8Array.from({ length: 32 }, (_, index) => index);
  const input = {
    project: "prj_fixture", path: "/Users/fixture/worktrees/feature",
    directory: identity,
    gitDir: { device: "16777234", inode: "102", birthtimeNs: "1700000000000000002" },
    common: { device: "16777234", inode: "103", birthtimeNs: "1700000000000000003" },
  };
  // HMAC-SHA256 over the JCS encoding, computed independently.
  const id = linkedId(key, input);
  expect(id).toBe("wtl_iavca4wetslthjbg3r2rvy3s2g");
  expect(linkedId(key, { ...input, directory: { ...identity, inode: "111" } })).not.toBe(id);
  expect(linkedId(key, { ...input, gitDir: { ...input.gitDir, birthtimeNs: "9" } })).not.toBe(id);
  expect(linkedId(key, { ...input, common: { ...input.common, device: "1" } })).not.toBe(id);
  expect(linkedId(key, { ...input, path: input.path + "2" })).not.toBe(id);
  expect(linkedId(key, { ...input, project: "prj_other" })).not.toBe(id);
  expect(linkedId(new Uint8Array(32), input)).not.toBe(id);
});
