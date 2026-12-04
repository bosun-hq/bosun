import { afterEach, beforeEach, expect, test } from "bun:test";
import { addEntry, buildCommand, createAccount, createDevice, deviceSigner, DeviceList, genesisEntry, joinRequest, openCommand } from "@bosun/identity";
import { b64u, genesisHash, openRecord, resultCommandId } from "@bosun/protocol";
import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReference, mapFileReference, MAX_SNAPSHOT_BYTES, parseReadRef, parseReferenceRecord, readReference, type ReferenceRecord } from "./index.ts";

import { parseTaskReferences, TaskReferenceReads } from "./task-references.ts";

const me = createDevice("machine");
const recipient = createDevice("client");
const other = createDevice("client");
const account = createAccount().keys;
const list = new DeviceList(account.account);
list.append(genesisEntry(account, joinRequest(recipient, account.account), 1));
for (const device of [me, other]) list.append(addEntry(list, deviceSigner(recipient), joinRequest(device, account.account), 2));
const writer = { deviceId: me.device, signingSeed: me.sign.seed };
const thread = "thr_source";
const threadKey = { id: "k1", key: new Uint8Array(32).fill(2) };
const write = { writer, thread, threadKey, seq: 1, epoch: 0, prev: genesisHash() };
const requestId = "cmd_read";
let temp: string;
let root: string;

beforeEach(async () => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), "bosun-refs-"));
  root = join(temp, "source");
  await Bun.write(join(root, "src/example.txt"), "first\r\nprivate α\r\n\r\nfourth\r\n");
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

function verified(created: Awaited<ReturnType<typeof createReference>>): ReferenceRecord {
  const opened = openRecord(created.envelope, {
    thread, writer: { deviceId: writer.deviceId, publicKey: me.sign.publicKey },
    threadKeys: () => threadKey.key,
  });
  if (!opened.supported) throw new Error("Expected a supported ref record");
  return parseReferenceRecord(opened.body, thread);
}

function git(...args: string[]) {
  const output = Bun.spawnSync(["git", "-C", root, ...args], { stderr: "pipe" });
  if (output.exitCode) throw new Error(output.stderr.toString());
  return output.stdout.toString().trim();
}

function request(body: { op: string; [key: string]: unknown }) {
  return buildCommand({ list, from: recipient, to: me.device, id: requestId, body });
}

async function reply(record: ReferenceRecord, range?: readonly [number, number], accessRoot = root) {
  const envelope = await readReference(request({ op: "read_ref", ref: record.item, ...(range && { range }) }), {
    list, me,
    lookup: async (ref, sender) => {
      expect(ref).toBe(record.item);
      expect(sender.device).toBe(recipient.device);
      return { thread, record, root: accessRoot };
    },
    canRead: async (sourceThread, sender, ref) =>
      sourceThread === thread && sender.device === recipient.device && ref === record.item,
  });
  expect(JSON.stringify(envelope)).not.toContain("private α");
  expect(envelope.id).toMatch(/^res_[a-z2-7]{26}$/);
  expect(() => openCommand(envelope, { list, me: other })).toThrow();
  const opened = openCommand(envelope, { list, me: recipient });
  expect(opened.sender.device).toBe(me.device);
  expect(opened.body).toMatchObject({ op: "command_result", replyTo: requestId });
  return opened.body;
}

async function read(record: ReferenceRecord, range?: readonly [number, number]) {
  const body = await reply(record, range);
  expect(body).toMatchObject({ outcome: "accepted", disposition: "applied" });
  return body.reference;
}

test("seals a file range with the Git base and reads the source's original version", async () => {
  git("init", "-q");
  git("config", "remote.origin.url", "https://fake-token@github.com/acme/example.git");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial", "--allow-empty");
  const created = await createReference(write, { type: "file_range", root, path: "src/example.txt", lines: [2, 3] });
  const wire = JSON.stringify(created.envelope);
  for (const plaintext of ["private α", "src/example.txt", "github.com", created.ref, "snapshot"]) expect(wire).not.toContain(plaintext);

  const record = verified(created);
  expect(record.data).toMatchObject({
    type: "file_range", machine: writer.deviceId, path: "src/example.txt", lines: [2, 3],
    base: { remote: "https://github.com/acme/example", commit: git("rev-parse", "HEAD") },
    snapshot: "private α\r\n", uri: `bosun://thread/${thread}/ref/${record.item.slice(4)}`,
  });
  expect(JSON.stringify(record.data)).not.toContain("fake-token");
  expect(await read(record, [1, 2])).toMatchObject({ ref: record.item, source: "file", text: "first\r\nprivate α", lines: [1, 2] });
  expect(await read(record)).toMatchObject({ source: "file", text: "first\r\nprivate α\r\n\r\nfourth\r\n" });

  const target = join(temp, "target");
  expect(mapFileReference(record, thread)).toEqual({ version: "snapshot_only", snapshot: "private α\r\n" });
  await Bun.write(join(target, "src/example.txt"), await Bun.file(join(root, "src/example.txt")).bytes());
  const project = { root: target, remote: "git@github.com:acme/example.git" };
  expect(mapFileReference(record, thread, project)).toMatchObject({ version: "match", path: join(target, "src/example.txt") });
  await Bun.write(join(target, "src/example.txt"), "a different version");
  expect(mapFileReference(record, thread, project)).toMatchObject({ version: "changed", snapshot: "private α\r\n" });

  await Bun.write(join(root, "src/example.txt"), "new private data");
  expect(await read(record)).toMatchObject({ source: "snapshot", text: "private α\r\n", lines: [2, 3], capturedAt: record.ts });
  expect(await read(record, [3, 3])).toMatchObject({ source: "snapshot", text: "", lines: [3, 3] });
  expect(await reply(record, [1, 3])).toMatchObject({ outcome: "rejected", reason: "invalid_range" });
});

test("only the source and an authorized lookup can serve a reference", async () => {
  const record = verified(await createReference(write, { type: "terminal", text: "safe output" }));
  const cmd = { op: "read_ref", ref: record.item };
  const access = { list, me, lookup: async () => ({ thread, record }), canRead: async () => true };
  const denied = [
    { ...access, lookup: async () => null },
    { ...access, canRead: async () => false },
    { ...access, lookup: async () => ({ thread, record: { ...record, data: { ...record.data, machine: other.device } } }) },
  ];
  for (const scope of denied) {
    const result = await readReference(request(cmd), scope);
    const { body } = openCommand(result, { list, me: recipient });
    expect(body).toMatchObject({ outcome: "rejected", reason: "not_found" });
    expect(body.reference).toBeUndefined();
  }
  const forged = { ...request(cmd), id: "cmd_tampered" };
  await expect(readReference(forged, access)).rejects.toMatchObject({ code: "bad_signature" });
  expect(() => parseReadRef({ op: "read_ref", ref: "../../etc/passwd" })).toThrow("invalid_ref");
  expect(() => parseReadRef({ ...cmd, range: [3, 2] })).toThrow("invalid_range");
});

test("read_ref rejects unknown fields before lookup and accepts the command checkpoint", async () => {
  const record = verified(await createReference(write, { type: "terminal", text: "safe output" }));
  const cmd = { op: "read_ref", ref: record.item };
  expect(parseReadRef({ ...cmd, ckpt: list.checkpoint(), range: [1, 1] })).toEqual({ ref: record.item, range: [1, 1] });

  let lookups = 0;
  for (const extra of [{ thread }, { path: "src/example.txt" }, { origin: "user" }]) {
    const result = await readReference(request({ ...cmd, ...extra }), {
      list,
      me,
      lookup: async () => {
        lookups++;
        return { thread, record };
      },
      canRead: async () => true,
    });
    const { body } = openCommand(result, { list, me: recipient });
    expect(body).toMatchObject({ outcome: "rejected", reason: "invalid_ref" });
    expect(body.reference).toBeUndefined();
  }
  expect(lookups).toBe(0);
});

test("a reference read defers a newer checkpoint and rejects a verified fork before lookup", async () => {
  const record = verified(await createReference(write, { type: "terminal", text: "safe output" }));
  const cmd = { op: "read_ref", ref: record.item };
  const prior = DeviceList.verify(list.entries.slice(0, 2), { account: account.account });
  let lookups = 0;
  const access = {
    list: prior,
    me,
    lookup: async () => {
      lookups++;
      return { thread, record };
    },
    canRead: async () => true,
  };
  await expect(readReference(request(cmd), access)).rejects.toMatchObject({ code: "list_behind" });

  prior.append(addEntry(prior, deviceSigner(recipient), joinRequest(createDevice("client"), account.account), 2));
  const result = await readReference(request(cmd), access);
  const { body } = openCommand(result, { list, me: recipient });
  expect(body).toMatchObject({ outcome: "rejected", reason: "fork" });
  expect(body.reference).toBeUndefined();
  expect(lookups).toBe(0);
});

test("rejects traversal, symlinks and non-files without exposing outside content", async () => {
  await Bun.write(join(temp, "secret.txt"), "secret outside");
  symlinkSync(join(temp, "secret.txt"), join(root, "linked.txt"));
  symlinkSync(temp, join(root, "linked-dir"));
  symlinkSync(temp, join(temp, "linked-root"));
  const file = { type: "file_range", root, lines: [1, 1] } as const;
  for (const path of ["../secret.txt", "/etc/passwd", "src/../../secret.txt", "src\\example.txt", "src/./example.txt"]) {
    await expect(createReference(write, { ...file, path })).rejects.toMatchObject({ code: "invalid_ref" });
  }
  for (const path of ["linked.txt", "linked-dir/secret.txt", "src"]) {
    await expect(createReference(write, { ...file, path })).rejects.toMatchObject({ code: "unavailable" });
  }
  await expect(createReference(write, { ...file, root: join(temp, "linked-root"), path: "secret.txt" })).rejects.toMatchObject({ code: "unavailable" });
});

test("seals terminal and image snapshots and validates their ranges and sizes", async () => {
  const terminal = verified(await createReference(write, { type: "terminal", text: "cmd\ninitial\nprivate α\nlast", lines: [2, 4] }));
  expect(await read(terminal, [3, 4])).toMatchObject({ type: "terminal", source: "snapshot", text: "private α\nlast", lines: [3, 4] });
  const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3sAAAAASUVORK5CYII=", "base64"));
  const image = verified(await createReference(write, { type: "image", bytes: png, mime: "image/png" }));
  expect(await read(image)).toMatchObject({ type: "image", source: "snapshot", mime: "image/png", base64url: b64u(png) });
  expect(await reply(image, [1, 1])).toMatchObject({ outcome: "rejected", reason: "invalid_range" });
  await expect(createReference(write, { type: "image", bytes: png, mime: "image/jpeg" })).rejects.toMatchObject({ code: "unsupported_content" });
  await expect(createReference(write, { type: "image", bytes: new Uint8Array(MAX_SNAPSHOT_BYTES + 1), mime: "image/png" })).rejects.toMatchObject({ code: "too_large" });
  await expect(createReference(write, { type: "terminal", text: "界".repeat(MAX_SNAPSHOT_BYTES / 2) })).rejects.toMatchObject({ code: "too_large" });
  await expect(createReference(write, { type: "terminal", text: "\u001b".repeat(MAX_SNAPSHOT_BYTES) })).rejects.toMatchObject({ code: "too_large" });
  await Bun.write(join(root, "large.txt"), `small\n${"x".repeat(MAX_SNAPSHOT_BYTES)}\nlast`);
  const largeText = verified(await createReference(write, { type: "file_range", root, path: "large.txt", lines: [1, 1] }));
  expect(await read(largeText)).toMatchObject({ source: "snapshot", text: "small" });
  expect(await reply(largeText, [2, 3])).toMatchObject({ outcome: "rejected", reason: "too_large" });
  expect(await read(largeText, [3, 3])).toMatchObject({ text: "last" });
});


test("rejects private paths and hard links at capture", async () => {
  const paths = [".env.development", ".git/config", "deploy/id_ed25519", "deploy/client.key"];
  for (const path of paths) {
    await Bun.write(join(root, path), "private credential");
    await expect(createReference(write, { type: "file_range", root, path, lines: [1, 1] })).rejects.toMatchObject({ code: "denied" });
  }
  const outside = join(temp, "credential");
  await Bun.write(outside, "private credential");
  linkSync(outside, join(root, "notes.txt"));
  await expect(createReference(write, { type: "file_range", root, path: "notes.txt", lines: [1, 1] })).rejects.toMatchObject({ code: "denied" });
});

test("validates the source thread and Git remote even when a target path exists", async () => {
  const record = verified(await createReference(write, { type: "file_range", root, path: "src/example.txt", lines: [1, 1] }));
  expect(() => mapFileReference(record, "thr_another")).toThrow("invalid_ref");
  const commit = "0".repeat(40);
  for (const base of [{ commit }, { commit, remote: "repos/x" }, { commit, remote: "file:repos/x" }]) {
    const peer = { ...record, data: { ...record.data, base } };
    expect(() => mapFileReference(peer, thread, { root, remote: "/srv/local.git" })).toThrow("invalid_ref");
  }
  const peer = { ...record, data: { ...record.data, base: { commit, remote: "https://example.test/owner/repo" } } };
  expect(mapFileReference(peer, thread, { root, remote: "repos/x" })).toMatchObject({ version: "snapshot_only" });
});

test("task capture validation binds each completed copy to the authenticated source and parent thread", async () => {
  const item = verified(await createReference(write, { type: "message_text", text: "the original" }));
  const entry = { ref: item.item, record: item };
  expect(parseTaskReferences([entry], thread, me.device)).toEqual([entry]);
  expect(parseTaskReferences([{ ref: item.item }], thread, me.device)).toEqual([{ ref: item.item }]);
  expect(() => parseTaskReferences([entry], thread, other.device)).toThrow(expect.objectContaining({ code: "invalid_ref" }));
  expect(() => parseTaskReferences([entry], "thr_other", me.device)).toThrow(expect.objectContaining({ code: "invalid_ref" }));
  expect(() => parseTaskReferences([entry, entry], thread, me.device)).toThrow(expect.objectContaining({ code: "invalid_ref" }));
  expect(() => parseTaskReferences([{ ...entry, record: { ...item, data: { ...item.data,
    snapshot: "α".repeat(MAX_SNAPSHOT_BYTES),
  } } }], thread, me.device)).toThrow(expect.objectContaining({ code: "too_large" }));
});

test("task reads correlate signed replies and bound exact file results before using them", async () => {
  const item = verified(await createReference(write, { type: "file_range", root, path: "src/example.txt", lines: [2, 2] }));
  const request = buildCommand({ list, from: recipient, to: me.device, id: "cmd_task_ref",
    body: { op: "read_ref", ref: item.item, range: [2, 2] } });
  const envelope = buildCommand({ list, from: me, to: recipient.device, id: resultCommandId(request),
    body: { op: "command_result", replyTo: request.id } });
  const base = { op: "command_result", replyTo: request.id, at: item.ts };
  const reference = { ref: item.item, type: "file_range", source: "file", text: item.data.snapshot, lines: [2, 2], capturedAt: item.ts } as const;
  const accepted = { ...base, outcome: "accepted", disposition: "applied", reference };
  const transport = new TaskReferenceReads();
  const signal = new AbortController().signal;
  const read = (body: Record<string, unknown>) => transport.read(item, [2, 2], signal, request, () => {
    // In production, Bosund has already verified the signature, recipient and checkpoint.
    expect(transport.matches({ ...envelope, from: other.device })).toBe(false);
    expect(transport.matches({ ...envelope, id: "res_other" })).toBe(false);
    transport.receive(envelope, body);
    return true;
  });
  expect(await read(accepted)).toEqual(reference);
  await expect(read({ ...accepted, replyTo: "cmd_other" })).rejects.toMatchObject({ code: "invalid_ref" });
  const { replyTo: _missing, ...uncorrelated } = accepted;
  await expect(read(uncorrelated)).rejects.toMatchObject({ code: "invalid_ref" });
  await expect(read({ ...accepted, reference: { ...reference, ref: "ref_other" } })).rejects.toMatchObject({ code: "invalid_ref" });
  await expect(read({ ...accepted, reference: { ...reference, text: "α".repeat(MAX_SNAPSHOT_BYTES) } }))
    .rejects.toMatchObject({ code: "too_large" });
  await expect(read({ ...accepted, reference: { ...reference, lines: [1, 2] } })).rejects.toMatchObject({ code: "invalid_ref" });
  await expect(read({ ...accepted, reference: { ...reference, source: "snapshot", text: "different" } }))
    .rejects.toMatchObject({ code: "invalid_ref" });
  await expect(read({ ...base, outcome: "rejected", reason: "not_found" })).rejects.toMatchObject({ code: "not_found" });
  expect(await read({ ...base, outcome: "rejected", reason: "unavailable" })).toEqual({ ...reference, source: "snapshot" });
});
