import { afterEach, describe, expect, test } from "bun:test";
import { generateStorageId, type UserS3StorageConfig } from "@bosun/crypto";
import { signS3Request } from "@bosun/crypto/s3-client";
import {
  AccountSettingsProjection, stageAccountSetting, USER_S3_SETTING_FIELD,
  type AccountSettingEnvelope,
} from "@bosun/identity/account-settings";
import { DeviceList, deviceSigner, keyActiveEntry, Keyring } from "@bosun/identity";
import { HlcClock, ProtocolError } from "@bosun/protocol";
import { account, ACCOUNT_KEY, ACTIVE, AT, fixtureEntries, phone } from "../../packages/identity/src/fixture.ts";
import {
  formatS3StorageSummary, LiveUserS3Storage, type S3DraftInput,
} from "../../apps/client/src/data/s3-storage.ts";

function startMiniS3(opts: { bucket: string; region: string; accessKeyId: string; secretAccessKey: string }) {
  const objects = new Map<string, Uint8Array>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      const amzDate = req.headers.get("x-amz-date") ?? "";
      const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
      const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
      if (!match || match[1] !== opts.accessKeyId || match[3] !== opts.region) {
        return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
      }
      const body = req.method === "PUT" ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      const ds = match[2]!;
      const reqDate = new Date(Date.UTC(
        Number(ds.slice(0, 4)), Number(ds.slice(4, 6)) - 1, Number(ds.slice(6, 8)),
        Number(amzDate.slice(9, 11)), Number(amzDate.slice(11, 13)), Number(amzDate.slice(13, 15)),
      ));
      const expected = signS3Request({
        method: req.method as "PUT" | "GET" | "DELETE",
        url,
        region: opts.region,
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        payload: body.byteLength ? body : undefined,
        date: reqDate,
      });
      if (expected["x-amz-content-sha256"] !== payloadHash || expected.Authorization !== auth) {
        return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
      }
      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = decodeURIComponent(parts[0] ?? "");
      const key = parts.slice(1).map(decodeURIComponent).join("/");
      if (bucket !== opts.bucket) return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
      if (req.method === "PUT") { objects.set(key, body); return new Response(null, { status: 200 }); }
      if (req.method === "GET") {
        const stored = objects.get(key);
        return stored ? new Response(new Uint8Array(stored), { status: 200 }) : new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      if (req.method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
      return new Response(null, { status: 405 });
    },
  });
  return { endpoint: `http://127.0.0.1:${server.port}`, objects, stop: () => server.stop(true) };
}

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe("LiveUserS3Storage client controller", () => {
  test("full lifecycle: testConnection -> save -> upload/download -> device removal banner -> rotate keys -> pause -> delete", async () => {
    const accessKeyId = "AKIAIOSFODNN7EXAMPLE";
    const secretAccessKey = "SECRET_NEVER_IN_STATUS_OBJECT_XYZ";
    const s3 = startMiniS3({ bucket: "client-blobs", region: "us-east-1", accessKeyId, secretAccessKey });
    cleanups.push(() => s3.stop());

    const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
    list.append(keyActiveEntry(list, deviceSigner(phone), "k1", AT + ACTIVE));
    const accountKeys = new Keyring(list.account);
    accountKeys.add(ACCOUNT_KEY);
    const ctx = { list, accountKeys };
    let now = AT + 1000;
    const projection = new AccountSettingsProjection(ctx, () => now);
    const clock = new HlcClock(phone.device, () => now);
    let journalFrame: AccountSettingEnvelope | undefined;
    let removedDevices: { name: string; at: number }[] = [];

    const controller = new LiveUserS3Storage({
      readSnapshot: () => projection.snapshot(),
      publishSetting: async (value, hlc) => {
        const env = await stageAccountSetting(
          ctx,
          { async update(_, stage) { return journalFrame = stage(journalFrame); } },
          phone,
          USER_S3_SETTING_FIELD,
          { value, hlc },
        );
        // Verify relay wire envelope leaks nothing
        expect(JSON.stringify(env)).not.toContain(secretAccessKey);
        expect(JSON.stringify(env)).not.toContain("client-blobs");
        projection.receive(env);
      },
      nextHlc: (prev) => { if (prev) clock.observe(prev); return clock.tick(); },
      removedDevices: () => removedDevices,
      now: () => now,
    });

    expect(controller.status().mode).toBe("server");
    expect(formatS3StorageSummary(controller.status())).toBe("服务器默认");

    const draft: S3DraftInput = {
      provider: "minio",
      endpoint: s3.endpoint,
      region: "us-east-1",
      bucket: "client-blobs",
      prefix: "bosun/",
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      allowInsecureLocal: true,
    };

    const probe = await controller.testConnection(draft);
    expect(probe.ok).toBe(true);
    expect(s3.objects.size).toBe(0);

    await controller.saveConfig(draft);
    const st = controller.status();
    expect(st.mode).toBe("user_s3");
    expect(st.config?.accessKeyIdMask).toBe("AKIA••••MPLE");
    // Secret key MUST NEVER appear in status()
    expect(JSON.stringify(st)).not.toContain(secretAccessKey);
    expect(formatS3StorageSummary(st)).toBe("MinIO · client-blobs");

    // Upload & download roundtrip
    const payload = new TextEncoder().encode("client-side secret blob");
    const ref = await controller.uploadBlob(payload);
    expect(ref.storageId).toBe(st.config!.storageId);
    expect(controller.knowsStorageId(ref.storageId!)).toBe(true);
    expect(await controller.downloadBlob(ref)).toEqual(payload);

    // Unknown storageId throws ProtocolError("unsupported_storage", "需要更新 Bosun")
    expect(controller.knowsStorageId("stg_zzzzzzzzzzzzzzzzzzzzzzzzzz")).toBe(false);
    await expect(controller.downloadBlob({ ...ref, storageId: "stg_zzzzzzzzzzzzzzzzzzzzzzzzzz" }))
      .rejects.toMatchObject({ code: "unsupported_storage", message: "需要更新 Bosun" });

    // Device removed AFTER key saved -> triggers rotationRecommended banner
    now += 5000;
    removedDevices = [{ name: "MacBook Air", at: now - 1000 }];
    expect(controller.status().rotationRecommended).toBe(true);
    expect(controller.status().removedDeviceNames).toEqual(["MacBook Air"]);

    // Rotating keys preserves storageId (old attachments remain readable!) and clears banner
    const originalStorageId = st.config!.storageId;
    await controller.saveConfig(draft, { rotateOnly: true });
    expect(controller.status().config?.storageId).toBe(originalStorageId);
    expect(controller.status().rotationRecommended).toBe(false);
    expect(await controller.downloadBlob(ref)).toEqual(payload);

    // Pause -> new uploads stop using S3, but old attachments remain readable!
    now += 1000;
    await controller.setEnabled(false);
    expect(controller.status().mode).toBe("user_s3_paused");
    expect(controller.activeForUpload()).toBe(false);
    expect(await controller.downloadBlob(ref)).toEqual(payload);

    // Delete config -> reverts to server mode, old storageId no longer known
    now += 1000;
    await controller.deleteConfig();
    expect(controller.status().mode).toBe("server");
    expect(controller.status().config).toBeUndefined();
    expect(controller.knowsStorageId(originalStorageId)).toBe(false);
    expect(ProtocolError).toBeDefined();
    expect(generateStorageId).toBeDefined();
  });

  test("R1-M2 & External S3 Toggle Sync: preserves keyRotatedAt across toggles, normalizes endpoints, protects rotateOnly, awaits ack, and syncs across devices", async () => {
    const accessKeyId = "AKIAIOSFODNN7EXAMPLE";
    const secretAccessKey = "SECRET_NEVER_LEAK_MULTI_DEVICE";
    const s3 = startMiniS3({ bucket: "sync-blobs", region: "us-east-1", accessKeyId, secretAccessKey });
    cleanups.push(() => s3.stop());

    const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
    list.append(keyActiveEntry(list, deviceSigner(phone), "k1", AT + ACTIVE));
    const accountKeys = new Keyring(list.account);
    accountKeys.add(ACCOUNT_KEY);
    const ctx = { list, accountKeys };
    let now = AT + 10_000;
    const projA = new AccountSettingsProjection(ctx, () => now);
    const projB = new AccountSettingsProjection(ctx, () => now);
    const clock = new HlcClock(phone.device, () => now);
    let journalFrame: AccountSettingEnvelope | undefined;
    let removedDevices: { name: string; at: number }[] = [];
    let rejectNextPublish = false;

    const publishSynced = async (value: UserS3StorageConfig | null, hlc: ReturnType<HlcClock["tick"]>) => {
      if (rejectNextPublish) {
        rejectNextPublish = false;
        throw new ProtocolError("conflict", "simulated relay rejection before acct_stored");
      }
      const env = await stageAccountSetting(
        ctx,
        { async update(_, stage) { return journalFrame = stage(journalFrame); } },
        phone,
        USER_S3_SETTING_FIELD,
        { value, hlc },
      );
      // Both Device A (desktop) and Device B (mobile/second device) receive the E2EE envelope!
      projA.receive(env);
      projB.receive(env);
    };

    const deviceA = new LiveUserS3Storage({
      readSnapshot: () => projA.snapshot(),
      publishSetting: publishSynced,
      nextHlc: (prev) => { if (prev) clock.observe(prev); return clock.tick(); },
      removedDevices: () => removedDevices,
      now: () => now,
    });
    const deviceB = new LiveUserS3Storage({
      readSnapshot: () => projB.snapshot(),
      publishSetting: publishSynced,
      nextHlc: (prev) => { if (prev) clock.observe(prev); return clock.tick(); },
      removedDevices: () => removedDevices,
      canEdit: false,
      now: () => now,
    });

    // Default = OFF (internal server storage) on both devices
    expect(deviceA.status().mode).toBe("server");
    expect(deviceB.status().mode).toBe("server");

    const draft: S3DraftInput = {
      provider: "minio",
      endpoint: `${s3.endpoint}/`,
      region: "us-east-1",
      bucket: "sync-blobs",
      prefix: "bosun/",
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      allowInsecureLocal: true,
    };

    // If publishSetting rejects before acct_stored ack -> cachedConfig MUST NOT commit!
    rejectNextPublish = true;
    await expect(deviceA.saveConfig(draft)).rejects.toMatchObject({ code: "conflict" });
    expect(deviceA.status().mode).toBe("server");
    expect(deviceA.status().config).toBeUndefined();

    // Save succeeds -> syncs enabled: true to Device B!
    await deviceA.saveConfig(draft);
    deviceB.refresh();
    expect(deviceA.status().mode).toBe("user_s3");
    expect(deviceB.status().mode).toBe("user_s3");
    const savedId = deviceA.status().config!.storageId;
    const savedKeyRotatedAt = deviceA.status().config!.keyRotatedAt;

    // Upload attachment on Device A -> readable on Device B
    const bytes = new TextEncoder().encode("synced-external-s3-blob");
    const ref = await deviceA.uploadBlob(bytes);
    expect(await deviceB.downloadBlob(ref)).toEqual(bytes);

    // Device removed AFTER save -> refresh() notifies subscribers even with unchanged cachedCanonical!
    now += 5_000;
    let deviceANotifications = 0;
    deviceA.subscribe(() => { deviceANotifications++; });
    removedDevices = [{ name: "Old Mac", at: now - 1_000 }];
    deviceA.refresh();
    expect(deviceANotifications).toBeGreaterThanOrEqual(1);
    expect(deviceA.status().rotationRecommended).toBe(true);

    // Toggle OFF on Mobile (Device B) -> switches BOTH devices back to internal server storage,
    // preserves saved credentials + storageId + keyRotatedAt (rotation warning NOT cleared by toggle!),
    // AND old external-S3 attachments remain readable!
    now += 2_000;
    await deviceB.setEnabled(false);
    deviceA.refresh();
    expect(deviceA.status().mode).toBe("user_s3_paused");
    expect(deviceB.status().mode).toBe("user_s3_paused");
    expect(deviceA.activeForUpload()).toBe(false);
    expect(deviceB.activeForUpload()).toBe(false);
    expect(deviceA.status().config?.keyRotatedAt).toBe(savedKeyRotatedAt);
    expect(deviceA.status().rotationRecommended).toBe(true);
    expect(await deviceA.downloadBlob(ref)).toEqual(bytes);

    // Toggle ON again in 1 click -> re-enables without re-entering keys and STILL preserves keyRotatedAt!
    now += 1_000;
    await deviceA.setEnabled(true);
    deviceB.refresh();
    expect(deviceA.status().mode).toBe("user_s3");
    expect(deviceB.status().mode).toBe("user_s3");
    expect(deviceA.status().config?.storageId).toBe(savedId);
    expect(deviceA.status().config?.keyRotatedAt).toBe(savedKeyRotatedAt);
    expect(deviceA.status().rotationRecommended).toBe(true);

    // Equivalent normalized endpoint (uppercase scheme/host + trailing slash) preserves storageId!
    now += 1_000;
    const equivalentEndpoint = s3.endpoint.replace("http://", "HTTP://") + "/";
    await deviceA.saveConfig({ ...draft, endpoint: equivalentEndpoint });
    expect(deviceA.status().config?.storageId).toBe(savedId);

    // rotateOnly preserves existing non-credential fields directly even if draft mutates bucket/endpoint!
    now += 1_000;
    await deviceA.saveConfig(
      { ...draft, bucket: "mutated-bucket-ignored", endpoint: "https://evil.example.com", prefix: "other/" },
      { rotateOnly: true },
    );
    expect(deviceA.status().config?.storageId).toBe(savedId);
    expect(deviceA.status().config?.bucket).toBe("sync-blobs");
    expect(deviceA.status().config?.prefix).toBe("bosun/");
    expect(deviceA.status().config?.endpoint).toBe(s3.endpoint);
    expect(deviceA.status().rotationRecommended).toBe(false);

    // deleteObject resolves prefix lazily and deletes the uploaded blob from S3!
    expect(await deviceA.deleteObject(savedId, ref.fileKey, ref.blob)).toBe(true);
    expect(s3.objects.size).toBe(0);
  });
});
