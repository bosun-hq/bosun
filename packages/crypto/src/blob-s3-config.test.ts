import { describe, expect, test } from "bun:test";
import {
  generateStorageId, isStorageId, isUserS3StorageId, normalizeS3Prefix, openBlob,
  parseUserS3StorageConfig, S3EndpointError, s3ObjectDir, s3ObjectKey, sealBlob,
  validateS3EndpointUrl, type UserS3StorageConfig,
} from "./index.ts";

const VECTOR_FILE_KEY = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"; // 0x42 * 32
const VECTOR_BLOB = "enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno"; // 0x7a * 32

function validConfig(overrides: Partial<UserS3StorageConfig> = {}): UserS3StorageConfig {
  return {
    v: 1,
    storageId: "stg_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    enabled: true,
    provider: "r2",
    endpoint: "https://example.r2.cloudflarestorage.com",
    region: "auto",
    bucket: "my-bosun-blobs",
    prefix: "bosun/",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    forcePathStyle: true,
    allowInsecureLocal: false,
    updatedAt: 1_760_000_000_000,
    keyRotatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

describe("§3.6.1 BlobReference storageId and deterministic S3 object keys", () => {
  test("deterministic object key test vectors match docs/protocol.md", () => {
    expect(s3ObjectDir(VECTOR_FILE_KEY)).toBe("ngb54ym5pl7bwwyl");
    expect(s3ObjectKey("", VECTOR_FILE_KEY, VECTOR_BLOB)).toBe(
      "ngb54ym5pl7bwwyl/enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno",
    );
    expect(s3ObjectKey("bosun/prod", VECTOR_FILE_KEY, VECTOR_BLOB)).toBe(
      "bosun/prod/ngb54ym5pl7bwwyl/enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno",
    );
    expect(s3ObjectKey("bosun/prod/", VECTOR_FILE_KEY, VECTOR_BLOB)).toBe(
      s3ObjectKey("bosun/prod", VECTOR_FILE_KEY, VECTOR_BLOB),
    );
  });

  test("storageId syntax and generation", () => {
    const generated = generateStorageId();
    expect(isUserS3StorageId(generated)).toBe(true);
    expect(isStorageId(generated)).toBe(true);
    expect(isStorageId("future_v2:bucket-1")).toBe(true);
    expect(isUserS3StorageId("future_v2:bucket-1")).toBe(false);
    expect(isStorageId("")).toBe(false);
    expect(isStorageId("a".repeat(65))).toBe(false);
    expect(isStorageId("bad/slash")).toBe(false);
    expect(isStorageId("bad space")).toBe(false);
  });

  test("prefix normalization rejects unsafe paths", () => {
    expect(normalizeS3Prefix("")).toBe("");
    expect(normalizeS3Prefix("bosun")).toBe("bosun/");
    expect(normalizeS3Prefix("a/b/c/")).toBe("a/b/c/");
    for (const bad of ["/leading", "a/../b", "../escape", "a//b", "a\\b", "bad\0null", "/", "x".repeat(257)]) {
      expect(() => normalizeS3Prefix(bad)).toThrow();
    }
  });

  test("sealBlob/openBlob roundtrip preserves storageId in BlobReference", () => {
    const plaintext = new TextEncoder().encode("secret attachment payload");
    const sealed = sealBlob(plaintext);
    const ref = { ...sealed.reference, storageId: generateStorageId() };
    expect(openBlob(ref, sealed.ciphertext)).toEqual(plaintext);
  });
});

describe("§3.6.1 / §6.1 S3 endpoint SSRF protection and config schema", () => {
  test("default mode allows only public HTTPS and blocks HTTP, loopback, private IPs, and metadata", () => {
    expect(validateS3EndpointUrl("https://s3.us-east-1.amazonaws.com", false).origin).toBe("https://s3.us-east-1.amazonaws.com");
    expect(() => validateS3EndpointUrl("http://s3.us-east-1.amazonaws.com", false)).toThrow(S3EndpointError);
    expect(() => validateS3EndpointUrl("http://127.0.0.1:9000", false)).toThrow(
      expect.objectContaining({ code: "insecure_http" }),
    );
    expect(() => validateS3EndpointUrl("https://127.0.0.1:9000", false)).toThrow(
      expect.objectContaining({ code: "private_address_blocked" }),
    );
    expect(() => validateS3EndpointUrl("https://192.168.1.50:9000", false)).toThrow(
      expect.objectContaining({ code: "private_address_blocked" }),
    );
    expect(() => validateS3EndpointUrl("https://10.0.0.5:9000", false)).toThrow(
      expect.objectContaining({ code: "private_address_blocked" }),
    );
    expect(() => validateS3EndpointUrl("https://localhost:9000", false)).toThrow(
      expect.objectContaining({ code: "private_address_blocked" }),
    );
  });

  test("allowInsecureLocal permits loopback/LAN HTTP(S) but STILL blocks cloud metadata and public HTTP", () => {
    expect(validateS3EndpointUrl("http://127.0.0.1:9000", true).origin).toBe("http://127.0.0.1:9000");
    expect(validateS3EndpointUrl("http://192.168.1.20:9000", true).origin).toBe("http://192.168.1.20:9000");
    expect(validateS3EndpointUrl("http://[::1]:9000", true).origin).toBe("http://[::1]:9000");
    expect(validateS3EndpointUrl("http://minio.local:9000", true).origin).toBe("http://minio.local:9000");
    // Public HTTP is always refused
    expect(() => validateS3EndpointUrl("http://s3.amazonaws.com", true)).toThrow(
      expect.objectContaining({ code: "insecure_http" }),
    );
    // Cloud metadata & link-local are ALWAYS blocked even when allowInsecureLocal === true
    for (const blocked of [
      "http://169.254.169.254",
      "https://169.254.169.254",
      "http://169.254.170.2",
      "http://169.254.169.253",
      "http://0xa9fea9fe",
      "http://2852039166",
      "http://[::ffff:169.254.169.254]",
      "http://[::ffff:a9fe:a9fe]",
      "http://[fd00:ec2::254]",
      "http://[fe80::1]",
      "http://100.100.100.200",
      "http://192.0.0.192",
      "http://0.0.0.0:9000",
      "http://[::]:9000",
      "http://metadata.google.internal",
      "https://metadata.google.internal",
      "http://metadata.goog",
      "http://metadata",
    ]) {
      expect(() => validateS3EndpointUrl(blocked, true)).toThrow(
        expect.objectContaining({ code: "metadata_blocked" }),
      );
    }
  });

  test("strict write rejects unknown fields; lenient v1 read ignores unknown fields", () => {
    const base = validConfig();
    expect(parseUserS3StorageConfig(base, { strict: true })).toEqual(base);
    const withExtra = { ...base, futureFlag: true };
    expect(() => parseUserS3StorageConfig(withExtra, { strict: true })).toThrow();
    expect(parseUserS3StorageConfig(withExtra, { strict: false })).toEqual(base);
    expect(() => parseUserS3StorageConfig({ ...base, v: 2 }, { strict: false })).toThrow();
  });

  test("field length and character bounds are enforced", () => {
    expect(() => parseUserS3StorageConfig(validConfig({ bucket: "ab" }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ bucket: "BadUpper" }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ bucket: "bad..dots" }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ region: "US_EAST_1" }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ accessKeyId: "has space" }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ secretAccessKey: "x".repeat(257) }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ endpoint: "https://user:pass@example.com" }))).toThrow();
    expect(() => parseUserS3StorageConfig(validConfig({ endpoint: "https://example.com?foo=bar" }))).toThrow();
  });

  test("R1-H4: blocks expanded metadata hostnames, reserved IPv4/IPv6 ranges, and raw path traversal segments", () => {
    for (const metadataUrl of [
      "http://instance-data.ec2.internal",
      "https://instance-data.internal",
      "https://metadata.example.com",
      "https://foo.metadata.example.com",
      "https://ip-10-0-0-1.ec2.internal",
      "http://[::127.0.0.1]:9000",
      "http://[::ffff:0:0:1.2.3.4]:9000",
      "http://[64:ff9b:1::1]:9000",
      "http://[2002::1]:9000",
      "http://[2001::1]:9000",
      "http://[fec0::1]:9000",
      "http://[ff02::1]:9000",
      "http://224.0.0.1:9000",
      "http://240.0.0.1:9000",
      "http://198.18.0.1:9000",
    ]) {
      expect(() => validateS3EndpointUrl(metadataUrl, true)).toThrow(
        expect.objectContaining({ code: "metadata_blocked" }),
      );
    }
    // Loopback ::1 is still permitted when allowInsecureLocal === true
    expect(validateS3EndpointUrl("http://[::1]:9000", true).hostname).toBe("[::1]");

    // Raw path dot segments checked BEFORE new URL() normalizes them away
    for (const rawDotPath of [
      "https://s3.us-east-1.amazonaws.com/a/../b",
      "https://s3.us-east-1.amazonaws.com/./x",
      "https://s3.us-east-1.amazonaws.com/%2e%2e/x",
      "https://s3.us-east-1.amazonaws.com/%2e/x",
      "https://s3.us-east-1.amazonaws.com/a%2fb",
      "https://s3.us-east-1.amazonaws.com/a\\b",
    ]) {
      expect(() => validateS3EndpointUrl(rawDotPath, false)).toThrow(
        expect.objectContaining({ code: "invalid_endpoint" }),
      );
    }
  });
});
