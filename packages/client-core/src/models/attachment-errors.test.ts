import { expect, test } from "bun:test";
import { BlobIntegrityError, BlobNetworkError, BlobNotFoundError, BlobStorageUnavailableError } from "@bosun/crypto/blob-transfer";
import { ProtocolError } from "@bosun/protocol";
import { canRetryRead, readStoredOrKept } from "./attachment-errors.ts";

const fail = (error: Error) => async (): Promise<Uint8Array> => { throw error; };
const bytes = new Uint8Array([1]);

async function outcome(storage: Error, machine?: Error | "offline" | "answers", more: { writerLocal?: boolean; at?: number } = {}) {
  try {
    await readStoredOrKept({
      at: 1000, now: 2000, writerLocal: false, ...more, storage: fail(storage),
      machine: machine && { online: machine !== "offline", read: machine instanceof Error ? fail(machine) : async () => bytes },
    });
    return "read";
  } catch (error) {
    return `${(error as ProtocolError).code}${canRetryRead(error) ? ", tried again" : ""}`;
  }
}

test("each reason for a missing file has its own words", async () => {
  const [gone, off, network, damaged] = [new BlobNotFoundError(), new BlobStorageUnavailableError(), new BlobNetworkError(), new BlobIntegrityError()];
  const refused = new ProtocolError("not_found", "");
  const local = { writerLocal: true };
  // An older machine cannot be asked.
  expect(await outcome(gone)).toBe("attachment_expired");
  expect(await outcome(off)).toBe("storage_unavailable");
  expect(await outcome(network)).toBe("attachment_not_synced, tried again");
  expect(await outcome(damaged)).toBe("attachment_corrupted, tried again");
  expect(await outcome(gone, undefined, local)).toBe("attachment_writer_local");
  // One that is away may have it.
  expect(await outcome(gone, "offline")).toBe("attachment_waits_for_machine, tried again");
  expect(await outcome(gone, "offline", { at: 2000 - 91 * 24 * 60 * 60 * 1000 })).toBe("attachment_expired");
  expect(await outcome(off, "offline")).toBe("attachment_waits_without_storage, tried again");
  expect(await outcome(network, "offline")).toBe("attachment_not_synced, tried again");
  expect(await outcome(damaged, "offline")).toBe("attachment_corrupted, tried again");
  // One that is there answers for every failure of the storage.
  for (const error of [gone, off, network, damaged]) expect(await outcome(error, "answers")).toBe("read");
  expect(await outcome(gone, refused)).toBe("attachment_expired");
  expect(await outcome(off, refused)).toBe("storage_unavailable");
  expect(await outcome(gone, refused, local)).toBe("attachment_expired");
  expect(await outcome(gone, new ProtocolError("timeout", ""))).toBe("attachment_not_synced, tried again");
  expect(await outcome(new ProtocolError("unsupported_storage", ""), "answers")).toBe("unsupported_storage");
});
