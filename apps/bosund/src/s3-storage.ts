// Bun has no atomic private-mode (0600) write helper.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, parseUserS3StorageConfig, type UserS3StorageConfig } from "@bosun/crypto";
import { UserS3Client } from "@bosun/crypto/s3-client";
import { readUserS3StorageSetting, type AccountSettingsProjection } from "@bosun/identity/account-settings";

interface StoredS3File {
  account: string;
  config: UserS3StorageConfig;
}

const FILENAME = "s3-storage.json";

/**
 * Manages the daemon's locally cached (0600) user S3 configuration synchronized from
 * encrypted account settings (`settings.storage.s3`). Never logs credentials or exports env vars.
 */
export class DaemonUserS3Storage {
  private current: UserS3StorageConfig | null = null;
  private currentCanonical: string | null = null;
  private client: UserS3Client | null = null;
  private readonly knownPrefixes = new Map<string, string>();
  private readonly filePath: string;

  constructor(
    private readonly home: string,
    private readonly account: string,
    private readonly blobFetch?: typeof fetch,
  ) {
    this.filePath = join(home, FILENAME);
  }

  loadCached(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<StoredS3File>;
      if (raw?.account !== this.account) return;
      const config = parseUserS3StorageConfig(raw.config, { strict: false });
      this.install(config);
    } catch {
      // Ignore corrupt or incompatible cache until encrypted account settings sync.
    }
  }

  /** Applies a verified AccountSettingsProjection snapshot. Returns true when the S3 config changed. */
  applyAccountSettings(snapshot: ReturnType<AccountSettingsProjection["snapshot"]>): boolean {
    const state = readUserS3StorageSetting(snapshot);
    if (state.status === "none") {
      const changed = this.current !== null;
      this.clear();
      return changed;
    }
    if (state.status === "unsupported") {
      // Newer config version: stop uploading via stale cached config and wipe plaintext cache.
      const changed = this.current !== null;
      this.clear();
      return changed;
    }
    const nextCanonical = canonicalize(state.config);
    if (nextCanonical === this.currentCanonical) return false;
    this.install(state.config);
    this.persist(state.config);
    return true;
  }

  /** Directly installs a verified config (used in tests or explicit updates). */
  setConfig(config: UserS3StorageConfig | null): void {
    if (!config) {
      this.clear();
      return;
    }
    const parsed = parseUserS3StorageConfig(config, { strict: false });
    this.install(parsed);
    this.persist(parsed);
  }

  /** Returns the active S3 client for new uploads (only when `enabled === true`). */
  activeUploadClient(): UserS3Client | undefined {
    return this.current?.enabled ? (this.client ?? undefined) : undefined;
  }

  /** Returns the S3 client for reading/deleting objects matching `storageId` (even while paused). */
  clientForStorageId(storageId: string): UserS3Client | undefined {
    return this.current?.storageId === storageId ? (this.client ?? undefined) : undefined;
  }

  /** Returns the normalized prefix for `storageId` when known (for transactional delete outbox). */
  prefixForStorageId(storageId: string): string | undefined {
    if (this.current?.storageId === storageId) return this.current.prefix;
    return this.knownPrefixes.get(storageId);
  }

  config(): Readonly<UserS3StorageConfig> | null {
    return this.current;
  }

  private install(config: UserS3StorageConfig): void {
    this.current = config;
    this.currentCanonical = canonicalize(config);
    this.knownPrefixes.set(config.storageId, config.prefix);
    this.client = new UserS3Client(config, {
      ...(this.blobFetch && { fetch: this.blobFetch }),
    });
  }

  private persist(config: UserS3StorageConfig): void {
    const tmp = `${this.filePath}.tmp-${crypto.randomUUID()}`;
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const body = JSON.stringify({ account: this.account, config } satisfies StoredS3File);
      writeFileSync(tmp, body, { mode: 0o600, flag: "wx", flush: true });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.filePath);
    } catch {
      // Best-effort local cache; in-memory synced settings remain authoritative.
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private clear(): void {
    this.current = null;
    this.currentCanonical = null;
    this.client = null;
    try {
      if (existsSync(this.filePath)) unlinkSync(this.filePath);
    } catch {
      // Ignore cleanup error.
    }
  }
}
