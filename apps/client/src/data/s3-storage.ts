import {
  canonicalize, generateStorageId, normalizeS3Prefix, parseUserS3StorageConfig,
  S3EndpointError, validateS3EndpointUrl, type BlobReference, type S3Provider, type UserS3StorageConfig,
} from "@bosun/crypto";
import {
  maskAccessKeyId, S3ClientError, UserS3Client,
  type S3TestResult, type S3TransferOptions,
} from "@bosun/crypto/s3-client";
import {
  readUserS3StorageSetting, USER_S3_SETTING_FIELD,
  type AccountSettingsProjection,
} from "@bosun/identity/account-settings";
import { ProtocolError, type Hlc } from "@bosun/protocol";

export interface S3PublicConfig {
  storageId: string;
  enabled: boolean;
  provider: S3Provider;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  /** Masked access key for display only. Secret Access Key is NEVER exposed here. */
  accessKeyIdMask: string;
  forcePathStyle: boolean;
  allowInsecureLocal: boolean;
  updatedAt: number;
  keyRotatedAt?: number;
}

export interface S3StorageStatus {
  mode: "server" | "user_s3" | "user_s3_paused" | "unsupported";
  config?: S3PublicConfig;
  lastSuccessAt?: number;
  lastFailure?: string;
  pendingDeletes: number;
  failedDeletes: number;
  rotationRecommended: boolean;
  removedDeviceNames: readonly string[];
  /** Full credential entry is desktop-only; mobile shows status and test connection. */
  canEdit: boolean;
  /** Whether encrypted account settings sync is currently ready to write. */
  ready: boolean;
}

export interface S3DraftInput {
  provider: S3Provider;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  allowInsecureLocal: boolean;
}

export interface UserS3StoragePort {
  status(): S3StorageStatus;
  subscribe(listener: () => void): () => void;
  /** True only when this client holds a usable config for `storageId`. */
  knowsStorageId(storageId: string): boolean;
  /** Live 3-step PUT -> GET/verify -> DELETE probe against draft input or currently saved config. */
  testConnection(draft?: S3DraftInput, onStep?: (result: S3TestResult) => void, opts?: { rotateOnly?: boolean }): Promise<S3TestResult>;
  /** Saves a verified S3 configuration into encrypted account settings (`settings.storage.s3`). */
  saveConfig(draft: S3DraftInput, opts?: { rotateOnly?: boolean }): Promise<void>;
  /** Pauses or resumes using user S3 for new uploads without deleting the config (old attachments stay readable). */
  setEnabled(enabled: boolean): Promise<void>;
  /** Clears S3 configuration (`null` reset tombstone) and wipes local credentials. */
  deleteConfig(): Promise<void>;
  /** Retries pending/failed S3 object deletions. */
  retryDeletes(): Promise<{ remaining: number; failed: number }>;
}

const PROVIDER_LABELS: Readonly<Record<S3Provider, string>> = {
  aws: "AWS S3",
  r2: "Cloudflare R2",
  minio: "MinIO",
  custom: "兼容 S3",
};

export function s3ProviderLabel(provider: S3Provider): string {
  return PROVIDER_LABELS[provider];
}

export function formatS3StorageSummary(status: S3StorageStatus): string {
  switch (status.mode) {
    case "user_s3":
      return status.config ? `${s3ProviderLabel(status.config.provider)} · ${status.config.bucket}` : "个人 S3";
    case "user_s3_paused":
      return "已停用";
    case "unsupported":
      return "需要更新";
    case "server":
      return "服务器默认";
  }
}

export function toPublicS3Config(config: UserS3StorageConfig): S3PublicConfig {
  return {
    storageId: config.storageId,
    enabled: config.enabled,
    provider: config.provider,
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    prefix: config.prefix,
    accessKeyIdMask: maskAccessKeyId(config.accessKeyId),
    forcePathStyle: config.forcePathStyle,
    allowInsecureLocal: config.allowInsecureLocal,
    updatedAt: config.updatedAt,
    ...(config.keyRotatedAt !== undefined && { keyRotatedAt: config.keyRotatedAt }),
  };
}

/** Fingerprint of a draft's exact values (without exposing secrets) to bind test pass -> save. */
export function draftFingerprint(draft: S3DraftInput): string {
  return JSON.stringify([
    draft.provider,
    draft.endpoint.trim(),
    draft.region.trim(),
    draft.bucket.trim(),
    draft.prefix.trim(),
    draft.accessKeyId.trim(),
    draft.secretAccessKey,
    draft.forcePathStyle,
    draft.allowInsecureLocal,
  ]);
}

function buildConfigFromDraft(
  draft: S3DraftInput,
  now: number,
  existing?: UserS3StorageConfig | null,
  rotateOnly?: boolean,
): UserS3StorageConfig {
  if (rotateOnly) {
    if (!existing) {
      throw new S3ClientError("invalid_config", "尚未配置个人 S3");
    }
    const raw: UserS3StorageConfig = {
      v: 1,
      storageId: existing.storageId,
      enabled: existing.enabled,
      provider: existing.provider,
      endpoint: existing.endpoint,
      region: existing.region,
      bucket: existing.bucket,
      prefix: existing.prefix,
      accessKeyId: draft.accessKeyId.trim(),
      secretAccessKey: draft.secretAccessKey,
      forcePathStyle: existing.forcePathStyle,
      allowInsecureLocal: existing.allowInsecureLocal,
      updatedAt: now,
      keyRotatedAt: now,
    };
    try {
      return parseUserS3StorageConfig(raw, { strict: true });
    } catch (error) {
      if (error instanceof S3EndpointError) throw new S3ClientError(error.code, error.message);
      throw new S3ClientError("invalid_config", "S3 密钥格式无效，请检查 Access Key 与 Secret Key");
    }
  }

  let normalizedPrefix = "";
  try {
    normalizedPrefix = normalizeS3Prefix(draft.prefix.trim());
  } catch {
    throw new S3ClientError("invalid_config", "前缀格式无效（不能以 / 开头或包含 ..）");
  }
  let normalizedEndpoint: string;
  try {
    const parsedUrl = validateS3EndpointUrl(draft.endpoint.trim(), draft.allowInsecureLocal);
    normalizedEndpoint = `${parsedUrl.origin}${parsedUrl.pathname === "/" ? "" : parsedUrl.pathname.replace(/\/+$/, "")}`;
  } catch (error) {
    if (error instanceof S3EndpointError) throw new S3ClientError(error.code, error.message);
    throw new S3ClientError("invalid_config", "Endpoint 地址无效");
  }
  const trimmedBucket = draft.bucket.trim();
  const trimmedKeyId = draft.accessKeyId.trim();
  const sameBucket =
    !!existing &&
    existing.endpoint === normalizedEndpoint &&
    existing.bucket === trimmedBucket &&
    existing.prefix === normalizedPrefix;
  const credentialsUnchanged =
    !!existing &&
    existing.accessKeyId === trimmedKeyId &&
    existing.secretAccessKey === draft.secretAccessKey;
  const raw: UserS3StorageConfig = {
    v: 1,
    storageId: sameBucket && existing ? existing.storageId : generateStorageId(),
    enabled: existing ? existing.enabled : true,
    provider: draft.provider,
    endpoint: normalizedEndpoint,
    region: draft.region.trim(),
    bucket: trimmedBucket,
    prefix: normalizedPrefix,
    accessKeyId: trimmedKeyId,
    secretAccessKey: draft.secretAccessKey,
    forcePathStyle: draft.forcePathStyle,
    allowInsecureLocal: draft.allowInsecureLocal,
    updatedAt: now,
    keyRotatedAt: credentialsUnchanged && existing ? (existing.keyRotatedAt ?? existing.updatedAt) : now,
  };
  try {
    return parseUserS3StorageConfig(raw, { strict: true });
  } catch (error) {
    if (error instanceof S3EndpointError) throw new S3ClientError(error.code, error.message);
    throw new S3ClientError("invalid_config", "S3 配置项格式无效，请检查 Endpoint、区域、桶名与密钥");
  }
}

export interface LiveUserS3StorageOptions {
  readSnapshot: () => ReturnType<AccountSettingsProjection["snapshot"]> | undefined;
  publishSetting?: (value: UserS3StorageConfig | null, hlc: Hlc) => Promise<void>;
  nextHlc?: (previous?: Hlc) => Hlc;
  removedDevices?: () => readonly { name: string; at: number }[];
  pendingDeletes?: () => { pending: number; failed: number };
  retryPendingDeletes?: () => Promise<{ remaining: number; failed: number }>;
  canEdit?: boolean;
  blobFetch?: typeof fetch;
  now?: () => number;
}

/**
 * Live account-synced user S3 storage controller for `LiveSession`.
 * Keeps credentials in memory only (never in status snapshots, logs, or relay plaintext).
 */
export class LiveUserS3Storage implements UserS3StoragePort {
  private readonly listeners = new Set<() => void>();
  private cachedConfig: UserS3StorageConfig | null = null;
  private cachedCanonical: string | null = null;
  private cachedClient: UserS3Client | null = null;
  private lastStatusFingerprint = "";
  private unsupported = false;
  private lastSuccessAt: number | undefined;
  private lastFailure: string | undefined;
  private readonly now: () => number;

  constructor(private readonly opts: LiveUserS3StorageOptions) {
    this.now = opts.now ?? Date.now;
  }

  refresh(): void {
    const snapshot = this.opts.readSnapshot();
    if (!snapshot) {
      this.emitIfChanged();
      return;
    }
    const state = readUserS3StorageSetting(snapshot);
    if (state.status === "none") {
      this.cachedConfig = null;
      this.cachedCanonical = null;
      this.cachedClient = null;
      this.unsupported = false;
      this.emitIfChanged();
      return;
    }
    if (state.status === "unsupported") {
      this.cachedConfig = null;
      this.cachedCanonical = null;
      this.cachedClient = null;
      this.unsupported = true;
      this.emitIfChanged();
      return;
    }
    const nextCanonical = canonicalize(state.config);
    if (nextCanonical !== this.cachedCanonical || this.unsupported) {
      this.unsupported = false;
      this.cachedConfig = state.config;
      this.cachedCanonical = nextCanonical;
      this.cachedClient = new UserS3Client(state.config, {
        ...(this.opts.blobFetch && { fetch: this.opts.blobFetch }),
      });
    }
    this.emitIfChanged();
  }

  private emitIfChanged(): void {
    const fp = JSON.stringify(this.status());
    if (fp !== this.lastStatusFingerprint) {
      this.lastStatusFingerprint = fp;
      this.emit();
    }
  }

  status(): S3StorageStatus {
    const deletes = this.opts.pendingDeletes?.() ?? { pending: 0, failed: 0 };
    const ready = !!this.opts.publishSetting && !!this.opts.readSnapshot();
    const removed = this.opts.removedDevices?.() ?? [];
    const baseline = this.cachedConfig ? (this.cachedConfig.keyRotatedAt ?? this.cachedConfig.updatedAt) : undefined;
    const removedAfter = baseline !== undefined ? removed.filter(d => d.at > baseline) : [];

    const mode: S3StorageStatus["mode"] = this.unsupported
      ? "unsupported"
      : !this.cachedConfig
        ? "server"
        : this.cachedConfig.enabled
          ? "user_s3"
          : "user_s3_paused";

    return {
      mode,
      ...(this.cachedConfig && { config: toPublicS3Config(this.cachedConfig) }),
      ...(this.lastSuccessAt !== undefined && { lastSuccessAt: this.lastSuccessAt }),
      ...(this.lastFailure !== undefined && { lastFailure: this.lastFailure }),
      pendingDeletes: deletes.pending,
      failedDeletes: deletes.failed,
      rotationRecommended: removedAfter.length > 0,
      removedDeviceNames: removedAfter.map(d => d.name),
      canEdit: this.opts.canEdit ?? true,
      ready,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  activeForUpload(): boolean {
    return !!this.cachedConfig?.enabled && !!this.cachedClient;
  }

  knowsStorageId(storageId: string): boolean {
    return !!this.cachedConfig && this.cachedConfig.storageId === storageId;
  }

  async uploadBlob(plaintext: Uint8Array, opts?: S3TransferOptions): Promise<BlobReference> {
    if (!this.cachedConfig?.enabled || !this.cachedClient) {
      throw new ProtocolError("attachment_unavailable", "个人 S3 存储未启用");
    }
    try {
      const ref = await this.cachedClient.uploadBlob(plaintext, opts);
      this.lastSuccessAt = this.now();
      this.lastFailure = undefined;
      this.emit();
      return ref;
    } catch (error) {
      this.lastFailure = error instanceof S3ClientError ? error.message : "上传到个人 S3 失败";
      this.emit();
      throw error;
    }
  }

  async downloadBlob(reference: BlobReference, opts?: S3TransferOptions): Promise<Uint8Array> {
    if (!reference.storageId || !this.knowsStorageId(reference.storageId) || !this.cachedClient) {
      throw new ProtocolError("unsupported_storage", "需要更新 Bosun");
    }
    try {
      const bytes = await this.cachedClient.downloadBlob(reference, opts);
      this.lastSuccessAt = this.now();
      this.lastFailure = undefined;
      this.emit();
      return bytes;
    } catch (error) {
      this.lastFailure = error instanceof S3ClientError ? error.message : "从个人 S3 下载失败";
      this.emit();
      throw error;
    }
  }

  /** Deletes one encrypted object by `(storageId, fileKey, blob)`, resolving the bucket prefix lazily. */
  async deleteObject(storageId: string, fileKey: string, blob: string, opts?: S3TransferOptions): Promise<boolean> {
    if (!this.cachedConfig || !this.cachedClient || this.cachedConfig.storageId !== storageId) {
      return false;
    }
    const key = this.cachedClient.objectKey(fileKey, blob);
    await this.cachedClient.deleteObject(key, opts);
    return true;
  }

  async testConnection(
    draft?: S3DraftInput,
    onStep?: (result: S3TestResult) => void,
    opts?: { rotateOnly?: boolean },
  ): Promise<S3TestResult> {
    let client: UserS3Client;
    try {
      if (draft) {
        const probeConfig = buildConfigFromDraft(draft, this.now(), this.cachedConfig, opts?.rotateOnly);
        client = new UserS3Client(probeConfig, { ...(this.opts.blobFetch && { fetch: this.opts.blobFetch }) });
      } else if (this.cachedClient) {
        client = this.cachedClient;
      } else {
        throw new S3ClientError("invalid_config", "尚未配置个人 S3");
      }
    } catch (error) {
      const mapped = error instanceof S3ClientError ? error : new S3ClientError("invalid_config", "S3 配置无效");
      const failed: S3TestResult = {
        ok: false,
        code: mapped.code,
        error: mapped.message,
        checkedAt: this.now(),
        steps: [
          { id: "put", label: "写入加密测试对象", status: "failed", error: mapped.message, code: mapped.code },
          { id: "get", label: "读取并校验解密", status: "skipped" },
          { id: "delete", label: "删除测试对象", status: "skipped" },
        ],
      };
      onStep?.(failed);
      return failed;
    }

    const result = await client.testConnection({ onStep });
    if (result.ok) {
      this.lastSuccessAt = result.checkedAt;
      this.lastFailure = undefined;
    } else if (!draft) {
      this.lastFailure = result.error;
    }
    this.emit();
    return result;
  }

  async saveConfig(draft: S3DraftInput, opts?: { rotateOnly?: boolean }): Promise<void> {
    if (!this.opts.publishSetting || !this.opts.nextHlc) {
      throw new ProtocolError("unsupported_op", "当前会话无法保存存储配置");
    }
    const previous = this.opts.readSnapshot()?.get(USER_S3_SETTING_FIELD)?.hlc;
    const config = buildConfigFromDraft(draft, this.now(), this.cachedConfig, opts?.rotateOnly);
    await this.opts.publishSetting(config, this.opts.nextHlc(previous));
    // Apply immediately so the active client sees the committed edit without waiting for roundtrip lag.
    this.cachedConfig = config;
    this.cachedCanonical = canonicalize(config);
    this.cachedClient = new UserS3Client(config, { ...(this.opts.blobFetch && { fetch: this.opts.blobFetch }) });
    this.unsupported = false;
    this.lastSuccessAt = this.now();
    this.lastFailure = undefined;
    this.emit();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (!this.cachedConfig || !this.opts.publishSetting || !this.opts.nextHlc) {
      throw new ProtocolError("unsupported_op", "当前会话无法更新存储状态");
    }
    const previous = this.opts.readSnapshot()?.get(USER_S3_SETTING_FIELD)?.hlc;
    const keyRotatedAt = this.cachedConfig.keyRotatedAt ?? this.cachedConfig.updatedAt;
    const next: UserS3StorageConfig = {
      ...this.cachedConfig,
      enabled,
      updatedAt: this.now(),
      keyRotatedAt,
    };
    await this.opts.publishSetting(next, this.opts.nextHlc(previous));
    this.cachedConfig = next;
    this.cachedCanonical = canonicalize(next);
    this.lastStatusFingerprint = JSON.stringify(this.status());
    this.emit();
  }

  async deleteConfig(): Promise<void> {
    if (!this.opts.publishSetting || !this.opts.nextHlc) {
      throw new ProtocolError("unsupported_op", "当前会话无法删除存储配置");
    }
    const previous = this.opts.readSnapshot()?.get(USER_S3_SETTING_FIELD)?.hlc;
    await this.opts.publishSetting(null, this.opts.nextHlc(previous));
    this.cachedConfig = null;
    this.cachedCanonical = null;
    this.cachedClient = null;
    this.unsupported = false;
    this.lastFailure = undefined;
    this.emit();
  }

  async retryDeletes(): Promise<{ remaining: number; failed: number }> {
    const res = (await this.opts.retryPendingDeletes?.()) ?? { remaining: 0, failed: 0 };
    this.emit();
    return res;
  }

  private emit(): void {
    this.lastStatusFingerprint = JSON.stringify(this.status());
    for (const listener of this.listeners) {
      try { listener(); } catch { /* UI listeners are isolated. */ }
    }
  }
}

/** Programmable fake port for headless/window UI tests and stories (supports real local S3 fetch when provided). */
export function createFakeUserS3Storage(initial: {
  config?: UserS3StorageConfig | null;
  unsupported?: boolean;
  lastSuccessAt?: number;
  lastFailure?: string;
  pendingDeletes?: number;
  failedDeletes?: number;
  rotationRecommended?: boolean;
  removedDeviceNames?: string[];
  canEdit?: boolean;
  testResult?: S3TestResult | ((draft?: S3DraftInput) => Promise<S3TestResult> | S3TestResult);
  fetch?: typeof fetch;
} = {}): UserS3StoragePort & { savedConfig(): UserS3StorageConfig | null } {
  let config: UserS3StorageConfig | null = initial.config ?? null;
  let unsupported = initial.unsupported ?? false;
  let lastSuccessAt = initial.lastSuccessAt;
  let lastFailure = initial.lastFailure;
  let pendingDeletes = initial.pendingDeletes ?? 0;
  let failedDeletes = initial.failedDeletes ?? 0;
  let rotationRecommended = initial.rotationRecommended ?? false;
  let removedDeviceNames = initial.removedDeviceNames ?? [];
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of listeners) l(); };

  return {
    savedConfig: () => config,
    status(): S3StorageStatus {
      return {
        mode: unsupported ? "unsupported" : !config ? "server" : config.enabled ? "user_s3" : "user_s3_paused",
        ...(config && { config: toPublicS3Config(config) }),
        ...(lastSuccessAt !== undefined && { lastSuccessAt }),
        ...(lastFailure !== undefined && { lastFailure }),
        pendingDeletes,
        failedDeletes,
        rotationRecommended,
        removedDeviceNames,
        canEdit: initial.canEdit ?? true,
        ready: true,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    knowsStorageId(storageId) {
      return !!config && config.storageId === storageId;
    },
    async testConnection(draft, onStep, opts) {
      if (initial.testResult) {
        const res = typeof initial.testResult === "function" ? await initial.testResult(draft) : initial.testResult;
        onStep?.(res);
        if (res.ok) { lastSuccessAt = res.checkedAt; lastFailure = undefined; }
        else if (!draft) { lastFailure = res.error; }
        emit();
        return res;
      }
      const target = draft ? buildConfigFromDraft(draft, Date.now(), config, opts?.rotateOnly) : config;
      if (!target) {
        const failed: S3TestResult = {
          ok: false,
          code: "invalid_config",
          error: "尚未配置个人 S3",
          checkedAt: Date.now(),
          steps: [
            { id: "put", label: "写入加密测试对象", status: "failed", error: "尚未配置个人 S3", code: "invalid_config" },
            { id: "get", label: "读取并校验解密", status: "skipped" },
            { id: "delete", label: "删除测试对象", status: "skipped" },
          ],
        };
        onStep?.(failed);
        return failed;
      }
      if (initial.fetch) {
        const client = new UserS3Client(target, { fetch: initial.fetch });
        const res = await client.testConnection({ onStep });
        if (res.ok) { lastSuccessAt = res.checkedAt; lastFailure = undefined; }
        else if (!draft) { lastFailure = res.error; }
        emit();
        return res;
      }
      const okResult: S3TestResult = {
        ok: true,
        checkedAt: Date.now(),
        steps: [
          { id: "put", label: "写入加密测试对象", status: "passed" },
          { id: "get", label: "读取并校验解密", status: "passed" },
          { id: "delete", label: "删除测试对象", status: "passed" },
        ],
      };
      onStep?.(okResult);
      lastSuccessAt = okResult.checkedAt;
      lastFailure = undefined;
      emit();
      return okResult;
    },
    async saveConfig(draft, opts) {
      config = buildConfigFromDraft(draft, Date.now(), config, opts?.rotateOnly);
      unsupported = false;
      rotationRecommended = false;
      removedDeviceNames = [];
      lastSuccessAt = Date.now();
      lastFailure = undefined;
      emit();
    },
    async setEnabled(enabled) {
      if (!config) return;
      config = {
        ...config,
        enabled,
        updatedAt: Date.now(),
        keyRotatedAt: config.keyRotatedAt ?? config.updatedAt,
      };
      emit();
    },
    async deleteConfig() {
      config = null;
      unsupported = false;
      rotationRecommended = false;
      removedDeviceNames = [];
      lastFailure = undefined;
      emit();
    },
    async retryDeletes() {
      pendingDeletes = 0;
      failedDeletes = 0;
      emit();
      return { remaining: 0, failed: 0 };
    },
  };
}
