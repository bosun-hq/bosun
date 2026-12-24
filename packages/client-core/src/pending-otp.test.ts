import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import {
  clearActiveOtpRetryCooldown,
  clearActivePendingOtp,
  clearAllOtpRetryCooldowns,
  clearAllPendingOtp,
  clearOtpRetryCooldown,
  createPendingOtpRecord,
  isPendingOtpExpired,
  loadOtpRetryCooldown,
  loadPendingOtp,
  normalizePendingOtpEmail,
  normalizePendingOtpRelayUrl,
  OTP_EXPIRY_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_RETRY_COOLDOWN_STORAGE_KEY,
  PENDING_OTP_STORAGE_KEY,
  remainingCooldownSeconds,
  remainingExpirySeconds,
  remainingRetryCooldownSeconds,
  retirePendingOtp,
  saveOtpRetryCooldown,
  savePendingOtp,
  subscribePendingOtpCrossTab,
  updatePendingOtpCooldown,
  type PendingOtpRecord,
  type StorageEventTargetLike,
} from "./pending-otp.ts";
import { AccountHttpError, WebAccountClient } from "./web-account.ts";

class MockStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

class MockEventTarget implements StorageEventTargetLike {
  private readonly listeners = new Set<(event: StorageEvent) => void>();
  addEventListener(_type: "storage", listener: (event: StorageEvent) => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: "storage", listener: (event: StorageEvent) => void): void {
    this.listeners.delete(listener);
  }
  dispatch(key: string | null, newValue: string | null = null): void {
    const event = { key, newValue } as StorageEvent;
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

describe("pending-otp persistence & countdown helpers", () => {
  test("normalizes emails and relay URLs consistently across wss/https and /ws suffixes", () => {
    expect(normalizePendingOtpEmail("  Alice@Example.COM ")).toBe("alice@example.com");
    expect(normalizePendingOtpRelayUrl("wss://relay.bosun.sh")).toBe("https://relay.bosun.sh");
    expect(normalizePendingOtpRelayUrl("wss://relay.bosun.sh/")).toBe("https://relay.bosun.sh");
    expect(normalizePendingOtpRelayUrl("wss://relay.bosun.sh/ws")).toBe("https://relay.bosun.sh");
    expect(normalizePendingOtpRelayUrl("https://RELAY.BOSUN.SH/")).toBe("https://relay.bosun.sh");
    expect(normalizePendingOtpRelayUrl("relay.bosun.sh")).toBe("https://relay.bosun.sh");
    expect(normalizePendingOtpRelayUrl("ws://127.0.0.1:8787/ws")).toBe("http://127.0.0.1:8787");
    expect(normalizePendingOtpRelayUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  });

  test("tracks timestamp-based countdown accurately across backgrounding/reload and expires at TTL", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    const record = createPendingOtpRecord({
      email: "  User@Bosun.Test ",
      relayUrl: "wss://relay.bosun.sh/ws",
      now: t0,
    });

    expect(record).toEqual({
      v: 1,
      email: "user@bosun.test",
      relayUrl: "https://relay.bosun.sh",
      sentAtMs: t0,
      cooldownUntilMs: t0 + OTP_RESEND_COOLDOWN_MS,
      expiresAtMs: t0 + OTP_EXPIRY_TTL_MS,
    });
    expect(remainingCooldownSeconds(record, t0)).toBe(60);
    expect(remainingExpirySeconds(record, t0)).toBe(300);
    expect(isPendingOtpExpired(record, t0)).toBe(false);

    savePendingOtp(record, storage);

    // Reload 27.2s later (e.g. after mobile Safari background suspension) using relay URL without /ws.
    const tReload = t0 + 27_200;
    const restored = loadPendingOtp({ relayUrl: "wss://relay.bosun.sh", now: tReload, storage });
    expect(restored).toEqual(record);
    expect(remainingCooldownSeconds(restored!, tReload)).toBe(33);
    expect(remainingExpirySeconds(restored!, tReload)).toBe(273);

    // Different relay URL must not match.
    expect(loadPendingOtp({ relayUrl: "wss://other.bosun.sh", now: tReload, storage })).toBeNull();

    // Update cooldown from server 429 Retry-After without shifting sentAtMs or expiresAtMs.
    const synced = updatePendingOtpCooldown(restored!, 19, t0 + 41_000);
    expect(synced.sentAtMs).toBe(t0);
    expect(synced.expiresAtMs).toBe(t0 + OTP_EXPIRY_TTL_MS);
    expect(synced.cooldownUntilMs).toBe(t0 + 60_000);
    expect(remainingCooldownSeconds(synced, t0 + 41_000)).toBe(19);
    expect(remainingCooldownSeconds(synced, t0 + 60_000)).toBe(0);

    // At exact expiry TTL, record is expired and auto-cleared from storage.
    expect(isPendingOtpExpired(record, t0 + OTP_EXPIRY_TTL_MS - 1)).toBe(false);
    expect(isPendingOtpExpired(record, t0 + OTP_EXPIRY_TTL_MS)).toBe(true);
    expect(remainingExpirySeconds(record, t0 + OTP_EXPIRY_TTL_MS)).toBe(0);
    expect(loadPendingOtp({ relayUrl: "wss://relay.bosun.sh", now: t0 + OTP_EXPIRY_TTL_MS, storage })).toBeNull();
    expect(storage.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();
  });

  test("changing email away clears active step on reload, while switching back restores real countdown", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    const relay = "wss://relay.bosun.sh";

    const alice = createPendingOtpRecord({ email: "alice@example.test", relayUrl: relay, now: t0 });
    savePendingOtp(alice, storage);

    // User clicks "更换邮箱" -> clears activeEmail but retains per-email cooldown until TTL.
    clearActivePendingOtp(storage);
    expect(loadPendingOtp({ relayUrl: relay, now: t0 + 10_000, storage })).toBeNull();

    // User sends OTP to a second email.
    const bob = createPendingOtpRecord({ email: "bob@example.test", relayUrl: relay, now: t0 + 15_000 });
    savePendingOtp(bob, storage);
    expect(loadPendingOtp({ relayUrl: relay, now: t0 + 20_000, storage })?.email).toBe("bob@example.test");

    // User switches back to Alice -> lookup by normalized email restores Alice's real remaining countdown!
    const restoredAlice = loadPendingOtp({
      relayUrl: "https://relay.bosun.sh/",
      email: "  ALICE@Example.Test ",
      now: t0 + 35_000,
      storage,
    });
    expect(restoredAlice).toEqual(alice);
    expect(remainingCooldownSeconds(restoredAlice!, t0 + 35_000)).toBe(25);
    expect(remainingExpirySeconds(restoredAlice!, t0 + 35_000)).toBe(265);

    // Re-activating Alice persists her as activeEmail without resetting her cooldown timer.
    savePendingOtp(restoredAlice!, storage, t0 + 35_000);
    const activeAfterSwitch = loadPendingOtp({ relayUrl: relay, now: t0 + 40_000, storage });
    expect(activeAfterSwitch?.email).toBe("alice@example.test");
    expect(remainingCooldownSeconds(activeAfterSwitch!, t0 + 40_000)).toBe(20);
  });

  test("bounds per-email map to at most 5 entries and evicts the oldest entry", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    const relay = "wss://relay.bosun.sh";

    for (let i = 1; i <= 6; i++) {
      savePendingOtp(
        createPendingOtpRecord({ email: `u${i}@example.test`, relayUrl: relay, now: t0 + i * 1_000 }),
        storage,
      );
    }

    const raw = JSON.parse(storage.getItem(PENDING_OTP_STORAGE_KEY)!) as {
      activeEmail: string;
      byEmail: Record<string, PendingOtpRecord>;
    };
    expect(raw.activeEmail).toBe("u6@example.test");
    expect(Object.keys(raw.byEmail).sort()).toEqual([
      "u2@example.test",
      "u3@example.test",
      "u4@example.test",
      "u5@example.test",
      "u6@example.test",
    ]);
    expect(loadPendingOtp({ email: "u1@example.test", relayUrl: relay, now: t0 + 10_000, storage })).toBeNull();
    expect(loadPendingOtp({ email: "u2@example.test", relayUrl: relay, now: t0 + 10_000, storage })?.email).toBe("u2@example.test");
  });

  test("clearAllPendingOtp wipes all records on login or sign-out", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    savePendingOtp(createPendingOtpRecord({ email: "a@example.test", relayUrl: "wss://relay.bosun.sh", now: t0 }), storage);
    savePendingOtp(createPendingOtpRecord({ email: "b@example.test", relayUrl: "wss://relay.bosun.sh", now: t0 + 5_000 }), storage);

    clearAllPendingOtp(storage);
    expect(storage.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();
    expect(loadPendingOtp({ relayUrl: "wss://relay.bosun.sh", now: t0 + 6_000, storage })).toBeNull();
    expect(loadPendingOtp({ email: "a@example.test", relayUrl: "wss://relay.bosun.sh", now: t0 + 6_000, storage })).toBeNull();
  });

  test("NEVER persists OTP codes or digits and auto-clears corrupt storage", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    const base = createPendingOtpRecord({ email: "sec@example.test", relayUrl: "wss://relay.bosun.sh", now: t0 });
    const smuggled = {
      ...base,
      otp: "123456",
      code: "654321",
      digits: ["1", "2", "3", "4", "5", "6"],
    } as PendingOtpRecord;

    savePendingOtp(smuggled, storage);
    const rawText = storage.getItem(PENDING_OTP_STORAGE_KEY)!;
    expect(rawText).not.toContain("123456");
    expect(rawText).not.toContain("654321");
    expect(rawText).not.toContain('"otp"');
    expect(rawText).not.toContain('"code"');
    expect(rawText).not.toContain('"digits"');

    // Even if raw storage was tampered with extra fields, loadPendingOtp strips them and rewrites cleanly.
    storage.setItem(
      PENDING_OTP_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        activeEmail: "sec@example.test",
        byEmail: { "sec@example.test": { ...base, otp: "999888" } },
      }),
    );
    const loaded = loadPendingOtp({ relayUrl: "wss://relay.bosun.sh", now: t0 + 1_000, storage });
    expect(loaded).toEqual(base);
    expect(Object.keys(loaded!).sort()).toEqual(["cooldownUntilMs", "email", "expiresAtMs", "relayUrl", "sentAtMs", "v"]);
    expect(storage.getItem(PENDING_OTP_STORAGE_KEY)!).not.toContain("999888");

    // Corrupt JSON is wiped automatically.
    storage.setItem(PENDING_OTP_STORAGE_KEY, "{not valid json");
    expect(loadPendingOtp({ relayUrl: "wss://relay.bosun.sh", now: t0 + 1_000, storage })).toBeNull();
    expect(storage.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();
  });

  test("falls back gracefully to in-memory storage when Storage throws SecurityError or QuotaExceededError", () => {
    const t0 = 1_750_000_000_000;
    const relay = "wss://relay.bosun.sh";

    const securityThrowingStorage: Storage = {
      length: 0,
      clear() { throw new Error("SecurityError"); },
      getItem() { throw new Error("SecurityError"); },
      key() { throw new Error("SecurityError"); },
      removeItem() { throw new Error("SecurityError"); },
      setItem() { throw new Error("SecurityError"); },
    };

    const rec = createPendingOtpRecord({ email: "private@example.test", relayUrl: relay, now: t0 });
    expect(() => savePendingOtp(rec, securityThrowingStorage)).not.toThrow();
    expect(loadPendingOtp({ relayUrl: relay, now: t0 + 5_000, storage: securityThrowingStorage })).toEqual(rec);
    expect(() => clearActivePendingOtp(securityThrowingStorage)).not.toThrow();
    expect(loadPendingOtp({ relayUrl: relay, now: t0 + 6_000, storage: securityThrowingStorage })).toBeNull();
    expect(loadPendingOtp({ email: "private@example.test", relayUrl: relay, now: t0 + 6_000, storage: securityThrowingStorage })).toEqual(rec);
    expect(() => clearAllPendingOtp(securityThrowingStorage)).not.toThrow();
    expect(loadPendingOtp({ email: "private@example.test", relayUrl: relay, now: t0 + 7_000, storage: securityThrowingStorage })).toBeNull();

    // QuotaExceededError on setItem while getItem still returns null.
    const quotaStorage: Storage = {
      length: 0,
      clear() {},
      getItem() { return null; },
      key() { return null; },
      removeItem() {},
      setItem() { throw new Error("QuotaExceededError"); },
    };
    expect(() => savePendingOtp(rec, quotaStorage)).not.toThrow();
    expect(loadPendingOtp({ relayUrl: relay, now: t0 + 2_000, storage: quotaStorage })).toEqual(rec);
    clearAllPendingOtp(quotaStorage);
    expect(loadPendingOtp({ relayUrl: relay, now: t0 + 3_000, storage: quotaStorage })).toBeNull();
  });

  test("falls back from throwing global localStorage -> sessionStorage -> in-memory", () => {
    const t0 = 1_750_000_000_000;
    const relay = "wss://relay.bosun.sh";
    const rec = createPendingOtpRecord({ email: "fallback@example.test", relayUrl: relay, now: t0 });
    const g = globalThis as Record<string, unknown>;
    const prevLocalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const prevSessionDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

    try {
      const mockSession = new MockStorage();
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() { throw new Error("SecurityError"); },
      });
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: mockSession,
      });

      savePendingOtp(rec);
      expect(mockSession.getItem(PENDING_OTP_STORAGE_KEY)).not.toBeNull();
      expect(loadPendingOtp({ relayUrl: relay, now: t0 + 1_000 })).toEqual(rec);
      clearAllPendingOtp();
      expect(mockSession.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();

      // Now make sessionStorage throw too -> falls back to in-memory without throwing.
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        get() { throw new Error("SecurityError"); },
      });
      expect(() => savePendingOtp(rec)).not.toThrow();
      expect(loadPendingOtp({ relayUrl: relay, now: t0 + 2_000 })).toEqual(rec);
      clearAllPendingOtp();
      expect(loadPendingOtp({ relayUrl: relay, now: t0 + 3_000 })).toBeNull();
    } finally {
      if (prevLocalDesc) Object.defineProperty(globalThis, "localStorage", prevLocalDesc);
      else delete g.localStorage;
      if (prevSessionDesc) Object.defineProperty(globalThis, "sessionStorage", prevSessionDesc);
      else delete g.sessionStorage;
    }
  });

  test("subscribePendingOtpCrossTab syncs updates/clears across tabs and ignores unrelated keys", () => {
    const storage = new MockStorage();
    const target = new MockEventTarget();
    let now = 1_750_000_000_000;
    const relay = "wss://relay.bosun.sh";
    const observed: Array<PendingOtpRecord | null> = [];

    const unsubscribe = subscribePendingOtpCrossTab(
      rec => observed.push(rec),
      { relayUrl: relay, now: () => now, storage, target },
    );
    expect(target.listenerCount).toBe(1);

    // Unrelated storage key must be ignored.
    target.dispatch("unrelated.key", "123");
    expect(observed).toHaveLength(0);

    // Another tab writes a pending OTP record.
    const rec = createPendingOtpRecord({ email: "sync@example.test", relayUrl: relay, now });
    savePendingOtp(rec, storage);
    target.dispatch(PENDING_OTP_STORAGE_KEY, storage.getItem(PENDING_OTP_STORAGE_KEY));
    expect(observed).toEqual([rec]);

    // Another tab clears pending OTP after sign-in.
    clearAllPendingOtp(storage);
    target.dispatch(PENDING_OTP_STORAGE_KEY, null);
    expect(observed).toEqual([rec, null]);

    // localStorage.clear() (key === null) also notifies listener.
    savePendingOtp(rec, storage);
    target.dispatch(null, null);
    expect(observed).toEqual([rec, null, rec]);

    // Unsubscribe stops further callbacks (idempotent).
    unsubscribe();
    unsubscribe();
    expect(target.listenerCount).toBe(0);
    clearAllPendingOtp(storage);
    target.dispatch(PENDING_OTP_STORAGE_KEY, null);
    expect(observed).toHaveLength(3);
  });
});

describe("AccountHttpError & WebAccountClient Retry-After parsing", () => {
  test("parses Retry-After header and JSON retryAfter fallback while preserving ProtocolError compatibility", async () => {
    // 1. 429 with Retry-After header
    const clientHeader = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async () =>
        Response.json(
          { error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 30 },
          { status: 429, headers: { "Retry-After": "45" } },
        ),
    });
    let caught: unknown;
    try {
      await clientHeader.sendEmailOtp("user@example.test");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AccountHttpError);
    expect(caught).toBeInstanceOf(ProtocolError);
    const httpErr = caught as AccountHttpError;
    expect(httpErr.code).toBe("rate_limit");
    expect(httpErr.status).toBe(429);
    expect(httpErr.retryAfterSeconds).toBe(45);

    // 2. 429 without Retry-After header (e.g. cross-origin response) falls back to JSON retryAfter
    const clientJson = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async () =>
        Response.json(
          { error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 37 },
          { status: 429 },
        ),
    });
    let caughtJson: unknown;
    try {
      await clientJson.sendEmailOtp("user@example.test");
    } catch (err) {
      caughtJson = err;
    }
    expect(caughtJson).toBeInstanceOf(AccountHttpError);
    expect((caughtJson as AccountHttpError).code).toBe("rate_limit");
    expect((caughtJson as AccountHttpError).status).toBe(429);
    expect((caughtJson as AccountHttpError).retryAfterSeconds).toBe(37);

    // 3. Retry-After: 0 clamps sensibly to >= 1
    const clientZero = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async () =>
        new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "0" } }),
    });
    let caughtZero: unknown;
    try {
      await clientZero.sendEmailOtp("user@example.test");
    } catch (err) {
      caughtZero = err;
    }
    expect((caughtZero as AccountHttpError).code).toBe("rate_limit");
    expect((caughtZero as AccountHttpError).status).toBe(429);
    expect((caughtZero as AccountHttpError).retryAfterSeconds).toBe(1);

    // 4. Non-429 error keeps code = "http_error" and exposes HTTP status
    const client503 = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async () =>
        Response.json({ message: "Email sign-in unavailable" }, { status: 503 }),
    });
    let caught503: unknown;
    try {
      await client503.sendEmailOtp("user@example.test");
    } catch (err) {
      caught503 = err;
    }
    expect(caught503).toBeInstanceOf(AccountHttpError);
    expect(caught503).toBeInstanceOf(ProtocolError);
    expect((caught503 as AccountHttpError).code).toBe("http_error");
    expect((caught503 as AccountHttpError).status).toBe(503);
    expect((caught503 as AccountHttpError).message).toBe("Email sign-in unavailable");
    expect((caught503 as AccountHttpError).retryAfterSeconds).toBeUndefined();
  });

  test("retirePendingOtp removes only the verified identity/relay entry while preserving other identities", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    const relayA = "wss://relay.bosun.sh";
    const relayB = "wss://other.bosun.sh";
    const alice = createPendingOtpRecord({ email: "alice@example.test", relayUrl: relayA, now: t0 });
    const bob = createPendingOtpRecord({ email: "bob@example.test", relayUrl: relayA, now: t0 + 1_000 });
    savePendingOtp(bob, storage, t0 + 1_000);
    savePendingOtp(alice, storage, t0 + 2_000);

    // Wrong relay must NOT retire Alice's record.
    retirePendingOtp({ email: "alice@example.test", relayUrl: relayB, storage, now: t0 + 3_000 });
    expect(loadPendingOtp({ relayUrl: relayA, now: t0 + 3_000, storage })?.email).toBe("alice@example.test");

    // Matching identity + relay retires Alice (both activeEmail and byEmail) while keeping Bob intact.
    retirePendingOtp({ email: "ALICE@example.test", relayUrl: relayA, storage, now: t0 + 4_000 });
    expect(loadPendingOtp({ relayUrl: relayA, now: t0 + 4_000, storage })).toBeNull();
    expect(loadPendingOtp({ email: "alice@example.test", relayUrl: relayA, now: t0 + 4_000, storage })).toBeNull();
    expect(loadPendingOtp({ email: "bob@example.test", relayUrl: relayA, now: t0 + 4_000, storage })?.email).toBe(
      "bob@example.test",
    );

    // Retiring the last remaining entry removes the storage key completely.
    retirePendingOtp({ email: "bob@example.test", relayUrl: relayA, storage, now: t0 + 5_000 });
    expect(storage.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();
  });

  test("persists short-lived scoped 429 retry cooldown separately from pending OTP without secrets", () => {
    const storage = new MockStorage();
    const t0 = 1_750_000_000_000;
    const relay = "wss://relay.bosun.sh/ws";

    const saved = saveOtpRetryCooldown({
      email: "  Alice@Example.Test ",
      relayUrl: relay,
      cooldownSeconds: 42,
      now: t0,
      storage,
    });
    expect(saved).toEqual({
      v: 1,
      email: "alice@example.test",
      relayUrl: "https://relay.bosun.sh",
      cooldownUntilMs: t0 + 42_000,
    });
    // Must NEVER fabricate a pending OTP entry.
    expect(storage.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();
    expect(loadPendingOtp({ relayUrl: relay, now: t0, storage })).toBeNull();

    // Restores across reload with exact remaining seconds and relay scoping.
    const restored = loadOtpRetryCooldown({ relayUrl: "https://relay.bosun.sh/", now: t0 + 12_200, storage });
    expect(restored).toEqual(saved);
    expect(remainingRetryCooldownSeconds(restored!, t0 + 12_200)).toBe(30);
    expect(loadOtpRetryCooldown({ relayUrl: "wss://other.bosun.sh", now: t0 + 12_200, storage })).toBeNull();

    // Changing email away clears activeEmail without erasing Alice's deadline if she switches back.
    clearActiveOtpRetryCooldown(storage, t0 + 15_000);
    expect(loadOtpRetryCooldown({ relayUrl: relay, now: t0 + 15_000, storage })).toBeNull();
    expect(loadOtpRetryCooldown({ email: "alice@example.test", relayUrl: relay, now: t0 + 15_000, storage })).toEqual(saved);
    expect(loadOtpRetryCooldown({ email: "bob@example.test", relayUrl: relay, now: t0 + 15_000, storage })).toBeNull();

    // Tampered extra fields (e.g. otp/token) are stripped and rewritten cleanly.
    storage.setItem(
      OTP_RETRY_COOLDOWN_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        activeEmail: "alice@example.test",
        byEmail: { "alice@example.test": { ...saved, otp: "123456", token: "secret" } },
      }),
    );
    const sanitized = loadOtpRetryCooldown({ relayUrl: relay, now: t0 + 20_000, storage });
    expect(sanitized).toEqual(saved);
    const rewritten = storage.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY)!;
    expect(rewritten).not.toContain("123456");
    expect(rewritten).not.toContain("secret");

    // Auto-prunes at expiry deadline.
    expect(loadOtpRetryCooldown({ relayUrl: relay, now: t0 + 42_000, storage })).toBeNull();
    expect(storage.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY)).toBeNull();

    // clearOtpRetryCooldown clears only matching identity/relay, and clearAllPendingOtp wipes both keys.
    saveOtpRetryCooldown({ email: "a@example.test", relayUrl: relay, cooldownSeconds: 30, now: t0, storage });
    saveOtpRetryCooldown({ email: "b@example.test", relayUrl: relay, cooldownSeconds: 30, now: t0, storage });
    clearOtpRetryCooldown({ email: "a@example.test", relayUrl: "wss://other.bosun.sh", now: t0, storage });
    expect(loadOtpRetryCooldown({ email: "a@example.test", relayUrl: relay, now: t0 + 1_000, storage })).not.toBeNull();
    clearOtpRetryCooldown({ email: "a@example.test", relayUrl: relay, now: t0 + 1_000, storage });
    expect(loadOtpRetryCooldown({ email: "a@example.test", relayUrl: relay, now: t0 + 1_000, storage })).toBeNull();
    expect(loadOtpRetryCooldown({ email: "b@example.test", relayUrl: relay, now: t0 + 1_000, storage })).not.toBeNull();

    clearAllPendingOtp(storage);
    expect(storage.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY)).toBeNull();
    clearAllOtpRetryCooldowns(storage);
  });

  test("WebAccountClient.verifyEmailOtp fires onOtpConsumed after POST sign-in even if GET /v0/accounts fails, but not on invalid POST", async () => {
    // 1. Invalid OTP (POST 400): onOtpConsumed MUST NOT fire, GET /v0/accounts MUST NOT run.
    let consumedOnInvalid = 0;
    let lookupCallsOnInvalid = 0;
    const invalidClient = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async input => {
        const url = String(input);
        if (url.includes("/api/auth/sign-in/email-otp")) {
          return Response.json({ message: "Invalid OTP" }, { status: 400 });
        }
        lookupCallsOnInvalid += 1;
        return Response.json({}, { status: 200 });
      },
    });
    await expect(
      invalidClient.verifyEmailOtp("alice@example.test", "000000", undefined, () => {
        consumedOnInvalid += 1;
      }),
    ).rejects.toBeInstanceOf(AccountHttpError);
    expect(consumedOnInvalid).toBe(0);
    expect(lookupCallsOnInvalid).toBe(0);

    // 2. Valid OTP (POST 200) followed by GET /v0/accounts 503: onOtpConsumed MUST fire immediately after POST.
    let consumedOnLookupFail = 0;
    const lookupFailClient = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async input => {
        const url = String(input);
        if (url.includes("/api/auth/sign-in/email-otp")) {
          return Response.json({ user: { email: "alice@example.test" } }, { status: 200 });
        }
        if (url.endsWith("/v0/accounts")) {
          return Response.json({ message: "Temporary account outage" }, { status: 503 });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    await expect(
      lookupFailClient.verifyEmailOtp("alice@example.test", "654321", undefined, () => {
        consumedOnLookupFail += 1;
      }),
    ).rejects.toBeInstanceOf(AccountHttpError);
    expect(consumedOnLookupFail).toBe(1);

    // 3. lookupSessionEmail returns verified mailbox or null when signed out.
    const sessionClient = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async input => {
        if (String(input).endsWith("/api/auth/get-session")) {
          return Response.json({ user: { email: "  Alice@Example.Test " } }, { status: 200 });
        }
        return Response.json(null, { status: 200 });
      },
    });
    expect(await sessionClient.lookupSessionEmail()).toBe("Alice@Example.Test");

    const signedOutClient = new WebAccountClient({
      relayUrl: "ws://127.0.0.1:8787",
      fetchImpl: async () => Response.json(null, { status: 200 }),
    });
    expect(await signedOutClient.lookupSessionEmail()).toBeNull();
  });
});
