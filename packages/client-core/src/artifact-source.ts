import type { BlobReadStage } from "@bosun/crypto/blob-transfer";

/** A file up to this size may be asked of its machine while the storage is still silent. */
export const LATE_MACHINE_BYTES = 1024 * 1024;
/** How long the storage has for itself. A healthy one answers well within it. */
export const STORAGE_HEAD_START_MS = 1_000;

/** What one load took. It holds durations and states only, never a name, an address or a part of the file. */
export interface ArtifactReadTiming {
  source: "storage" | "machine" | "none";
  /** Why the machine was asked, if it was. */
  machine?: "storage_failed" | "storage_slow";
  /** Storage downloads that were started, and requests to the machine. */
  storageRequests: number;
  machineRequests: number;
  /** Milliseconds from the start until the storage gave a link, and until the download ended. */
  linkMs?: number;
  transferMs?: number;
  totalMs: number;
}

/** Neither place gave the file. `machine` is absent when it could not be asked. */
export class ArtifactReadFailure extends Error {
  constructor(readonly storage: unknown, readonly machine?: { error: unknown }) {
    super("No source gave the file");
  }
}

/**
 * Reads a file from the storage, and from the machine that made it when the storage fails or, for a small file, stays silent.
 * Each answer goes through `verify` first, so only content that matches the signed record can win.
 */
export async function readStorageOrMachine({ bytes, storage, machine, verify, headStartMs = STORAGE_HEAD_START_MS }: {
  bytes: number;
  storage: (options: { signal: AbortSignal; onStage: (stage: BlobReadStage) => void }) => Promise<Uint8Array>;
  /** Undefined when the machine cannot be asked now. */
  machine: () => (() => Promise<Uint8Array>) | undefined;
  verify: (plaintext: Uint8Array) => void;
  headStartMs?: number;
}): Promise<{ plaintext: Uint8Array; timing: ArtifactReadTiming }> {
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);
  const timing: ArtifactReadTiming = { source: "none", storageRequests: 0, machineRequests: 0, totalMs: 0 };
  const abandoned = new AbortController();
  const checked = async (source: "storage" | "machine", read: Promise<Uint8Array>) => {
    const plaintext = await read;
    verify(plaintext);
    return { source, plaintext };
  };
  let asked: Promise<{ source: "storage" | "machine"; plaintext: Uint8Array }> | undefined;
  const askMachine = (reason: NonNullable<ArtifactReadTiming["machine"]>) => {
    const read = asked ? undefined : machine();
    if (!read) return asked;
    timing.machine = reason;
    timing.machineRequests++;
    return asked = checked("machine", read());
  };

  const fromStorage = checked("storage", storage({
    signal: abandoned.signal,
    onStage: stage => {
      if (stage === "https_download") {
        timing.linkMs = since();
        timing.storageRequests++;
      } else if (stage === "verify") timing.transferMs = since();
    },
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ source: "storage" | "machine"; plaintext: Uint8Array }>((resolve, reject) => {
    if (bytes > LATE_MACHINE_BYTES) return;
    timer = setTimeout(() => void askMachine("storage_slow")?.then(resolve, reject), headStartMs);
  });
  const storageOrElse = fromStorage.catch(async (error: unknown) => {
    clearTimeout(timer);
    const second = askMachine("storage_failed");
    if (!second) throw new ArtifactReadFailure(error);
    return await second.catch((machineError: unknown) => { throw new ArtifactReadFailure(error, { error: machineError }); });
  });
  try {
    // A machine that fails first says nothing about the storage, which may still answer.
    const won = await Promise.race([storageOrElse, late.catch(() => storageOrElse)]);
    timing.source = won.source;
    timing.totalMs = since();
    return { plaintext: won.plaintext, timing };
  } finally {
    clearTimeout(timer);
    storageOrElse.catch(() => {});
    abandoned.abort();
  }
}

/** Leaves the times of a load where the developer tools and the tests find them. */
export function noteArtifactTiming(name: "bosun:artifact-read" | "bosun:artifact-open", ms: number, detail: object): void {
  try {
    const end = performance.now();
    performance.measure(name, { start: Math.max(0, end - ms), end, detail });
  } catch {
    // An old browser without these options goes without them.
  }
}
