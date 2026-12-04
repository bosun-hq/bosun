import {
  isBlobId, isStorageId, isUserS3StorageId, isValidS3Prefix, MAX_BLOB_PLAINTEXT_BYTES,
  normalizeS3Prefix, parseUserS3StorageConfig, S3_PROVIDERS, S3EndpointError, s3ObjectDir, s3ObjectKey,
  USER_S3_LIMITS, validateS3EndpointUrl,
  type BlobReference, type S3EndpointErrorCode, type S3Provider, type UserS3StorageConfig,
} from "@bosun/crypto";
import { ProtocolError } from "./errors.ts";

export const USER_S3_SETTING_FIELD = "settings.storage.s3" as const;

export {
  isStorageId, isUserS3StorageId, isValidS3Prefix, normalizeS3Prefix, S3_PROVIDERS, S3EndpointError,
  s3ObjectDir, s3ObjectKey, USER_S3_LIMITS, validateS3EndpointUrl,
  type S3EndpointErrorCode, type S3Provider, type UserS3StorageConfig,
};

export type BlobStorageResolution =
  | { kind: "relay" }
  | { kind: "user_s3"; storageId: string }
  | { kind: "unsupported"; storageId: string };

/**
 * Classifies an encrypted BlobReference's `storageId` without crashing on unknown or future identifiers (§3.6.1).
 * Legacy or older clients encountering an unknown `storageId` receive `{ kind: "unsupported" }` and show 「需要更新 Bosun」.
 */
export function classifyBlobStorage(
  storageId: string | undefined,
  knownStorageIds?: ReadonlySet<string>,
): BlobStorageResolution {
  if (storageId === undefined) return { kind: "relay" };
  if (isUserS3StorageId(storageId) && knownStorageIds?.has(storageId)) {
    return { kind: "user_s3", storageId };
  }
  return { kind: "unsupported", storageId };
}

/** Validates a §3.6 BlobReference (including optional `storageId`). */
export function parseBlobReference(raw: unknown, opts: { allowExtra?: boolean } = {}): BlobReference {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ProtocolError("invalid", "blob reference must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (!opts.allowExtra) {
    for (const key of Object.keys(obj)) {
      if (key !== "blob" && key !== "fileKey" && key !== "size" && key !== "storageId") {
        throw new ProtocolError("invalid", `unknown blob reference field ${key}`);
      }
    }
  }
  if (!isBlobId(obj.blob) || !isBlobId(obj.fileKey)) {
    throw new ProtocolError("invalid", "blob reference needs canonical blob and fileKey");
  }
  if (typeof obj.size !== "number" || !Number.isSafeInteger(obj.size) || obj.size < 0 || obj.size > MAX_BLOB_PLAINTEXT_BYTES) {
    throw new ProtocolError("invalid", "blob reference size is out of range");
  }
  if (obj.storageId !== undefined && !isStorageId(obj.storageId)) {
    throw new ProtocolError("invalid", "blob reference storageId is invalid");
  }
  return {
    blob: obj.blob,
    fileKey: obj.fileKey,
    size: obj.size,
    ...(obj.storageId !== undefined && { storageId: obj.storageId }),
  };
}

/** Protocol-level parser for §6.1 `settings.storage.s3` values (`ProtocolError` on failure). */
export function parseUserS3Config(raw: unknown, opts: { strict?: boolean } = {}): UserS3StorageConfig {
  try {
    return parseUserS3StorageConfig(raw, opts);
  } catch (error) {
    if (error instanceof S3EndpointError) throw new ProtocolError(error.code, error.message);
    throw new ProtocolError("invalid", error instanceof Error ? error.message : "invalid user S3 config");
  }
}
