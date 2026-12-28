// What a client makes of the answers of account servers before and after 0.1.8.
import { expect, test } from "bun:test";
import { sealBlob } from "./blob.ts";
import { BlobNotFoundError, BlobStorageUnavailableError, ThreadBlobTransfers } from "./blob-transfer.ts";

const untagged = { v: 0, t: "error", code: "unknown_type" };

function client(answer: (message: Record<string, unknown>) => Record<string, unknown> | undefined) {
  const sent: string[] = [];
  const transfers: ThreadBlobTransfers = new ThreadBlobTransfers("ws://127.0.0.1:1/ws", message => {
    sent.push(message.t);
    const reply = answer(message);
    if (reply) queueMicrotask(() => transfers.receive(reply));
    return true;
  }, () => true);
  return { transfers, sent };
}
const { reference } = sealBlob(new Uint8Array(4));

test("a new server without storage says so in the answer to the request", async () => {
  const { transfers, sent } = client(message => ({ v: 0, t: "rejected", id: message.id, code: "storage_unavailable" }));
  await expect(transfers.download("thr_1", reference)).rejects.toBeInstanceOf(BlobStorageUnavailableError);
  expect(sent).toEqual(["blob_get"]);
});

test("one that said so in its welcome is not asked", async () => {
  const { transfers, sent } = client(() => undefined);
  transfers.noteStorage(false);
  await expect(transfers.download("thr_1", reference)).rejects.toBeInstanceOf(BlobStorageUnavailableError);
  expect(sent).toEqual([]);
});

test("an old server without storage is asked once more, so that its answer is about storage", async () => {
  const { transfers, sent } = client(() => untagged);
  await expect(transfers.download("thr_1", reference)).rejects.toBeInstanceOf(BlobStorageUnavailableError);
  expect(sent).toEqual(["blob_get", "blob_touch"]);
});

test("an unknown request of something else does not end a download", async () => {
  let waiting: Record<string, unknown> | undefined;
  const { transfers } = client(message => {
    if (message.t === "blob_touch") return { v: 0, t: "blob_touched", id: message.id, blobs: [] };
    waiting = message;
    return undefined;
  });
  const download = transfers.download("thr_1", reference);
  await Bun.sleep(1);
  // Push registration, for example.
  expect(transfers.receive(untagged)).toBe(false);
  await Bun.sleep(5);
  expect(transfers.storageAvailability()).not.toBe("unavailable");
  transfers.receive({ v: 0, t: "rejected", id: waiting!.id, code: "not_found" });
  await Bun.sleep(1);
  transfers.receive({ v: 0, t: "rejected", id: waiting!.id, code: "not_found" });
  await expect(download).rejects.toBeInstanceOf(BlobNotFoundError);
});

test("a server that has storage never means it with an unknown request", async () => {
  const { transfers, sent } = client(message => message.t === "blob_get" ? { v: 0, t: "rejected", id: message.id, code: "not_found" } : untagged);
  transfers.noteStorage(true);
  expect(transfers.receive(untagged)).toBe(false);
  await expect(transfers.download("thr_1", reference)).rejects.toBeInstanceOf(BlobNotFoundError);
  expect(sent).toEqual(["blob_get", "blob_get"]);
});
