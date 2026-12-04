import { describe, expect, test } from "bun:test";
import {
  classifyBlobStorage, parseBlobReference, parseMetaBody, parseUserS3Config,
  s3ObjectDir, s3ObjectKey, USER_S3_SETTING_FIELD, type UserS3StorageConfig,
} from "./index.ts";
import { SnapshotProjection } from "./snapshot.ts";

const VECTOR_FILE_KEY = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI";
const VECTOR_BLOB = "enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno";
const STORAGE_ID = "stg_aaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("protocol §3.6 storageId and §6.1 settings.storage.s3", () => {
  test("parseBlobReference supports omitted and present storageId", () => {
    const legacy = parseBlobReference({ blob: VECTOR_BLOB, fileKey: VECTOR_FILE_KEY, size: 128 });
    expect(legacy).toEqual({ blob: VECTOR_BLOB, fileKey: VECTOR_FILE_KEY, size: 128 });

    const withStorage = parseBlobReference({
      blob: VECTOR_BLOB, fileKey: VECTOR_FILE_KEY, size: 128, storageId: STORAGE_ID,
    });
    expect(withStorage.storageId).toBe(STORAGE_ID);

    const futureStorage = parseBlobReference({
      blob: VECTOR_BLOB, fileKey: VECTOR_FILE_KEY, size: 128, storageId: "v2_future_store",
    });
    expect(futureStorage.storageId).toBe("v2_future_store");

    expect(() => parseBlobReference({
      blob: VECTOR_BLOB, fileKey: VECTOR_FILE_KEY, size: 128, storageId: "bad/id",
    })).toThrow(expect.objectContaining({ code: "invalid" }));
  });

  test("classifyBlobStorage handles legacy relay, known user S3, and unknown/future storageId non-fatally", () => {
    const known = new Set([STORAGE_ID]);
    expect(classifyBlobStorage(undefined, known)).toEqual({ kind: "relay" });
    expect(classifyBlobStorage(STORAGE_ID, known)).toEqual({ kind: "user_s3", storageId: STORAGE_ID });
    expect(classifyBlobStorage("stg_bbbbbbbbbbbbbbbbbbbbbbbbbb", known)).toEqual({
      kind: "unsupported", storageId: "stg_bbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    expect(classifyBlobStorage("future_storage_v2", known)).toEqual({
      kind: "unsupported", storageId: "future_storage_v2",
    });
    expect(classifyBlobStorage(STORAGE_ID, undefined)).toEqual({
      kind: "unsupported", storageId: STORAGE_ID,
    });
  });

  test("draft metadata attachments accept optional storageId", () => {
    const parsed = parseMetaBody({
      field: "draft:dev_client",
      hlc: { wall: 1000, n: 0, dev: "dev_client" },
      value: {
        text: "hello",
        refs: [],
        attachments: [{
          id: "att_1", name: "photo.png", mime: "image/png", size: 42,
          blob: VECTOR_BLOB, fileKey: VECTOR_FILE_KEY, storageId: STORAGE_ID,
        }],
      },
    }, "dev_client");
    expect(parsed?.field).toBe("draft:dev_client");
    if (parsed && parsed.field.startsWith("draft:") && parsed.value && typeof parsed.value === "object" && "attachments" in parsed.value) {
      expect(parsed.value.attachments[0]?.storageId).toBe(STORAGE_ID);
    } else {
      throw new Error("expected draft update");
    }
  });

  test("parseUserS3Config wraps endpoint security errors as ProtocolError", () => {
    const cfg: UserS3StorageConfig = {
      v: 1,
      storageId: STORAGE_ID,
      enabled: true,
      provider: "minio",
      endpoint: "http://169.254.169.254",
      region: "us-east-1",
      bucket: "bosun-test",
      prefix: "",
      accessKeyId: "minio",
      secretAccessKey: "miniosecret",
      forcePathStyle: true,
      allowInsecureLocal: true,
      updatedAt: 1,
    };
    expect(() => parseUserS3Config(cfg)).toThrow(expect.objectContaining({ code: "metadata_blocked" }));
    expect(USER_S3_SETTING_FIELD).toBe("settings.storage.s3");
    expect(s3ObjectDir(VECTOR_FILE_KEY)).toBe("ngb54ym5pl7bwwyl");
    expect(s3ObjectKey("bosun/prod", VECTOR_FILE_KEY, VECTOR_BLOB)).toBe(
      "bosun/prod/ngb54ym5pl7bwwyl/enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno",
    );
    expect(SnapshotProjection).toBeDefined();
  });
});
