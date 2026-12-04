import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { sealBlob } from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportVerifiedAttachment, type AttachmentExporter } from "../../apps/client/src/data/export-attachment";
import { BlobService } from "../../apps/account/src/blobs";

test("exports only verified binary bytes from committed storage with the source offline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bosun-attachment-export-"));
  const db = new Database(":memory:");
  const stored = new Map<string, Uint8Array<ArrayBuffer>>();
  const name = "archive.bin";
  const bytes = new Uint8Array([0, 255, 13, 10, 128, 1, 0]);
  const member = (device: string) => ({ device, account: "account" });
  let sourceOnline = true;
  let now = Date.now();
  const retentionMs = 60_000;
  const relay = new BlobService(db, {
    uploadUrl: "https://relay.test/v0/blobs/",
    retentionMs,
    now: () => now,
    active: ({ device }) => device === "reader" || (sourceOnline && device === "source"),
    objects: {
      async put(key, body) { stored.set(key, body.slice()); },
      async copy(from, to) {
        const data = stored.get(from);
        if (!data) throw new Error("Missing source object");
        stored.set(to, data.slice());
      },
      async delete(key) { stored.delete(key); },
      download(key) { return `https://storage.test/${key}`; },
    },
  });
  async function fetchObject(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init);
    if (request.method === "PUT") return relay.upload(request);
    const data = stored.get(new URL(request.url).pathname.slice(1));
    return data ? new Response(data) : new Response(null, { status: 404 });
  }
  function transfer(device: string) {
    const client = new BlobTransfer("wss://relay.test/ws", (message) => {
      if (device === "source" && !sourceOnline) return false;
      void relay.handle(member(device), message).then(reply => client.receive(reply));
      return true;
    }, fetchObject as typeof fetch);
    return client;
  }

  try {
    const source = transfer("source");
    const reference = await source.upload(bytes);
    sourceOnline = false;
    source.disconnect();
    const reader = transfer("reader");
    const read = async (ref = reference) => ({ name, bytes: await reader.download(ref) });
    const selected = join(directory, "user-selected.bin");
    const save: AttachmentExporter = async (suggested, verified) => {
      expect(suggested).toBe(name);
      await Bun.write(selected, verified);
      return true;
    };
    expect(await exportVerifiedAttachment(read, save, () => true)).toBe("saved");
    expect(await Bun.file(selected).bytes()).toEqual(bytes);
    await rm(selected);

    const missing = sealBlob(new Uint8Array([9])).reference;
    expect(await exportVerifiedAttachment(() => read(missing), save, () => true)).toBe("unavailable");
    now += retentionMs + 1;
    expect(await exportVerifiedAttachment(read, save, () => true)).toBe("unavailable");
    now -= retentionMs + 1;

    const ciphertext = stored.get(`blobs/account/${reference.blob}`);
    if (!ciphertext) throw new Error("Missing committed object");
    ciphertext[ciphertext.length - 1] = ciphertext[ciphertext.length - 1]! ^ 1;
    expect(await exportVerifiedAttachment(read, save, () => true)).toBe("unavailable");
    expect(await readdir(directory)).toEqual([]);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a dismissed save dialog cancels without reporting a save failure", async () => {
  const attachment = { name: "archive.bin", bytes: new Uint8Array([0, 255]) };
  const picked: string[] = [];
  expect(await exportVerifiedAttachment(async () => attachment, async (name) => {
    picked.push(name);
    return false;
  }, () => true)).toBe("cancelled");
  expect(picked).toEqual([attachment.name]);
});

test("leaving the requesting thread during verification does not open a save dialog", async () => {
  const pending = Promise.withResolvers<{ name: string; bytes: Uint8Array }>();
  let current = true;
  let dialogs = 0;
  const exporting = exportVerifiedAttachment(() => pending.promise, async () => {
    dialogs++;
    return true;
  }, () => current);
  current = false;
  pending.resolve({ name: "archive.bin", bytes: new Uint8Array() });
  expect(await exporting).toBe("cancelled");
  expect(dialogs).toBe(0);
});

test("a destination failure is distinct from an unavailable attachment", async () => {
  expect(await exportVerifiedAttachment(async () => ({
    name: "archive.bin", bytes: new Uint8Array(),
  }), async () => {
    throw new Error("Permission denied");
  }, () => true)).toBe("save_failed");
});
