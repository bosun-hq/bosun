import { createDevice, deviceFromSecrets, type DeviceIdentity } from "@bosun/identity";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";

export const SIGNING_KEY_SLOT = "device-signing-key";
export const ENCRYPTION_KEY_SLOT = "device-encryption-key";
export type KeySlot = typeof SIGNING_KEY_SLOT | typeof ENCRYPTION_KEY_SLOT;

export interface DeviceKeyStore {
  get(slot: KeySlot): Promise<string | null>;
  set(slot: KeySlot, value: string): Promise<void>;
  delete(slot: KeySlot): Promise<void>;
  clear?(): Promise<void>;
}

/**
 * Separate encrypted store for client-side automatic re-login recovery sync slots
 * (`recovery-sync-v1:<accountId>`). Strictly isolated from `DeviceKeyStore` so explicit
 * sign-out clears active device signing keys without erasing seamless re-login capability.
 */
export interface RecoverySyncKeyStore {
  get(slot: string): Promise<string | null>;
  set(slot: string, value: string): Promise<void>;
  delete(slot: string): Promise<void>;
  clear?(): Promise<void>;
}

export function recoverySyncSlotFor(accountId: string): string {
  return `recovery-sync-v1:${accountId}`;
}

interface WrappedSlotRecord {
  v: 1;
  iv: Uint8Array;
  ct: Uint8Array;
}

const DB_NAME = "bosun-web-keys-v1";
const RECOVERY_SYNC_DB_NAME = "bosun-web-recovery-sync-v1";
const DB_VERSION = 1;
const STORE_WRAP = "wrapping";
const STORE_SLOTS = "slots";
const WRAP_KEY_ID = "aes-gcm-wrap-v1";

function slotAad(slot: string): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(`bosun.web.keywrap.v1:${slot}`);
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function decodeKeyMaterial(value: string): Uint8Array {
  try {
    const bytes = fromB64u(value);
    if (bytes.length === 32) return bytes;
  } catch {
    // Keep secret values out of thrown errors.
  }
  throw new ProtocolError("invalid_device_key", "Stored device key material is invalid");
}

function openKeysDb(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_WRAP)) db.createObjectStore(STORE_WRAP);
      if (!db.objectStoreNames.contains(STORE_SLOTS)) db.createObjectStore(STORE_SLOTS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB key store"));
  });
}

function idbGet<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
  });
}

function idbPut(db: IDBDatabase, storeName: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
  });
}

function idbDelete(db: IDBDatabase, storeName: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
  });
}

function idbClear(db: IDBDatabase, storeName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear failed"));
  });
}

async function generateWrappingKey(): Promise<CryptoKey> {
  // Non-extractable AES-GCM wrapping key (`extractable = false`) so raw wrapping key bytes
  // can never be read by JS even while stored in IndexedDB.
  return crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function wrapSecret(key: CryptoKey, slot: string, plaintext: string): Promise<WrappedSlotRecord> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const data = toArrayBufferView(new TextEncoder().encode(plaintext));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: slotAad(slot) },
    key,
    data,
  );
  data.fill(0);
  return { v: 1, iv, ct: new Uint8Array(encrypted) };
}

async function unwrapSecret(key: CryptoKey, slot: string, record: WrappedSlotRecord): Promise<string> {
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBufferView(record.iv), additionalData: slotAad(slot) },
    key,
    toArrayBufferView(record.ct),
  );
  const bytes = new Uint8Array(decrypted);
  try {
    return new TextDecoder().decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

/**
 * In-memory DeviceKeyStore using non-extractable WebCrypto AES-GCM wrapping when available.
 * Used for unit tests and environments without IndexedDB.
 */
export class MemoryDeviceKeyStore implements DeviceKeyStore {
  private wrappingKey: CryptoKey | null = null;
  private readonly wrappedSlots = new Map<KeySlot, WrappedSlotRecord>();
  private readonly fallbackSlots = new Map<KeySlot, string>();

  private async ensureWrappingKey(): Promise<CryptoKey | null> {
    if (typeof crypto === "undefined" || !crypto.subtle) return null;
    if (!this.wrappingKey) {
      this.wrappingKey = await generateWrappingKey();
    }
    return this.wrappingKey;
  }

  /** Test inspection helper verifying raw plaintext is not stored when WebCrypto is active. */
  inspectRawRecord(slot: KeySlot): WrappedSlotRecord | undefined {
    return this.wrappedSlots.get(slot);
  }

  async get(slot: KeySlot): Promise<string | null> {
    const key = await this.ensureWrappingKey();
    if (key) {
      const record = this.wrappedSlots.get(slot);
      if (!record) return null;
      return unwrapSecret(key, slot, record);
    }
    return this.fallbackSlots.get(slot) ?? null;
  }

  async set(slot: KeySlot, value: string): Promise<void> {
    const key = await this.ensureWrappingKey();
    if (key) {
      const record = await wrapSecret(key, slot, value);
      this.wrappedSlots.set(slot, record);
      return;
    }
    this.fallbackSlots.set(slot, value);
  }

  async delete(slot: KeySlot): Promise<void> {
    this.wrappedSlots.delete(slot);
    this.fallbackSlots.delete(slot);
  }

  async clear(): Promise<void> {
    this.wrappedSlots.clear();
    this.fallbackSlots.clear();
    this.wrappingKey = null;
  }
}

/**
 * Browser-native `DeviceKeyStore` backed by IndexedDB + a non-extractable WebCrypto
 * AES-GCM-256 wrapping key (`extractable = false`). Raw Ed25519/X25519 private keys are
 * never written to `localStorage` or stored in plaintext.
 * Falls back cleanly to `MemoryDeviceKeyStore` when `indexedDB` is unavailable.
 */
export class WebDeviceKeys implements DeviceKeyStore {
  private readonly dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly fallback: MemoryDeviceKeyStore | null;

  constructor(dbName = DB_NAME) {
    this.dbName = dbName;
    const hasIdb = typeof indexedDB !== "undefined" && typeof crypto !== "undefined" && Boolean(crypto.subtle);
    this.fallback = hasIdb ? null : new MemoryDeviceKeyStore();
  }

  private async db(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openKeysDb(this.dbName);
    }
    return this.dbPromise;
  }

  private async wrappingKey(createIfMissing: boolean): Promise<CryptoKey | null> {
    const db = await this.db();
    const existing = await idbGet<CryptoKey>(db, STORE_WRAP, WRAP_KEY_ID);
    if (existing) return existing;
    if (!createIfMissing) return null;
    const created = await generateWrappingKey();
    await idbPut(db, STORE_WRAP, WRAP_KEY_ID, created);
    return created;
  }

  async get(slot: KeySlot): Promise<string | null> {
    if (this.fallback) return this.fallback.get(slot);
    const db = await this.db();
    const record = await idbGet<WrappedSlotRecord>(db, STORE_SLOTS, slot);
    if (!record || record.v !== 1 || !(record.iv instanceof Uint8Array) || !(record.ct instanceof Uint8Array)) {
      return null;
    }
    const key = await this.wrappingKey(false);
    if (!key) return null;
    return unwrapSecret(key, slot, record);
  }

  async set(slot: KeySlot, value: string): Promise<void> {
    if (this.fallback) return this.fallback.set(slot, value);
    const key = await this.wrappingKey(true);
    if (!key) throw new Error("Unable to initialize WebCrypto wrapping key");
    const wrapped = await wrapSecret(key, slot, value);
    const db = await this.db();
    await idbPut(db, STORE_SLOTS, slot, wrapped);
  }

  async delete(slot: KeySlot): Promise<void> {
    if (this.fallback) return this.fallback.delete(slot);
    const db = await this.db();
    await idbDelete(db, STORE_SLOTS, slot);
  }

  async clear(): Promise<void> {
    if (this.fallback) return this.fallback.clear();
    const db = await this.db();
    await Promise.all([idbClear(db, STORE_SLOTS), idbClear(db, STORE_WRAP)]);
  }
}

/**
 * In-memory `RecoverySyncKeyStore` using non-extractable WebCrypto AES-GCM wrapping when available.
 * Used for isolated tests and environments without IndexedDB.
 */
export class MemoryRecoverySyncStore implements RecoverySyncKeyStore {
  private wrappingKey: CryptoKey | null = null;
  private readonly wrappedSlots = new Map<string, WrappedSlotRecord>();
  private readonly fallbackSlots = new Map<string, string>();

  private async ensureWrappingKey(): Promise<CryptoKey | null> {
    if (typeof crypto === "undefined" || !crypto.subtle) return null;
    if (!this.wrappingKey) {
      this.wrappingKey = await generateWrappingKey();
    }
    return this.wrappingKey;
  }

  inspectRawRecord(slot: string): WrappedSlotRecord | undefined {
    return this.wrappedSlots.get(slot);
  }

  async get(slot: string): Promise<string | null> {
    const key = await this.ensureWrappingKey();
    if (key) {
      const record = this.wrappedSlots.get(slot);
      if (!record) return null;
      return unwrapSecret(key, slot, record);
    }
    return this.fallbackSlots.get(slot) ?? null;
  }

  async set(slot: string, value: string): Promise<void> {
    const key = await this.ensureWrappingKey();
    if (key) {
      const record = await wrapSecret(key, slot, value);
      this.wrappedSlots.set(slot, record);
      return;
    }
    this.fallbackSlots.set(slot, value);
  }

  async delete(slot: string): Promise<void> {
    this.wrappedSlots.delete(slot);
    this.fallbackSlots.delete(slot);
  }

  async clear(): Promise<void> {
    this.wrappedSlots.clear();
    this.fallbackSlots.clear();
    this.wrappingKey = null;
  }
}

/**
 * Browser-native `RecoverySyncKeyStore` backed by a separate IndexedDB database
 * (`bosun-web-recovery-sync-v1`) + its own non-extractable WebCrypto AES-GCM wrapping key.
 * Strictly isolated from active device signing keys (`bosun-web-keys-v1`) and never written to
 * `localStorage`, enabling seamless direct re-login after explicit sign-out on the same browser.
 */
export class WebRecoverySyncStore implements RecoverySyncKeyStore {
  private readonly dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly fallback: MemoryRecoverySyncStore | null;

  constructor(dbName = RECOVERY_SYNC_DB_NAME) {
    this.dbName = dbName;
    const hasIdb = typeof indexedDB !== "undefined" && typeof crypto !== "undefined" && Boolean(crypto.subtle);
    this.fallback = hasIdb ? null : new MemoryRecoverySyncStore();
  }

  private async db(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openKeysDb(this.dbName);
    }
    return this.dbPromise;
  }

  private async wrappingKey(createIfMissing: boolean): Promise<CryptoKey | null> {
    const db = await this.db();
    const existing = await idbGet<CryptoKey>(db, STORE_WRAP, WRAP_KEY_ID);
    if (existing) return existing;
    if (!createIfMissing) return null;
    const created = await generateWrappingKey();
    await idbPut(db, STORE_WRAP, WRAP_KEY_ID, created);
    return created;
  }

  async get(slot: string): Promise<string | null> {
    if (this.fallback) return this.fallback.get(slot);
    const db = await this.db();
    const record = await idbGet<WrappedSlotRecord>(db, STORE_SLOTS, slot);
    if (!record || record.v !== 1 || !(record.iv instanceof Uint8Array) || !(record.ct instanceof Uint8Array)) {
      return null;
    }
    const key = await this.wrappingKey(false);
    if (!key) return null;
    return unwrapSecret(key, slot, record);
  }

  async set(slot: string, value: string): Promise<void> {
    if (this.fallback) return this.fallback.set(slot, value);
    const key = await this.wrappingKey(true);
    if (!key) throw new Error("Unable to initialize WebCrypto wrapping key");
    const wrapped = await wrapSecret(key, slot, value);
    const db = await this.db();
    await idbPut(db, STORE_SLOTS, slot, wrapped);
  }

  async delete(slot: string): Promise<void> {
    if (this.fallback) return this.fallback.delete(slot);
    const db = await this.db();
    await idbDelete(db, STORE_SLOTS, slot);
  }

  async clear(): Promise<void> {
    if (this.fallback) return this.fallback.clear();
    const db = await this.db();
    await Promise.all([idbClear(db, STORE_SLOTS), idbClear(db, STORE_WRAP)]);
  }
}

export async function loadDeviceKeys(store: DeviceKeyStore, existing: boolean): Promise<DeviceIdentity> {
  const [sign, box] = await Promise.all([store.get(SIGNING_KEY_SLOT), store.get(ENCRYPTION_KEY_SLOT)]);
  if (sign !== null && box !== null) {
    return deviceFromSecrets("client", decodeKeyMaterial(sign), decodeKeyMaterial(box));
  }
  if (existing || sign !== null) {
    throw new ProtocolError("missing_device_key", "The client credential needs both device keys");
  }
  const fresh = createDevice("client");
  const device = box === null ? fresh : deviceFromSecrets("client", fresh.sign.seed, decodeKeyMaterial(box));
  if (box === null) await store.set(ENCRYPTION_KEY_SLOT, b64u(device.box.secretKey));
  await store.set(SIGNING_KEY_SLOT, b64u(device.sign.seed));
  return device;
}

export async function saveDeviceKeys(store: DeviceKeyStore, device: DeviceIdentity): Promise<void> {
  const sign = b64u(device.sign.seed);
  const box = b64u(device.box.secretKey);
  const [existingSign, existingBox] = await Promise.all([
    store.get(SIGNING_KEY_SLOT),
    store.get(ENCRYPTION_KEY_SLOT),
  ]);
  if ((existingSign !== null && existingSign !== sign) || (existingBox !== null && existingBox !== box)) {
    throw new ProtocolError("wrong_device_key", "Existing client credentials belong to another device");
  }
  if (existingBox === null) await store.set(ENCRYPTION_KEY_SLOT, box);
  if (existingSign === null) await store.set(SIGNING_KEY_SLOT, sign);
}
