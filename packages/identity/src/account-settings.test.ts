import { expect, test } from "bun:test";
import { canonicalBytes, xchacha20poly1305Open, xchacha20poly1305Seal } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";
import { accountKey, DeviceList, deviceSigner, keyActiveEntry, Keyring, revokeEntry, type DeviceIdentity } from "./index.ts";
import { account, ACCOUNT_KEY, ACTIVE, AT, fixtureEntries, mac, mini, phone } from "./fixture.ts";
import {
  ACCOUNT_SETTINGS_CLOCK_SKEW_MS, AccountSettingsProjection, AccountSettingsSubscription, openAccountSetting,
  readUserS3StorageSetting, stageAccountSetting, usageLimitDefaults, USER_S3_SETTING_FIELD, verifyAccountSetting,
  type AccountSettingEnvelope, type AccountSettingsJournal,
} from "./account-settings.ts";
import { sign, without } from "./wire.ts";

const field = "settings.chat.defaultRuntime";
const hlc = (author: DeviceIdentity, wall: number) => ({ wall, n: 0, dev: author.device });
const clock = (wall: number) => hlc(phone, wall);

function journal(initial?: AccountSettingEnvelope): AccountSettingsJournal {
  const frames = new Map<string, AccountSettingEnvelope>();
  if (initial) frames.set(`${initial.account}/${initial.author}/${field}`, initial);
  return {
    async update({ account, author, field }, stage) {
      const id = `${account}/${author}/${field}`;
      const frame = stage(frames.get(id));
      frames.set(id, structuredClone(frame));
      return frame;
    },
  };
}

function setup(activated = true) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const accountKeys = new Keyring(list.account);
  accountKeys.add(ACCOUNT_KEY);
  if (activated) list.append(keyActiveEntry(list, deviceSigner(phone), "k1", AT + ACTIVE));
  return { list, accountKeys };
}

function signedBody(frame: AccountSettingEnvelope, body: unknown, author: DeviceIdentity = phone, pad = false) {
  const header = { ...without(frame, "ct", "sig"), author: author.device };
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  header.nonce = b64u(nonce);
  const plaintext = canonicalBytes(body);
  const bytes = pad ? new Uint8Array(256) : plaintext;
  if (pad) bytes.set(plaintext);
  const ct = xchacha20poly1305Seal(ACCOUNT_KEY.secret, nonce, bytes, canonicalBytes(header));
  return { ...header, ct: b64u(ct), sig: b64u(sign(author.sign.seed, header, ct)) };
}

test("an opaque slot is stable within a key and all routing, ciphertext and revision are authenticated", async () => {
  const ctx = setup();
  const local = journal();
  const first = await stageAccountSetting(ctx, local, phone, field, { value: "codex", hlc: clock(AT) });
  const reset = await stageAccountSetting(ctx, journal(first), phone, field, { value: null, hlc: clock(AT + 1) });
  const sibling = await stageAccountSetting(ctx, local, phone, "settings.chat.defaultReplyTarget", { value: "thread", hlc: clock(AT) });
  expect(first.slot).toBe("slt_tvm4dcqydsagaxpcviw2a4ub3g");
  expect(reset.slot).toBe(first.slot);
  expect(sibling.slot).not.toBe(first.slot);
  const resetBody = { field, value: null, hlc: clock(AT + 1) };
  const resetPlaintext = xchacha20poly1305Open(
    ACCOUNT_KEY.secret, fromB64u(reset.nonce), fromB64u(reset.ct), canonicalBytes(without(reset, "ct", "sig")),
  );
  expect(resetPlaintext).toEqual(canonicalBytes(resetBody));
  expect(verifyAccountSetting(ctx.list, JSON.stringify(first))).toEqual(first);
  expect(reset.rev).toBe(2);
  expect(JSON.stringify(first)).not.toContain(field);
  expect(JSON.stringify(first)).not.toContain("codex");
  expect(openAccountSetting(ctx, reset).setting).toEqual({ field, value: null, hlc: clock(AT + 1) });
  expect(() => verifyAccountSetting(ctx.list, { ...first, rev: 2 })).toThrow(expect.objectContaining({ code: "bad_signature" }));
  expect(() => verifyAccountSetting(ctx.list, { ...first, slot: sibling.slot })).toThrow(expect.objectContaining({ code: "bad_signature" }));
  expect(() => verifyAccountSetting(ctx.list, { ...first, ct: reset.ct })).toThrow(expect.objectContaining({ code: "bad_signature" }));
  expect(() => verifyAccountSetting(ctx.list, { ...first, extra: true })).toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => verifyAccountSetting(ctx.list, { ...first, key: "k2" })).toThrow(expect.objectContaining({ code: "unknown_key" }));
  const wrongKeys = new Keyring(ctx.list.account);
  wrongKeys.add({ ...ACCOUNT_KEY, secret: new Uint8Array(32) });
  expect(() => openAccountSetting({ ...ctx, accountKeys: wrongKeys }, first)).toThrow(expect.objectContaining({ code: "key_conflict" }));
});

test("only an active client may write, and signed unsafe or mismatched bodies cannot affect settings", async () => {
  const ctx = setup();
  const projection = new AccountSettingsProjection(ctx, () => AT);
  const frame = await stageAccountSetting(ctx, journal(), phone, field, { value: "codex", hlc: clock(AT) });
  await expect(stageAccountSetting(ctx, journal(), mini, field, { value: "codex", hlc: hlc(mini, AT) }))
    .rejects.toMatchObject({ code: "not_client" });
  expect(() => projection.receive(signedBody(frame, { field, value: "codex", hlc: hlc(mini, AT) }, mini)))
    .toThrow(expect.objectContaining({ code: "not_client" }));
  for (const unknown of ["settings.approval.mode", "settings.notification.enabled", "settings.window.title"]) {
    const unsafe = signedBody(frame, { field: unknown, value: "codex", hlc: clock(AT) });
    expect(() => projection.receive(unsafe)).toThrow(expect.objectContaining({ code: "unknown_setting" }));
  }
  expect(() => projection.receive(signedBody(frame, { field, value: "codex", hlc: hlc(mac, AT) })))
    .toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => projection.receive(signedBody(frame, { field: "settings.chat.defaultReplyTarget", value: "thread", hlc: clock(AT) })))
    .toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => projection.receive(signedBody(frame, { field, value: "arbitrary-runtime", hlc: clock(AT) })))
    .toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => projection.receive(signedBody(frame, { field, value: "codex", hlc: clock(AT) }, phone, true)))
    .toThrow(expect.objectContaining({ code: "invalid" }));
  expect(projection.snapshot().size).toBe(0);
});

test("reordered and duplicate frames keep the latest reset and conflicts leave it intact", async () => {
  const ctx = setup();
  const local = journal();
  const first = await stageAccountSetting(ctx, local, phone, field, { value: "codex", hlc: clock(AT) });
  const reset = await stageAccountSetting(ctx, local, phone, field, { value: null, hlc: clock(AT + 1) });
  const conflict = await stageAccountSetting(ctx, journal(first), phone, field, { value: "claude", hlc: clock(AT + 2) });
  const olderOther = await stageAccountSetting(ctx, journal(), mac, field, { value: "dsh", hlc: hlc(mac, AT) });
  const projection = new AccountSettingsProjection(ctx, () => AT);
  expect(projection.receive(reset)).toBe("accepted");
  expect(projection.receive(first)).toBe("stale");
  expect(projection.receive(structuredClone(reset))).toBe("duplicate");
  expect(() => projection.receive(conflict)).toThrow(expect.objectContaining({ code: "revision_conflict" }));
  projection.receive(olderOther);
  expect(projection.snapshot().get(field)).toEqual({ field, value: null, hlc: clock(AT + 1) });
});

test("a far-future update is deferred without masking a currently eligible setting", async () => {
  const ctx = setup();
  const local = journal();
  let now = AT;
  const first = await stageAccountSetting(ctx, local, phone, field, { value: null, hlc: clock(AT + 1) });
  const older = await stageAccountSetting(ctx, journal(), mac, field, { value: "codex", hlc: hlc(mac, AT) });
  const future = await stageAccountSetting(ctx, local, phone, field, { value: "dsh", hlc: clock(AT + ACCOUNT_SETTINGS_CLOCK_SKEW_MS + 1) });
  for (const frames of [[first, future, older], [future, first, older]]) {
    now = AT;
    const projection = new AccountSettingsProjection(ctx, () => now);
    for (const frame of frames) projection.receive(frame);
    expect(projection.snapshot().get(field)?.value).toBeNull();
    now += 1;
    expect(projection.snapshot().get(field)?.value).toBe("dsh");
  }
});

test("rotation re-seals pending values and resets without advancing their clocks", async () => {
  const ctx = setup();
  const local = journal();
  const reset = await stageAccountSetting(ctx, local, phone, field, { value: null, hlc: clock(AT + 1) });
  const oldOther = await stageAccountSetting(ctx, journal(), mac, field, { value: "dsh", hlc: hlc(mac, AT) });
  ctx.list.append(revokeEntry(ctx.list, deviceSigner(phone), mini.device, AT + 2));
  await expect(stageAccountSetting(ctx, local, phone, field)).rejects.toMatchObject({ code: "rotation_pending" });
  const next = accountKey({ list: ctx.list, author: phone, at: AT + 3 });
  ctx.list.append(next.entry);
  await expect(stageAccountSetting(ctx, local, phone, field)).rejects.toMatchObject({ code: "rotation_pending" });
  ctx.accountKeys.add(next.material);
  await expect(stageAccountSetting(ctx, local, phone, field)).rejects.toMatchObject({ code: "rotation_pending" });

  ctx.list.append(keyActiveEntry(ctx.list, deviceSigner(phone), "k2", AT + 4));
  await expect(stageAccountSetting({ ...ctx, accountKeys: new Keyring(ctx.list.account) }, local, phone, field))
    .rejects.toMatchObject({ code: "missing_key" });

  const newEdit = await stageAccountSetting(ctx, journal(reset), phone, field, { value: "claude", hlc: clock(AT + 3) });
  expect(newEdit).toMatchObject({ key: "k2", rev: 1 });
  const rotated = await stageAccountSetting(ctx, local, phone, field);
  expect(rotated).toMatchObject({ key: "k2", rev: 1 });
  expect(rotated.slot).not.toBe(reset.slot);
  expect(openAccountSetting(ctx, rotated).setting).toEqual(openAccountSetting(ctx, reset).setting);
  expect(await stageAccountSetting(ctx, local, phone, field)).toEqual(rotated);
  await expect(stageAccountSetting(ctx, local, phone, field, { value: "claude", hlc: clock(AT) }))
    .rejects.toMatchObject({ code: "stale" });

  const latestOnly = new Keyring(ctx.list.account);
  latestOnly.add(next.material);
  const lateJoiner = new AccountSettingsProjection({ ...ctx, accountKeys: latestOnly }, () => AT + 3);
  expect(() => lateJoiner.receive(reset)).toThrow(expect.objectContaining({ code: "missing_key" }));
  lateJoiner.receive(rotated);
  expect(lateJoiner.snapshot().get(field)?.value).toBeNull();

  for (const order of [[reset, rotated, oldOther], [oldOther, rotated, reset]]) {
    const projection = new AccountSettingsProjection(ctx, () => AT + 3);
    for (const frame of order) projection.receive(frame);
    expect(projection.snapshot().get(field)?.value).toBeNull();
  }
});

test("revocation drops cached and unseen writes from that author", async () => {
  const ctx = setup();
  const local = journal();
  const old = await stageAccountSetting(ctx, journal(), mac, field, { value: "codex", hlc: hlc(mac, AT) });
  const reset = await stageAccountSetting(ctx, local, phone, field, { value: null, hlc: clock(AT + 1) });
  const pending = await stageAccountSetting(ctx, local, phone, field, { value: "dsh", hlc: clock(AT + 2) });
  const projection = new AccountSettingsProjection(ctx, () => AT);
  projection.receive(old);
  projection.receive(reset);
  expect(projection.snapshot().get(field)?.value).toBeNull();
  ctx.list.append(revokeEntry(ctx.list, deviceSigner(mac), phone.device, AT + 3));
  expect(() => projection.receive(pending)).toThrow(expect.objectContaining({ code: "revoked_device" }));
  const fresh = new AccountSettingsProjection(ctx, () => AT);
  fresh.receive(old);
  expect(projection.snapshot()).toEqual(fresh.snapshot());
  expect(projection.snapshot().get(field)?.value).toBe("codex");
});


test("an initial key commitment does not authorize publication without activation", async () => {
  const ctx = setup(false);
  await expect(stageAccountSetting(ctx, journal(), phone, field, { value: null, hlc: clock(AT) }))
    .rejects.toMatchObject({ code: "rotation_pending" });
});


test("the highest signed revision supplies the author row for live delivery and fresh catch-up", async () => {
  const ctx = setup();
  const local = journal();
  const first = await stageAccountSetting(ctx, local, phone, field, { value: "codex", hlc: clock(AT) });
  const replacement = signedBody({ ...first, rev: 2 }, { field, value: null, hlc: clock(AT - 1) });
  for (const frames of [[first, replacement], [replacement, first], [replacement]]) {
    const projection = new AccountSettingsProjection(ctx, () => AT);
    for (const frame of frames) projection.receive(frame);
    expect(projection.snapshot().get(field)).toEqual({ field, value: null, hlc: clock(AT - 1) });
  }
});

test("D3 waits for catch-up and resolves invalid signed winners before interpreting defaults", async () => {
  const ctx = setup();
  const mode = "settings.chat.usageLimit.onLimit";
  const child = "settings.chat.usageLimit.subtasks";
  const local = journal();
  const auto = await stageAccountSetting(ctx, local, phone, mode, { value: "auto", hlc: clock(AT) });
  const on = await stageAccountSetting(ctx, local, phone, child, { value: "on", hlc: clock(AT) });
  const invalidChild = signedBody({ ...on, rev: 2 }, { field: child, value: {}, hlc: clock(AT + 1) });
  const requests: (string | undefined)[] = [];
  const sync = new AccountSettingsSubscription(ctx, after => { requests.push(after); return true; }, () => AT);
  sync.receive({ ...auto });
  sync.receive({ ...on });
  sync.receive({ t: "accts_end", account: ctx.list.account, count: 2, more: true, next: "AAAAAAAAAAI" });
  expect(requests).toEqual([undefined, "AAAAAAAAAAI"]);
  expect(sync.snapshot()).toBeUndefined();
  sync.receive({ ...invalidChild, sig: on.sig });
  sync.receive({ t: "accts_end", account: ctx.list.account, count: 0, more: false, next: "AAAAAAAAAAI" });
  expect(usageLimitDefaults(sync.snapshot()!, true)).toBe(true);
  sync.receive({ ...invalidChild });
  expect(usageLimitDefaults(sync.snapshot()!, true)).toBe(false);
  expect(usageLimitDefaults(sync.snapshot()!, false)).toBe(true);
  const invalidMode = signedBody({ ...auto, rev: 2 }, { field: mode, value: "future", hlc: clock(AT + 2) });
  sync.receive({ ...invalidMode });
  expect(usageLimitDefaults(sync.snapshot()!, false)).toBe(false);
  expect(() => stageAccountSetting(ctx, local, phone, mode, { value: "future", hlc: clock(AT + 2) })).toThrow();
});

test("permission defaults are signed account settings and only accept canonical modes", async () => {
  const ctx = setup();
  const field = "settings.chat.defaultPermissionMode";
  const local = journal();
  const projection = new AccountSettingsProjection(ctx, () => AT);
  const change = await stageAccountSetting(ctx, local, phone, field, { value: "auto_edit", hlc: clock(AT) });
  projection.receive(change);
  expect(projection.snapshot().get(field)?.value).toBe("auto_edit");
  expect(() => stageAccountSetting(ctx, local, phone, field, { value: "auto", hlc: clock(AT) })).toThrow();
  const reset = await stageAccountSetting(ctx, local, phone, field, { value: null, hlc: clock(AT + 1) });
  projection.receive(reset);
  expect(projection.snapshot().get(field)?.value).toBeNull();
});

test("settings.storage.s3 encrypts user S3 config opaquely, matches protocol vector, and handles unknown fields and newer versions", async () => {
  const ctx = setup();
  const local = journal();
  const config = {
    v: 1 as const,
    storageId: "stg_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    enabled: true,
    provider: "r2" as const,
    endpoint: "https://account.r2.cloudflarestorage.com",
    region: "auto",
    bucket: "bosun-private-blobs",
    prefix: "bosun/prod/",
    accessKeyId: "AKIA_TEST_ACCESS_KEY",
    secretAccessKey: "SUPER_SECRET_KEY_VALUE_NEVER_PLAINTEXT",
    forcePathStyle: true,
    allowInsecureLocal: false,
    updatedAt: AT,
    keyRotatedAt: AT,
  };
  const frame = await stageAccountSetting(ctx, local, phone, USER_S3_SETTING_FIELD, { value: config, hlc: clock(AT) });
  // Deterministic slot vector under fixture ACCOUNT_KEY (k1)
  expect(frame.slot).toBe("slt_6h742qwy5crk3qabjzraszr5eo");
  // Wire envelope must never leak field name, bucket, endpoint, or credentials
  const wire = JSON.stringify(frame);
  for (const secret of [USER_S3_SETTING_FIELD, config.bucket, config.endpoint, config.accessKeyId, config.secretAccessKey, config.storageId]) {
    expect(wire).not.toContain(secret);
  }
  // Machines cannot author settings.storage.s3
  await expect(stageAccountSetting(ctx, journal(), mini, USER_S3_SETTING_FIELD, { value: config, hlc: hlc(mini, AT) }))
    .rejects.toMatchObject({ code: "not_client" });
  // Writers reject unknown fields and unsafe metadata endpoints
  expect(() => stageAccountSetting(ctx, journal(), phone, USER_S3_SETTING_FIELD, {
    value: { ...config, extraField: "nope" } as never, hlc: clock(AT + 1),
  })).toThrow();
  expect(() => stageAccountSetting(ctx, journal(), phone, USER_S3_SETTING_FIELD, {
    value: { ...config, endpoint: "http://169.254.169.254", allowInsecureLocal: true }, hlc: clock(AT + 1),
  })).toThrow(expect.objectContaining({ code: "metadata_blocked" }));

  // Active projection reads valid v1 config
  const projection = new AccountSettingsProjection(ctx, () => AT + 10);
  projection.receive(frame);
  expect(readUserS3StorageSetting(projection.snapshot())).toEqual({ status: "configured", config });

  // Reader ignores additive unknown fields in v1 objects (forward compatibility)
  const v1Extended = signedBody({ ...frame, rev: 2 }, {
    field: USER_S3_SETTING_FIELD,
    value: { ...config, additiveFutureFlag: true },
    hlc: clock(AT + 1),
  });
  projection.receive(v1Extended);
  expect(readUserS3StorageSetting(projection.snapshot())).toEqual({ status: "configured", config });

  // Newer schema version shadows older config as unsupported without crashing
  const v2Future = signedBody({ ...frame, rev: 3 }, {
    field: USER_S3_SETTING_FIELD,
    value: { v: 2, storageId: "stg_future", provider: "gcs" },
    hlc: clock(AT + 2),
  });
  projection.receive(v2Future);
  expect(readUserS3StorageSetting(projection.snapshot())).toEqual({ status: "unsupported" });

  // Null reset tombstone clears config cleanly
  const cleared = await stageAccountSetting(ctx, local, phone, USER_S3_SETTING_FIELD, { value: null, hlc: clock(AT + 3) });
  const resetProjection = new AccountSettingsProjection(ctx, () => AT + 10);
  resetProjection.receive(frame);
  resetProjection.receive(cleared);
  expect(readUserS3StorageSetting(resetProjection.snapshot())).toEqual({ status: "none" });
});

test("the default runtime setting never names the Antigravity CLI", () => {
  const ctx = setup();
  expect(() => stageAccountSetting(ctx, journal(), phone, field, { value: "agy", hlc: clock(AT) }))
    .toThrow(expect.objectContaining({ message: "unsupported account setting value" }));
  expect(() => stageAccountSetting(ctx, journal(), phone, field, { value: "dsh", hlc: clock(AT) })).not.toThrow();
});
