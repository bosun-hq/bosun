import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BLOB_CHUNK_SIZE, BLOB_LIMIT, configureFileWorkerPool, FILE_WORKER_IDLE_MS, FILE_WORKER_POOL_MAX,
  fileWorkerPoolStats, listProjectTree, readProjectBlob, readProjectFile, TEXT_LIMIT,
} from "./index.ts";

let workspace: string;
let root: string;

beforeEach(() => {
  workspace = mkdtempSync(join(realpathSync(tmpdir()), "bosun-files-"));
  root = join(workspace, "project");
  mkdirSync(join(root, "src"), { recursive: true });
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

async function readBlob(path: string) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of readProjectBlob(root, path)) chunks.push(chunk);
  return chunks;
}

test("lists project directories, omits links, and reads an in-root symlink", async () => {
  await Bun.write(join(root, "src", "sign.ts"), "export const sign = true;\n");
  symlinkSync("src/sign.ts", join(root, "inside"));
  symlinkSync(".", join(root, "src", "cycle"));
  expect(await listProjectTree(root)).toEqual({
    truncated: false,
    entries: [{ name: "src", kind: "directory", truncated: false, children: [{ name: "sign.ts", kind: "file" }] }],
  });
  expect(await readProjectFile(root, "inside")).toEqual({
    kind: "text", text: "export const sign = true;\n", truncated: false,
  });
});

test("denies escaping paths and symlinks, including a sibling with the same prefix", async () => {
  const sibling = join(workspace, "project-private");
  mkdirSync(sibling);
  await Bun.write(join(sibling, "secret.txt"), "private sibling data");
  symlinkSync(sibling, join(root, "outside"));
  symlinkSync(join(sibling, "secret.txt"), join(root, "secret-link"));
  for (const path of ["../project-private/secret.txt", join(sibling, "secret.txt"), "src//x", "src/.", "src/"]) {
    await expect(readProjectFile(root, path)).rejects.toMatchObject({ code: "invalid_path" });
  }
  for (const path of ["outside/secret.txt", "src"]) {
    await expect(readProjectFile(root, path)).rejects.toMatchObject({ code: "denied" });
  }
  await expect(readBlob("secret-link")).rejects.toMatchObject({ code: "denied" });
  await expect(listProjectTree(root, "outside")).rejects.toMatchObject({ code: "denied" });
  await expect(readProjectFile(root, "missing")).rejects.toMatchObject({ code: "not_found" });
  await expect(readProjectFile(root, "src/\0")).rejects.toMatchObject({ code: "invalid_path" });
});

test("denies a project root replaced with a symlink after registration", async () => {
  const outside = join(workspace, "outside");
  mkdirSync(outside);
  await Bun.write(join(outside, "secret"), "other project");
  renameSync(root, join(workspace, "old-project"));
  symlinkSync(outside, root);
  await expect(readProjectFile(root, "secret")).rejects.toMatchObject({ code: "denied" });
  await expect(listProjectTree(root)).rejects.toMatchObject({ code: "denied" });
});

test("omits special files from the tree and rejects explicit reads", async () => {
  const fifo = join(root, "fifo");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  await expect(readProjectFile(root, "fifo")).rejects.toMatchObject({ code: "denied" });
  await expect(readBlob("fifo")).rejects.toMatchObject({ code: "denied" });
  expect((await listProjectTree(root)).entries.map((entry) => entry.name)).toEqual(["src"]);
});

test("caps text previews without misclassifying a split UTF-8 character, and detects binary", async () => {
  const prefix = "a".repeat(TEXT_LIMIT - 1);
  await Bun.write(join(root, "large.txt"), prefix + "雪");
  expect(await readProjectFile(root, "large.txt")).toEqual({ kind: "text", text: prefix, truncated: true });
  await Bun.write(join(root, "exact.txt"), prefix + "x");
  expect(await readProjectFile(root, "exact.txt")).toEqual({ kind: "text", text: prefix + "x", truncated: false });
  for (const [index, bytes] of [[0x61, 0], [0xff], [0xe2, 0x98]].entries()) {
    const name = `binary-${index}`;
    await Bun.write(join(root, name), Uint8Array.from(bytes));
    expect(await readProjectFile(root, name)).toEqual({ kind: "binary", truncated: false });
  }
});

test("streams independent bounded byte chunks and closes on early return", async () => {
  const bytes = Buffer.alloc(BLOB_CHUNK_SIZE + 3, 0xfe);
  bytes[BLOB_CHUNK_SIZE] = 0x7a;
  const name = join(root, "blob");
  await Bun.write(name, bytes);
  const chunks = await readBlob("blob");
  expect(chunks.map((data) => data.length)).toEqual([BLOB_CHUNK_SIZE, 3]);
  expect(Buffer.concat(chunks)).toEqual(bytes);
  for await (const first of readProjectBlob(root, "blob")) {
    expect(first.length).toBe(BLOB_CHUNK_SIZE);
    break;
  }
  truncateSync(name, BLOB_LIMIT + 1);
  await expect(readBlob("blob")).rejects.toMatchObject({ code: "too_large" });
  truncateSync(name, 0);
  expect(await readBlob("blob")).toEqual([]);
});

test("uses the tree budget breadth first and marks incomplete directories", async () => {
  for (const name of ["vendor", "docs", ".git", "node_modules"]) mkdirSync(join(root, name));
  for (let i = 0; i < 2_000; i++) mkdirSync(join(root, "vendor", String(i)));
  const tree = await listProjectTree(root);
  expect(tree.truncated).toBe(true);
  expect(tree.entries.map((entry) => entry.name)).toEqual(["docs", "src", "vendor"]);
  expect(tree.entries.find((entry) => entry.name === "vendor")).toMatchObject({ truncated: true });
});

test("marks the directory cut at maximum tree depth", async () => {
  mkdirSync(join(root, ...Array<string>(20).fill("deep")), { recursive: true });
  const tree = await listProjectTree(root);
  expect(tree.truncated).toBe(true);
  let newest = tree.entries.find((entry) => entry.name === "deep");
  while (newest?.kind === "directory" && newest.children.length) newest = newest.children[0];
  expect(newest).toEqual({ kind: "directory", name: "deep", children: [], truncated: true });
});

test("reuses a bounded worker pool (max 2) across calls and shuts down idle workers", async () => {
  expect(FILE_WORKER_POOL_MAX).toBe(2);
  expect(FILE_WORKER_IDLE_MS).toBe(30_000);
  configureFileWorkerPool({ shutdown: true, maxWorkers: FILE_WORKER_POOL_MAX, idleMs: 80 });
  try {
    await Bun.write(join(root, "src", "a.txt"), "hello a");
    await Bun.write(join(root, "src", "b.txt"), "hello b");
    // Run 8 concurrent operations: pool must spawn at most 2 workers total and reuse them.
    const results = await Promise.all([
      readProjectFile(root, "src/a.txt"),
      readProjectFile(root, "src/b.txt"),
      listProjectTree(root),
      readProjectFile(root, "src/a.txt"),
      readProjectFile(root, "src/b.txt"),
      listProjectTree(root),
      readProjectFile(root, "src/a.txt"),
      readProjectFile(root, "src/b.txt"),
    ]);
    expect(results[0]).toEqual({ kind: "text", text: "hello a", truncated: false });
    expect(results[1]).toEqual({ kind: "text", text: "hello b", truncated: false });
    const afterBurst = fileWorkerPoolStats();
    expect(afterBurst.spawnedTotal).toBeGreaterThanOrEqual(1);
    expect(afterBurst.spawnedTotal).toBeLessThanOrEqual(FILE_WORKER_POOL_MAX);
    expect(afterBurst.active).toBeLessThanOrEqual(FILE_WORKER_POOL_MAX);
    expect(afterBurst.busy).toBe(0);

    // Subsequent sequential reads reuse the already-warm pooled worker without spawning more.
    await readProjectFile(root, "src/a.txt");
    await readProjectFile(root, "src/b.txt");
    expect(fileWorkerPoolStats().spawnedTotal).toBe(afterBurst.spawnedTotal);

    // After the idle window expires, pooled workers terminate cleanly.
    await Bun.sleep(150);
    expect(fileWorkerPoolStats().active).toBe(0);

    // Pool transparently spawns again after idle shutdown.
    expect(await readProjectFile(root, "src/a.txt")).toEqual({ kind: "text", text: "hello a", truncated: false });
    expect(fileWorkerPoolStats().active).toBe(1);
  } finally {
    configureFileWorkerPool({ shutdown: true, maxWorkers: FILE_WORKER_POOL_MAX, idleMs: FILE_WORKER_IDLE_MS });
  }
});
