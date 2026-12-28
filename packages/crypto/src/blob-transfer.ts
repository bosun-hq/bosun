import { blobCiphertextBytes, isBlobId, openBlob, sealBlob, type BlobReference } from "./blob.ts";
import {
  BETTER_UPLOAD_ATTACHMENTS_ROUTE,
  BETTER_UPLOAD_PATH,
  BETTER_UPLOAD_ROUTE,
  BetterUploadHttpError,
  executeBetterUploadTransfer,
  validateBetterUploadTargetUrl,
} from "./better-upload-client.ts";

type Wire = Record<string, unknown> & { v: 0; t: string };
type Exchange = {
  operation: string; expected: readonly string[]; probing?: boolean;
  resolve: (msg: Record<string, unknown>) => void; reject: (error: Error) => void;
};
const RPC_MS = 10_000;
const TRANSFER_MS = 300_000;

/** A reservation was refused before any bytes were uploaded for this attempt. */
export class BlobQuotaError extends Error {
  readonly code = "quota" as const;
  constructor() { super("Blob transfer unavailable"); }
}

/** The requested blob does not exist or has expired on storage. */
export class BlobNotFoundError extends Error {
  readonly code = "not_found" as const;
  constructor() { super("Blob transfer unavailable"); }
}

/** The server does not have attachment blob storage configured. */
export class BlobStorageUnavailableError extends Error {
  readonly code = "storage_unavailable" as const;
  constructor() { super("Blob storage unavailable"); }
}

/** Network or relay session dropped during transfer. */
export class BlobNetworkError extends Error {
  readonly code = "network" as const;
  constructor() { super("Blob transfer network error"); }
}

/** Downloaded ciphertext failed digest, length, header, or AEAD verification. */
export class BlobIntegrityError extends Error {
  readonly code = "integrity" as const;
  constructor(detail?: string) {
    super(detail ? `Blob integrity verification failed: ${detail}` : "Blob integrity verification failed");
  }
}

export interface BlobTransferProgressOptions {
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: number) => void) | undefined;
}

export type BlobReadStage = "blob_get" | "https_download" | "verify";

interface BlobReadOptions extends BlobTransferProgressOptions {
  onStage?: ((stage: BlobReadStage) => void) | undefined;
}

export interface BlobTransferOptions {
  /** Allow loopback `http://127.0.0.1` / `http://localhost` presigned URLs for local dev & tests only. */
  allowInsecureLoopback?: boolean;
}

export type ServerBlobStorageState = "unknown" | "available" | "unavailable";

function normalizeTransferOptions(opts?: AbortSignal | BlobReadOptions): BlobReadOptions {
  if (!opts) return {};
  if (opts instanceof AbortSignal) return { signal: opts };
  return opts;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "[::1]" || lower === "::1" || /^127(?:\.\d{1,3}){3}$/.test(lower);
}

/** One upload and download client over an existing account-authenticated relay session. */
export class BlobTransfer {
  private readonly pending = new Map<string, Exchange>();
  private readonly origin: string;
  private readonly host: string;
  private readonly allowInsecureLoopback: boolean;
  private session = new AbortController();
  private storageState: ServerBlobStorageState = "unknown";

  constructor(
    relayUrl: string,
    private readonly send: (message: Wire) => boolean,
    // Browsers reject fetch when it is called as a method of another object.
    private readonly request = fetch.bind(globalThis) as typeof fetch,
    options?: BlobTransferOptions,
  ) {
    const url = new URL(relayUrl);
    url.protocol = "https:";
    this.origin = url.origin;
    this.host = url.host;
    this.allowInsecureLoopback = options?.allowInsecureLoopback === true;
  }

  storageAvailability(): ServerBlobStorageState {
    return this.storageState;
  }

  markStorageUnavailable(): void {
    this.storageState = "unavailable";
  }

  /** The relay said when it welcomed this device that it stores files. */
  markStorageAvailable(): void {
    this.storageState = "available";
  }

  resetStorageAvailability(): void {
    this.storageState = "unknown";
  }

  /**
   * Zero-side-effect probe using `blob_touch` with an empty list:
   * - Servers with S3_BUCKET reply `blob_touched` -> "available"
   * - Servers without S3_BUCKET reply `rejected` with `storage_unavailable`, and before 0.1.8
   *   `{ t: "error", code: "unknown_type" }` -> "unavailable"
   * - Offline/timeout -> "unknown" (does not cache permanent refusal)
   */
  async probeStorageAvailable(deadline?: AbortSignal): Promise<ServerBlobStorageState> {
    if (this.storageState !== "unknown") return this.storageState;
    const signal = deadline ? AbortSignal.any([this.session.signal, deadline]) : this.session.signal;
    try {
      await this.rpc("blob_touch", { blobs: [] }, ["blob_touched"], RPC_MS, signal, true);
      this.storageState = "available";
      return "available";
    } catch (error) {
      if (error instanceof BlobStorageUnavailableError) {
        this.storageState = "unavailable";
        return "unavailable";
      }
      return "unknown";
    }
  }

  async upload(plaintext: Uint8Array, opts?: AbortSignal | BlobTransferProgressOptions): Promise<BlobReference> {
    const { signal, onProgress } = normalizeTransferOptions(opts);
    onProgress?.(0.05);
    const { ciphertext, reference } = sealBlob(plaintext);
    onProgress?.(0.15);
    await this.uploadCiphertext(reference.blob, ciphertext, { signal, onProgress });
    onProgress?.(1);
    return reference;
  }

  /** Retry a durably staged immutable object, verifying its digest and key before sending. */
  async uploadSealed(reference: BlobReference, ciphertext: Uint8Array): Promise<BlobReference> {
    openBlob(reference, ciphertext).fill(0);
    await this.uploadCiphertext(reference.blob, ciphertext);
    return reference;
  }

  /** Upload an immutable object whose caller supplied its content-addressed ciphertext. */
  async uploadCiphertext(blob: string, ciphertext: Uint8Array, opts?: AbortSignal | BlobTransferProgressOptions): Promise<void> {
    if (!isBlobId(blob)) throw unavailable();
    if (this.storageState === "unavailable") throw new BlobStorageUnavailableError();
    const { signal: deadline, onProgress } = normalizeTransferOptions(opts);
    const signal = deadline ? AbortSignal.any([this.session.signal, deadline]) : this.session.signal;
    const answer = await this.rpc("blob_put", { blob, bytes: ciphertext.byteLength }, ["blob_put_ticket", "blob_exists"], RPC_MS, signal);
    this.storageState = "available";
    if (answer.blob !== blob) throw unavailable();
    if (answer.t === "blob_exists") {
      onProgress?.(1);
      return;
    }
    const { ticket } = answer;
    if (!isBlobId(ticket)) throw unavailable();
    const betterUploadUrl = this.betterUploadEndpoint(answer);
    if (betterUploadUrl) {
      const route = typeof answer.uploadRoute === "string" &&
        (answer.uploadRoute === BETTER_UPLOAD_ROUTE || answer.uploadRoute === BETTER_UPLOAD_ATTACHMENTS_ROUTE)
        ? answer.uploadRoute
        : BETTER_UPLOAD_ROUTE;
      try {
        await executeBetterUploadTransfer({
          endpointUrl: betterUploadUrl,
          route,
          authHeader: `Bosun-Ticket ${ticket}`,
          items: [{ blob, ciphertext }],
          request: this.request,
          signal: this.transferSignal(signal),
          onProgress,
          allowInsecureLoopback: this.allowInsecureLoopback,
        });
      } catch (error) {
        if (signal.aborted) throw new BlobNetworkError();
        if (error instanceof BetterUploadHttpError) {
          if (error.code === "quota") throw new BlobQuotaError();
          if (error.code === "storage_unavailable" || error.code === "disabled" || error.code === "unsupported") {
            this.storageState = "unavailable";
            throw new BlobStorageUnavailableError();
          }
          throw unavailable();
        }
        throw new BlobNetworkError();
      }
      if (signal.aborted) throw new BlobNetworkError();
    } else {
      const url = this.url(answer);
      if (!this.matchesAccountOrigin(url) || url.pathname !== `/v0/blobs/${blob}` || url.search) throw unavailable();
      onProgress?.(0.35);
      let response: Response;
      try {
        response = await this.request(url, {
          method: "PUT", headers: { Authorization: `Bosun-Ticket ${ticket}` }, body: ciphertext as Uint8Array<ArrayBuffer>,
          redirect: "error", credentials: "omit", signal: this.transferSignal(signal),
        });
      } catch {
        throw new BlobNetworkError();
      }
      if (signal.aborted) throw new BlobNetworkError();
      if (response.status !== 201) throw unavailable();
      onProgress?.(0.85);
    }
    const commit = await this.rpc("blob_commit", { blob }, ["blob_committed"], TRANSFER_MS, signal);
    if (commit.blob !== blob) throw unavailable();
    onProgress?.(1);
  }

  async download(reference: BlobReference, opts?: AbortSignal | BlobReadOptions): Promise<Uint8Array> {
    const { onStage } = normalizeTransferOptions(opts);
    const ciphertext = await this.downloadCiphertext(reference.blob, blobCiphertextBytes(reference.size), opts);
    onStage?.("verify");
    try {
      return openBlob(reference, ciphertext);
    } catch (error) {
      throw new BlobIntegrityError(error instanceof Error ? error.message : undefined);
    }
  }

  /** Read an exact-size immutable object whose caller authenticates its ciphertext. */
  async downloadCiphertext(blob: string, max: number, opts?: AbortSignal | BlobReadOptions): Promise<Uint8Array> {
    if (!isBlobId(blob) || !Number.isSafeInteger(max) || max < 1) throw unavailable();
    const { signal: deadline, onProgress, onStage } = normalizeTransferOptions(opts);
    const signal = this.transferSignal(deadline ? AbortSignal.any([this.session.signal, deadline]) : this.session.signal);
    onStage?.("blob_get");
    const answer = await this.rpc("blob_get", { blob }, ["blob_get_url"], RPC_MS, signal);
    if (signal.aborted) throw new BlobNetworkError();
    if (answer.blob !== blob) throw unavailable();
    let response: Response;
    try {
      const url = this.url(answer);
      onStage?.("https_download");
      response = await this.request(url, {
        redirect: "error", credentials: "omit", signal, cache: "no-store",
      });
    } catch {
      throw new BlobNetworkError();
    }
    if (response.status === 404 || response.status === 410) {
      void response.body?.cancel().catch(() => {});
      throw new BlobNotFoundError();
    }
    const declared = response.headers.get("content-length");
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw new BlobNetworkError();
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw unavailable();
    }
    if (declared !== null && declared !== String(max)) {
      void response.body?.cancel().catch(() => {});
      throw new BlobIntegrityError();
    }
    const ciphertext = new Uint8Array(max);
    const reader = response.body.getReader();
    let offset = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength > max - offset) throw new BlobIntegrityError();
        ciphertext.set(value, offset);
        offset += value.byteLength;
        onProgress?.(Math.min(0.99, offset / max));
      }
      if (signal.aborted) throw new BlobNetworkError();
      if (offset !== max) throw new BlobIntegrityError();
      onProgress?.(1);
      return ciphertext;
    } catch (error) {
      if (error instanceof BlobIntegrityError || error instanceof BlobNetworkError) throw error;
      throw signal.aborted ? new BlobNetworkError() : unavailable();
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  async touch(blobs: readonly string[]): Promise<void> {
    const ids = [...new Set(blobs)];
    for (let offset = 0; offset < ids.length; offset += 256) {
      await this.rpc("blob_touch", { blobs: ids.slice(offset, offset + 256) }, ["blob_touched"]);
      this.storageState = "available";
    }
  }

  /** Call from the socket's message handler before routing unrelated replies. */
  receive(msg: Record<string, unknown>): boolean {
    if (msg.v !== 0 || typeof msg.t !== "string") return false;
    // An account server before 0.1.8 without S3_BUCKET replies `{ v: 0, t: "error", code: "unknown_type" }` without `id`.
    // Only consume untagged `unknown_type` for explicit `probeStorageAvailable()` calls so unrelated
    // protocol errors (e.g. push registration) during normal transfers are never swallowed or misattributed.
    if (msg.t === "error" && msg.code === "unknown_type" && msg.id === undefined) {
      if (this.storageState === "available") return false;
      const probes: [string, Exchange][] = [];
      for (const entry of this.pending) {
        if (entry[1].probing) probes.push(entry);
      }
      if (probes.length === 0) {
        // It may be the answer to a transfer. Asking tells, and the transfer goes on until then.
        if (this.pending.size > 0) void this.endWithoutStorage();
        return false;
      }
      this.storageState = "unavailable";
      const err = new BlobStorageUnavailableError();
      for (const [id, exchange] of probes) {
        this.pending.delete(id);
        exchange.reject(err);
      }
      return true;
    }
    const exchange = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
    if (!exchange) return false;
    if (msg.t === "rejected") {
      if (exchange.operation === "blob_put" && msg.code === "quota") exchange.reject(new BlobQuotaError());
      else if (exchange.operation === "blob_get" && msg.code === "not_found") exchange.reject(new BlobNotFoundError());
      else if (msg.code === "storage_unavailable" || msg.code === "unsupported" || msg.code === "disabled") {
        this.storageState = "unavailable";
        exchange.reject(new BlobStorageUnavailableError());
      } else if (msg.code === "unavailable") {
        // Transient storage unavailability must not permanently poison storageState.
        exchange.reject(unavailable());
      } else exchange.reject(unavailable());
    }
    else if (exchange.expected.includes(msg.t)) exchange.resolve(msg);
    else return false;
    return true;
  }

  /** Ends what waits for an answer, once the server says that it has no storage. */
  private async endWithoutStorage(): Promise<void> {
    if (await this.probeStorageAvailable() !== "unavailable") return;
    for (const exchange of this.pending.values()) exchange.reject(new BlobStorageUnavailableError());
  }

  disconnect(): void {
    this.session.abort();
    this.session = new AbortController();
    this.resetStorageAvailability();
    for (const exchange of this.pending.values()) exchange.reject(new BlobNetworkError());
    this.pending.clear();
  }

  private transferSignal(session: AbortSignal): AbortSignal {
    return AbortSignal.any([session, AbortSignal.timeout(TRANSFER_MS)]);
  }

  private matchesAccountOrigin(url: URL): boolean {
    if (url.origin === this.origin) return true;
    return this.allowInsecureLoopback && url.protocol === "http:" && url.host === this.host && isLoopbackHost(url.hostname);
  }

  private betterUploadEndpoint(answer: Record<string, unknown>): URL | null {
    if (typeof answer.uploadUrl !== "string") return null;
    if (typeof answer.expiresAt !== "number" || !Number.isSafeInteger(answer.expiresAt) || answer.expiresAt <= Date.now()) {
      throw unavailable();
    }
    const url = validateBetterUploadTargetUrl(answer.uploadUrl, { allowInsecureLoopback: this.allowInsecureLoopback });
    if (!this.matchesAccountOrigin(url) || url.pathname !== BETTER_UPLOAD_PATH || url.search) {
      throw unavailable();
    }
    return url;
  }

  private url(answer: Record<string, unknown>): URL {
    if (typeof answer.url !== "string" || typeof answer.expiresAt !== "number" ||
        !Number.isSafeInteger(answer.expiresAt) || answer.expiresAt <= Date.now()) throw unavailable();
    return validateBetterUploadTargetUrl(answer.url, { allowInsecureLoopback: this.allowInsecureLoopback });
  }

  private async rpc(t: string, body: Record<string, unknown>, expected: readonly string[],
    timeoutMs = RPC_MS, signal?: AbortSignal, probing = false,
  ): Promise<Record<string, unknown>> {
    if (this.pending.size >= 32 || signal?.aborted) throw new BlobNetworkError();
    const id = `blob:${crypto.randomUUID()}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise((resolve, reject) => {
        const failNetwork = abort = () => reject(new BlobNetworkError());
        const failTimeout = () => reject(unavailable());
        this.pending.set(id, { operation: t, expected, ...(probing && { probing: true }), resolve, reject });
        signal?.addEventListener("abort", failNetwork, { once: true });
        timer = setTimeout(failTimeout, timeoutMs);
        if (!this.send({ v: 0, t, id, ...body })) failNetwork();
      });
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
      this.pending.delete(id);
    }
  }
}

/** Keep the same encrypted references while binding managed exchanges to their thread. */
export class ThreadBlobTransfers {
  readonly legacy: BlobTransfer;
  private readonly active = new Map<BlobTransfer, string>();
  private generation = 0;

  constructor(private readonly url: string, private readonly send: (message: Wire) => boolean,
    private readonly enabled: () => boolean, private readonly request?: typeof fetch,
    private readonly options?: BlobTransferOptions) {
    this.legacy = new BlobTransfer(url, send, request, options);
  }

  storageAvailability(): ServerBlobStorageState {
    if (this.legacy.storageAvailability() === "unavailable") return "unavailable";
    for (const transfer of this.active.keys()) {
      if (transfer.storageAvailability() === "unavailable") return "unavailable";
    }
    return this.legacy.storageAvailability();
  }

  probeStorageAvailable(deadline?: AbortSignal): Promise<ServerBlobStorageState> {
    return this.legacy.probeStorageAvailable(deadline);
  }

  /** What the relay said about its storage when it welcomed this device. Earlier versions say nothing about having none. */
  noteStorage(available: boolean): void {
    if (available) this.legacy.markStorageAvailable();
    else this.legacy.markStorageUnavailable();
  }

  resetStorageAvailability(): void {
    this.legacy.resetStorageAvailability();
    for (const transfer of this.active.keys()) transfer.resetStorageAvailability();
  }

  receive(msg: Record<string, unknown>): boolean {
    if (this.legacy.receive(msg)) return true;
    for (const transfer of this.active.keys()) {
      if (transfer.receive(msg)) {
        if (transfer.storageAvailability() === "unavailable") this.legacy.markStorageUnavailable();
        return true;
      }
    }
    return false;
  }

  disconnect(): void {
    this.generation++;
    this.legacy.disconnect();
    for (const transfer of this.active.keys()) transfer.disconnect();
    this.active.clear();
  }

  retire(thread: string): void {
    for (const [transfer, scope] of this.active) {
      if (scope !== thread) continue;
      this.active.delete(transfer);
      transfer.disconnect();
    }
  }

  snapshot(thread: string) {
    return {
      upload: (bytes: Uint8Array) => this.upload(this.enabled() ? thread : null, bytes),
      download: (reference: BlobReference, deadline?: AbortSignal) => this.download(thread, reference, deadline),
    };
  }

  upload(thread: string | null, plaintext: Uint8Array, opts?: AbortSignal | BlobTransferProgressOptions): Promise<BlobReference> {
    if (this.storageAvailability() === "unavailable") {
      return Promise.reject(new BlobStorageUnavailableError());
    }
    const run = thread
      ? this.scoped(thread, transfer => transfer.upload(plaintext, opts))
      : this.legacy.upload(plaintext, opts);
    return run.catch(error => {
      if (error instanceof BlobStorageUnavailableError) this.legacy.markStorageUnavailable();
      throw error;
    });
  }

  uploadSealed(reference: BlobReference, ciphertext: Uint8Array, thread: string | null): Promise<BlobReference> {
    return thread
      ? this.scoped(thread, transfer => transfer.uploadSealed(reference, ciphertext))
      : this.legacy.uploadSealed(reference, ciphertext);
  }

  download(thread: string, reference: BlobReference, opts?: AbortSignal | BlobReadOptions): Promise<Uint8Array> {
    return this.read(thread, transfer => transfer.download(reference, opts));
  }

  downloadCiphertext(thread: string, blob: string, bytes: number, opts?: AbortSignal | BlobReadOptions): Promise<Uint8Array> {
    return this.read(thread, transfer => transfer.downloadCiphertext(blob, bytes, opts));
  }

  private async read(thread: string, run: (transfer: BlobTransfer) => Promise<Uint8Array>): Promise<Uint8Array> {
    if (this.storageAvailability() === "unavailable") throw new BlobStorageUnavailableError();
    if (this.enabled()) {
      const generation = this.generation;
      try {
        return await this.scoped(thread, run);
      } catch (error) {
        // A scoped miss can mean a legacy object. The server rejects managed
        // digests on the unscoped path, and other failures must stop here.
        if (!(error instanceof BlobNotFoundError)) throw error;
      }
      if (generation !== this.generation || !this.enabled()) throw unavailable();
    }
    return run(this.legacy);
  }

  async touch(thread: string, blobs: readonly string[]): Promise<void> {
    if (this.enabled()) {
      const generation = this.generation;
      await this.scoped(thread, transfer => transfer.touch(blobs));
      if (generation !== this.generation || !this.enabled()) throw unavailable();
    }
    await this.legacy.touch(blobs);
  }

  private async scoped<T>(thread: string, run: (transfer: BlobTransfer) => Promise<T>): Promise<T> {
    if (!this.enabled() || this.active.size >= 32) throw unavailable();
    const transfer: BlobTransfer = new BlobTransfer(this.url, message =>
      this.active.has(transfer) && this.enabled() && this.send({ ...message, thread }), this.request, this.options);
    if (this.legacy.storageAvailability() === "available") transfer.markStorageAvailable();
    this.active.set(transfer, thread);
    try {
      const result = await run(transfer);
      if (!this.active.has(transfer) || !this.enabled()) throw unavailable();
      return result;
    } catch (error) {
      if (!this.active.has(transfer) || !this.enabled()) throw unavailable();
      throw error;
    } finally {
      this.active.delete(transfer);
      transfer.disconnect();
    }
  }
}

function unavailable(): Error {
  return new Error("Blob transfer unavailable");
}
