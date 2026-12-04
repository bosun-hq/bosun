import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateStorageId, openBlob, s3ObjectKey, type BlobReference, type UserS3StorageConfig,
} from "@bosun/crypto";
import { signS3Request, UserS3Client } from "@bosun/crypto/s3-client";
import {
  AccountSettingsProjection, readUserS3StorageSetting, stageAccountSetting, USER_S3_SETTING_FIELD,
  type AccountSettingEnvelope,
} from "@bosun/identity/account-settings";
import { addEntry, buildGrant, committedAccountKey, createDevice, deviceSigner, joinRequest, Keyring, THREAD_DELETE } from "@bosun/identity";
import { classifyBlobStorage } from "@bosun/protocol";
import type { AdapterConfig, CommandResult, RuntimeAdapter, StartRunInput, StartRunResult } from "./adapters/types.ts";
import { bosunPaths } from "./config.ts";
import { persistWipe, resumeWipe } from "./enrollment.ts";
import { enqueueThreadS3Deletes, S3DeleteOutbox } from "./s3-outbox.ts";
import { DaemonUserS3Storage } from "./s3-storage.ts";
import { fixture, TestClient, until } from "./testing/e2e.ts";

/** Minimal real HTTP S3 server verifying AWS SigV4 signatures mathematically. */
function startLocalS3(opts: { bucket: string; region: string; accessKeyId: string; secretAccessKey: string }) {
  const objects = new Map<string, Uint8Array>();
  let deleteOffline = false;
  let tamperNextGet = false;

  const xmlError = (status: number, code: string, message: string) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`, {
      status,
      headers: { "content-type": "application/xml" },
    });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      const amzDate = req.headers.get("x-amz-date") ?? "";
      const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
      const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
      if (!match) return xmlError(403, "InvalidAccessKeyId", "Bad auth");
      const [, accessKey, dateStamp, region] = match;
      if (accessKey !== opts.accessKeyId) return xmlError(403, "InvalidAccessKeyId", "Bad access key");
      if (region !== opts.region) return xmlError(400, "AuthorizationHeaderMalformed", "Bad region");

      const body = req.method === "PUT" ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      const reqDate = new Date(Date.UTC(
        Number(dateStamp!.slice(0, 4)),
        Number(dateStamp!.slice(4, 6)) - 1,
        Number(dateStamp!.slice(6, 8)),
        Number(amzDate.slice(9, 11)),
        Number(amzDate.slice(11, 13)),
        Number(amzDate.slice(13, 15)),
      ));
      const expected = signS3Request({
        method: req.method as "PUT" | "GET" | "DELETE",
        url,
        region: opts.region,
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        payload: body.byteLength > 0 ? body : undefined,
        date: reqDate,
      });
      if (expected["x-amz-content-sha256"] !== payloadHash || expected.Authorization !== auth) {
        return xmlError(403, "SignatureDoesNotMatch", "Bad sig");
      }

      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = decodeURIComponent(parts[0] ?? "");
      const key = parts.slice(1).map(decodeURIComponent).join("/");
      if (bucket !== opts.bucket) return xmlError(404, "NoSuchBucket", "Missing bucket");

      if (req.method === "PUT") {
        objects.set(key, body);
        return new Response(null, { status: 200 });
      }
      if (req.method === "GET") {
        const stored = objects.get(key);
        if (!stored) return xmlError(404, "NoSuchKey", "Missing key");
        const out = new Uint8Array(stored);
        if (tamperNextGet) {
          tamperNextGet = false;
          out[out.byteLength - 1]! ^= 0xff;
        }
        return new Response(out, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      if (req.method === "DELETE") {
        if (deleteOffline) return xmlError(503, "ServiceUnavailable", "Temporarily offline");
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    },
  });

  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    setDeleteOffline(v: boolean) { deleteOffline = v; },
    setTamperNextGet(v: boolean) { tamperNextGet = v; },
    stop() { server.stop(true); },
  };
}

/** Captures the exact local image bytes/paths delivered to Claude or Codex adapters. */
function recordingAdapter(runtime: "claude" | "codex", received: { runtime: string; imageBytes: Uint8Array[]; imagePaths: string[]; attachments: unknown[] }[]) {
  return async (config: AdapterConfig): Promise<RuntimeAdapter> => {
    let activeRunId: string | null = null;
    return {
      runtime,
      runtimeGen: config.runtimeGen,
      steerSemantics: "same_turn",
      nativeThreadId: `native_${runtime}_1`,
      get activeRunId() { return activeRunId; },
      async startRun(input: StartRunInput): Promise<StartRunResult> {
        activeRunId = input.run;
        const imageBytes: Uint8Array[] = [];
        const imagePaths: string[] = [];
        for (const img of input.message.images ?? []) {
          imagePaths.push(img.path);
          // Claude reads image bytes directly; Codex reads local file path — verify both work!
          imageBytes.push(await Bun.file(img.path).bytes());
        }
        received.push({
          runtime,
          imageBytes,
          imagePaths,
          attachments: [...(input.message.attachments ?? [])],
        });
        config.sink.record({
          item: input.message.item,
          kind: "user_message",
          run: input.run,
          ts: Date.now(),
          status: "completed",
          data: {
            text: input.message.text,
            origin: input.message.origin,
            from: input.message.from,
            ...(input.message.attachments?.length ? { attachments: input.message.attachments } : {}),
          },
        });
        config.sink.record({
          item: `run_${input.run}`,
          kind: "run",
          run: input.run,
          ts: Date.now(),
          status: "completed",
          data: { runtime, steerSemantics: "same_turn" },
        });
        activeRunId = null;
        return { ok: true, done: Promise.resolve({ run: input.run, status: "completed" }) };
      },
      async steer(): Promise<CommandResult> { return { ok: true }; },
      async interrupt(): Promise<CommandResult> { return { ok: true }; },
      async resolveApproval(): Promise<CommandResult> { return { ok: true }; },
      async answer(): Promise<CommandResult> { return { ok: true }; },
      async close(): Promise<void> {},
    };
  };
}

// Valid minimal 1x1 PNG bytes + recognizable trailing comment marker to prove ciphertext hides it
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...new TextEncoder().encode("BOSUN_SECRET_IMAGE_PAYLOAD_12345"),
]);
const RUNTIME_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...new TextEncoder().encode("BOSUN_RUNTIME_GENERATED_CHART_67890"),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("P2.6-B E2E: user S3 without server S3_BUCKET + zero relay leak + atomic s3_delete_outbox", () => {
  test("full E2E across real account/relay (NO server blobs), bosund, Claude & Codex adapters, second client, and runtime output", async () => {
    const accessKeyId = "AKIA_BOSUN_USER_S3_E2E";
    const secretAccessKey = "USER_S3_SECRET_NEVER_LEAK_TO_RELAY";
    const bucket = "user-private-bosun-bucket";
    const s3 = startLocalS3({ bucket, region: "us-east-1", accessKeyId, secretAccessKey });
    cleanups.push(() => s3.stop());

    // Real in-process account/relay server with NO server blob store configured (`blobs` omitted!)
    const observedRelayFrames: string[] = [];
    const fx = await fixture({
      signedRelay: true,
      activatedAccountKey: true,
      deletionFixture: true,
      observeFrame: (_device, msg) => observedRelayFrames.push(JSON.stringify(msg)),
    });
    cleanups.push(() => fx.cleanup());

    const storageId = generateStorageId();
    const s3Config: UserS3StorageConfig = {
      v: 1,
      storageId,
      enabled: true,
      provider: "minio",
      endpoint: s3.endpoint,
      region: "us-east-1",
      bucket,
      prefix: "bosun/",
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      allowInsecureLocal: true,
      updatedAt: Date.now(),
      keyRotatedAt: Date.now(),
    };

    // 1. Client 1 runs 3-step connection test and publishes encrypted settings.storage.s3 via acct
    const client1S3 = new UserS3Client(s3Config);
    const probe = await client1S3.testConnection();
    expect(probe.ok).toBe(true);
    expect(s3.objects.size).toBe(0);

    const accountKeys = new Keyring(fx.account);
    accountKeys.add(fx.accountMaterial);
    let storedEnvelope: AccountSettingEnvelope | undefined;
    const envelope = await stageAccountSetting(
      { list: fx.client.list, accountKeys },
      { async update(_, stage) { return storedEnvelope = stage(storedEnvelope); } },
      fx.client.keys,
      USER_S3_SETTING_FIELD,
      { value: s3Config, hlc: { wall: Date.now(), n: 0, dev: fx.client.keys.device } },
    );
    fx.client.ws!.send(JSON.stringify(envelope));
    await until(() => fx.client.inbox.some(m => m.t === "acct_stored" && m.rev === 1), 3000, "acct_stored");

    // 2. Enroll a second client device (Client 2) and grant it the account key
    const device2 = createDevice("client");
    const add2 = addEntry(fx.client.list, deviceSigner(fx.client.keys), joinRequest(device2, fx.account), Date.now());
    fx.client.list.append(add2);
    await fx.client.publish(add2);
    const grant2 = buildGrant(
      committedAccountKey(fx.account, fx.accountMaterial),
      { id: device2.device, box: device2.box.publicKey },
      fx.client.keys,
      fx.client.list,
    );
    fx.client.ws!.send(JSON.stringify(grant2));
    await until(() => fx.client.inbox.some(m => m.t === "granted" && m.to === device2.device), 3000, "grant2_stored");

    // 3. Start real bosund with Claude & Codex recording adapters
    const receivedByAdapters: { runtime: string; imageBytes: Uint8Array[]; imagePaths: string[]; attachments: unknown[] }[] = [];
    const { bosund } = await fx.bosund({
      openAdapter: (info, config) =>
        recordingAdapter(info.runtime === "codex" ? "codex" : "claude", receivedByAdapters)(config),
    });

    // Wait for bosund to receive and cache settings.storage.s3 in BOSUN_HOME/s3-storage.json (0600)
    const cachedFile = join(fx.dir, "s3-storage.json");
    await until(() => {
      try { return statSync(cachedFile).size > 0; } catch { return false; }
    }, 3000, "bosund cached s3-storage.json");
    expect(statSync(cachedFile).mode & 0o777).toBe(0o600);
    // Ensure S3 credentials NEVER touched process.env
    for (const [k, v] of Object.entries(process.env)) {
      expect(k).not.toContain(accessKeyId);
      expect(v ?? "").not.toContain(secretAccessKey);
    }

    // 4. Client 1 encrypts & uploads SAMPLE_PNG directly to user S3 (no relay blob_put!)
    const uploadedRef = await client1S3.uploadBlob(SAMPLE_PNG);
    expect(uploadedRef.storageId).toBe(storageId);
    expect(s3.objects.size).toBe(1);
    const [storedKey, storedCiphertext] = [...s3.objects.entries()][0]!;
    expect(storedKey).toMatch(/^bosun\/[a-z2-7]{16}\/[A-Za-z0-9_-]{43}$/);
    expect(new TextDecoder().decode(storedCiphertext.subarray(0, 4))).toBe("BSB0");
    expect(new TextDecoder("utf-8", { fatal: false }).decode(storedCiphertext)).not.toContain("BOSUN_SECRET_IMAGE_PAYLOAD");

    // 5. Send attachment to BOTH Claude and Codex threads and verify BOTH receive exact PNG bytes
    const claudeThread = await fx.createThread("claude");
    const codexThread = await fx.createThread("codex");
    const attachmentPayload = [{
      id: "att_img_1", name: "architecture.png", mime: "image/png",
      size: uploadedRef.size, blob: uploadedRef.blob, fileKey: uploadedRef.fileKey, storageId,
    }];

    const resClaude = await fx.client.call({ op: "send", thread: claudeThread, text: "Inspect image (Claude)", delivery: "new", attachments: attachmentPayload });
    expect(resClaude.outcome).toBe("accepted");
    const resCodex = await fx.client.call({ op: "send", thread: codexThread, text: "Inspect image (Codex)", delivery: "new", attachments: attachmentPayload });
    expect(resCodex.outcome).toBe("accepted");

    await until(() => receivedByAdapters.length === 2, 3000, "both adapters received image");
    expect(receivedByAdapters.map(r => r.runtime).sort()).toEqual(["claude", "codex"]);
    for (const entry of receivedByAdapters) {
      expect(entry.imageBytes).toHaveLength(1);
      expect(entry.imageBytes[0]).toEqual(SAMPLE_PNG);
      expect(entry.attachments[0]).toMatchObject({ id: "att_img_1", storageId });
    }

    // 6. Second device (Client 2) syncs settings.storage.s3, reads record, downloads & decrypts from user S3
    const client2 = new TestClient(device2, () => fx.relay.port!, fx.machine, fx.client.list, true);
    cleanups.push(() => client2.disconnect());
    await client2.connect();
    await client2.fetchGrants();
    client2.ws!.send(JSON.stringify({ v: 0, t: "accts", account: fx.account }));
    await until(() => client2.inbox.some(m => m.t === "accts_end"), 3000, "client2 accts_end");

    const client2Settings = new AccountSettingsProjection({
      list: fx.client.list,
      accountKeys: client2.keyrings.get(fx.account)!,
    });
    for (const msg of client2.inbox.filter(m => m.t === "acct")) client2Settings.receive(msg);
    const parsed2 = readUserS3StorageSetting(client2Settings.snapshot());
    expect(parsed2.status).toBe("configured");
    if (parsed2.status !== "configured") throw new Error("expected configured");
    const client2S3 = new UserS3Client(parsed2.config);

    client2.sub(claudeThread);
    const msgRecord = await client2.waitFor(claudeThread, b => b.kind === "user_message", "client2 user_message");
    const attFromRecord = (msgRecord.data.attachments as (BlobReference & { id: string })[])[0]!;
    expect(attFromRecord.storageId).toBe(storageId);
    const client2Bytes = await client2S3.downloadBlob(attFromRecord);
    expect(client2Bytes).toEqual(SAMPLE_PNG);

    // 7. Daemon-produced image uploads to user S3 and Client 2 downloads & verifies it
    const runtimeRef = await bosund.uploadAttachmentBlob(claudeThread, RUNTIME_PNG);
    expect(runtimeRef.storageId).toBe(storageId);
    expect(await client2S3.downloadBlob(runtimeRef)).toEqual(RUNTIME_PNG);

    // 8. Tampered ciphertext in S3 is rejected by bosund without delivering to adapter
    s3.setTamperNextGet(true);
    const badRes = await fx.client.call({ op: "send", thread: claudeThread, text: "Tampered", delivery: "new", attachments: attachmentPayload });
    expect(badRes.outcome).toBe("rejected");
    expect(badRes.reason).toBe("attachment_unavailable");
    expect(receivedByAdapters).toHaveLength(2);

    // 9. Unknown storageId is rejected cleanly by bosund and classified as unsupported (not corrupt!)
    const unknownStorageRef = [{
      ...attachmentPayload[0]!,
      id: "att_unknown_1",
      storageId: "stg_zzzzzzzzzzzzzzzzzzzzzzzzzz",
    }];
    const unknownRes = await fx.client.call({ op: "send", thread: claudeThread, text: "Unknown store", delivery: "new", attachments: unknownStorageRef });
    expect(unknownRes.outcome).toBe("rejected");
    expect(unknownRes.reason).toBe("attachment_unavailable");
    expect(classifyBlobStorage("stg_zzzzzzzzzzzzzzzzzzzzzzzzzz", new Set([storageId]))).toEqual({
      kind: "unsupported",
      storageId: "stg_zzzzzzzzzzzzzzzzzzzzzzzzzz",
    });

    // 10. Audit ALL wire traffic AND ALL data stored on the relay/account SQLite DB: ZERO S3 keys, bucket, endpoint, or image plaintext!
    const relayRows = fx.relay.store.db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table'",
    ).all();
    const dumpParts: string[] = [...observedRelayFrames];
    for (const { name: table } of relayRows) {
      const rows = fx.relay.store.db.query(`SELECT * FROM "${table}"`).all();
      dumpParts.push(JSON.stringify(rows));
    }
    const relayDump = dumpParts.join("\n");
    expect(observedRelayFrames.length).toBeGreaterThan(0);
    for (const sensitive of [accessKeyId, secretAccessKey, bucket, s3.endpoint, "BOSUN_SECRET_IMAGE_PAYLOAD", "BOSUN_RUNTIME_GENERATED_CHART", "architecture.png"]) {
      expect(relayDump).not.toContain(sensitive);
    }

    // 11. Transactional s3_delete_outbox: delete thread while S3 DELETE is offline -> enqueued atomically -> retry drains and deletes object!
    s3.setDeleteOffline(true);
    // Delete both threads so all references to storedKey are scheduled
    const delRes1 = await fx.client.call({ op: THREAD_DELETE, thread: claudeThread, expiresAt: Date.now() + 60_000 });
    expect(delRes1.outcome).toBe("accepted");

    await until(() => bosund.s3OutboxStatus().pending >= 1 && bosund.s3OutboxStatus().failed >= 1, 3000, "outbox failure recorded");
    const statusWhileOffline = bosund.s3OutboxStatus();
    expect(statusWhileOffline.pending).toBe(1);
    expect(statusWhileOffline.failed).toBe(1);
    expect(statusWhileOffline.lastError).toBe("server_error");
    expect(s3.objects.has(storedKey)).toBe(true);

    // Bring S3 DELETE back online and trigger retry
    s3.setDeleteOffline(false);
    const drained = await bosund.retryS3Deletes();
    expect(drained.deleted).toBe(1);
    expect(drained.remaining).toBe(0);
    expect(bosund.s3OutboxStatus()).toEqual({ pending: 0, failed: 0 });
    expect(s3.objects.has(storedKey)).toBe(false);
  });

  test("s3_delete_outbox enqueue is strictly atomic with SQLite thread deletion transaction", async () => {
    const fx = await fixture({ signedRelay: true, activatedAccountKey: true, deletionFixture: true });
    cleanups.push(() => fx.cleanup());
    const { store } = await fx.bosund();
    const thread = await fx.createThread("fake");
    const storageId = generateStorageId();
    const fileKey = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI";
    const blob = "enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno";

    // Seed a user_message item with a user-S3 attachment in SQLite
    store.log.db.query(
      "INSERT OR REPLACE INTO items (thread, item, kind, status, run, epoch, seq, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      thread,
      "itm_s3_atomic",
      "user_message",
      "completed",
      null,
      0,
      99,
      JSON.stringify({
        item: "itm_s3_atomic",
        kind: "user_message",
        status: "completed",
        ts: Date.now(),
        data: {
          text: "with attachment",
          attachments: [{ id: "att_1", name: "a.png", mime: "image/png", size: 10, blob, fileKey, storageId }],
        },
      }),
    );

    const outbox = new S3DeleteOutbox(store.log.db, () => undefined);

    // Simulate an aborted transaction: enqueue + throw -> NEITHER outbox NOR item deletion commits!
    expect(() => {
      store.durable(() => {
        const count = enqueueThreadS3Deletes(store.log.db, thread, id => (id === storageId ? "bosun/" : undefined), 1000);
        expect(count).toBe(1);
        throw new Error("simulated crash before commit");
      });
    }).toThrow("simulated crash before commit");
    expect(outbox.status().pending).toBe(0);
    expect(store.item(thread, "itm_s3_atomic")).not.toBeUndefined();

    // Commit both atomically: outbox gets the exact deterministic object key AND item is deleted
    store.durable(() => {
      enqueueThreadS3Deletes(store.log.db, thread, id => (id === storageId ? "bosun/" : undefined), 1000);
      store.log.db.query("DELETE FROM items WHERE thread = ?").run(thread);
    });
    expect(outbox.status().pending).toBe(1);
    const row = store.log.db.query<{ storage_id: string; object_key: string }, []>(
      "SELECT storage_id, object_key FROM s3_delete_outbox",
    ).get();
    expect(row).toEqual({
      storage_id: storageId,
      object_key: s3ObjectKey("bosun/", fileKey, blob),
    });
  });

  test("R1-H3: resumeWipe deletes s3-storage.json + temp files and unsupported state unlinks plaintext cache", () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-s3-wipe-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const paths = bosunPaths(dir);
    mkdirSync(paths.home, { recursive: true, mode: 0o700 });

    // 1. Unsupported settings state unlinks existing s3-storage.json
    const wipeAccount = `acc_${"a".repeat(26)}`;
    const storage = new DaemonUserS3Storage(paths.home, wipeAccount);
    const cfg: UserS3StorageConfig = {
      v: 1,
      storageId: generateStorageId(),
      enabled: true,
      provider: "minio",
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      bucket: "wipe-bucket",
      prefix: "bosun/",
      accessKeyId: "AKIA_WIPE_KEY",
      secretAccessKey: "SECRET_WIPE_VALUE",
      forcePathStyle: true,
      allowInsecureLocal: true,
      updatedAt: Date.now(),
    };
    const fakeSnap = (val: unknown) =>
      new Map([[USER_S3_SETTING_FIELD, { field: USER_S3_SETTING_FIELD, value: val, hlc: { wall: 1, n: 0, dev: "dev_a" } }]]) as unknown as ReturnType<AccountSettingsProjection["snapshot"]>;
    storage.applyAccountSettings(fakeSnap(cfg));
    const cacheFile = join(paths.home, "s3-storage.json");
    expect(existsSync(cacheFile)).toBe(true);
    // Future/invalid version -> state.status === "unsupported" -> MUST unlink plaintext s3-storage.json!
    storage.applyAccountSettings(fakeSnap({ ...cfg, v: 99 }));
    expect(existsSync(cacheFile)).toBe(false);
    expect(storage.activeUploadClient()).toBeUndefined();
    expect(storage.clientForStorageId(cfg.storageId)).toBeUndefined();

    // 2. resumeWipe() deletes s3-storage.json AND s3-storage.json.tmp-* on sign-out/revocation
    writeFileSync(cacheFile, JSON.stringify(cfg), { mode: 0o600 });
    const strayTmp = join(paths.home, "s3-storage.json.tmp-leftover");
    writeFileSync(strayTmp, "partial", { mode: 0o600 });
    persistWipe(paths, { account: wipeAccount, device: `dev_${"b".repeat(26)}` });
    resumeWipe(paths);
    expect(existsSync(cacheFile)).toBe(false);
    expect(existsSync(strayTmp)).toBe(false);
  });

  test("R1-M1: s3_delete_outbox preserves (storage_id, file_key, blob) when credentials absent and resolves prefix lazily", async () => {
    const fx = await fixture({ signedRelay: true, activatedAccountKey: true, deletionFixture: true });
    cleanups.push(() => fx.cleanup());
    const { store } = await fx.bosund();
    const thread = await fx.createThread("fake");
    const storageId = generateStorageId();
    const fileKey = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI";
    const blob = "enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno";

    store.log.db.query(
      "INSERT OR REPLACE INTO items (thread, item, kind, status, run, epoch, seq, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      thread, "itm_lazy_del", "user_message", "completed", null, 0, 100,
      JSON.stringify({
        item: "itm_lazy_del", kind: "user_message", status: "completed", ts: Date.now(),
        data: { text: "offline delete", attachments: [{ id: "att_1", name: "a.png", mime: "image/png", size: 10, blob, fileKey, storageId }] },
      }),
    );

    // Enqueue BEFORE credentials exist (resolvePrefix returns undefined) -> MUST NOT drop row!
    const count = enqueueThreadS3Deletes(store.log.db, thread, () => undefined, 1000);
    expect(count).toBe(1);

    const s3 = startLocalS3({ bucket: "lazy-bucket", region: "us-east-1", accessKeyId: "AKIA_LAZY", secretAccessKey: "SECRET_LAZY" });
    cleanups.push(() => s3.stop());
    const expectedKey = s3ObjectKey("later-prefix/", fileKey, blob);
    s3.objects.set(expectedKey, new Uint8Array([1, 2, 3]));

    let activeClient: UserS3Client | undefined;
    const outbox = new S3DeleteOutbox(store.log.db, (id) => (id === storageId ? activeClient : undefined));
    // Still no credentials -> remains queued (not dropped)
    expect((await outbox.drain({ force: true })).remaining).toBe(1);
    expect(s3.objects.has(expectedKey)).toBe(true);

    // Credentials arrive later -> resolves prefix lazily via client.objectKey(fileKey, blob) and deletes!
    activeClient = new UserS3Client({
      v: 1, storageId, enabled: true, provider: "minio", endpoint: s3.endpoint, region: "us-east-1",
      bucket: "lazy-bucket", prefix: "later-prefix/", accessKeyId: "AKIA_LAZY", secretAccessKey: "SECRET_LAZY",
      forcePathStyle: true, allowInsecureLocal: true, updatedAt: 2000,
    });
    const drained = await outbox.drain({ force: true });
    expect(drained.deleted).toBe(1);
    expect(drained.remaining).toBe(0);
    expect(s3.objects.has(expectedKey)).toBe(false);
  });
});
