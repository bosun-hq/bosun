export const PENDING_OTP_STORAGE_KEY = "bosun.web.pendingOtp.v1";
export const OTP_RETRY_COOLDOWN_STORAGE_KEY = "bosun.web.otpRetryCooldown.v1";
export const OTP_RESEND_COOLDOWN_MS = 60_000;
export const OTP_EXPIRY_TTL_MS = 300_000;

const MAX_TRACKED_EMAILS = 5;

/**
 * Metadata-only record tracking an in-flight email OTP verification step.
 * Strictly NEVER stores any OTP code or digits.
 */
export interface PendingOtpRecord {
  v: 1;
  email: string;
  relayUrl: string;
  sentAtMs: number;
  cooldownUntilMs: number;
  expiresAtMs: number;
}

/**
 * Metadata-only short-lived retry deadline recorded when `send-verification-otp` returns HTTP 429
 * on the email step. Kept strictly separate from `PendingOtpRecord` so a rate-limited retry window
 * survives reload without fabricating an unverified OTP step or pretending a spent code works.
 * Strictly NEVER stores any OTP code, token, or credential.
 */
export interface OtpRetryCooldownRecord {
  v: 1;
  email: string;
  relayUrl: string;
  cooldownUntilMs: number;
}

export interface SaveOtpRetryCooldownOptions {
  email: string;
  relayUrl: string;
  cooldownSeconds: number;
  now?: number;
  storage?: Storage | null;
}

export interface LoadOtpRetryCooldownOptions {
  relayUrl?: string;
  email?: string;
  now?: number;
  storage?: Storage | null;
}

export interface CreatePendingOtpOptions {
  email: string;
  relayUrl: string;
  now?: number;
  cooldownSeconds?: number;
  ttlMs?: number;
}

export interface LoadPendingOtpOptions {
  relayUrl?: string;
  email?: string;
  now?: number;
  storage?: Storage | null;
}

export interface StorageEventTargetLike {
  addEventListener(type: "storage", listener: (event: StorageEvent) => void): void;
  removeEventListener(type: "storage", listener: (event: StorageEvent) => void): void;
}

export interface SubscribePendingOtpOptions {
  relayUrl?: string;
  email?: string;
  now?: () => number;
  storage?: Storage | null;
  target?: StorageEventTargetLike | null;
}

interface PendingOtpStorePayload {
  v: 1;
  activeEmail: string | null;
  byEmail: Record<string, PendingOtpRecord>;
}

let defaultMemoryValue: string | null = null;
const perStorageFallback = new WeakMap<Storage, string>();

function finiteNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizePendingOtpEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizePendingOtpRelayUrl(relayUrl: string): string {
  const trimmed = relayUrl.trim();
  if (!trimmed) return "";
  const withScheme = /^(?:wss?|https?):\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    const protocol = parsed.protocol === "wss:" || parsed.protocol === "https:"
      ? "https:"
      : parsed.protocol === "ws:" || parsed.protocol === "http:"
        ? "http:"
        : parsed.protocol;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const canonicalPath = pathname === "" || pathname === "/ws" ? "" : pathname;
    return `${protocol}//${parsed.host.toLowerCase()}${canonicalPath}`;
  } catch {
    return trimmed.replace(/\/ws\/?$/i, "").replace(/\/+$/, "").toLowerCase();
  }
}

export function createPendingOtpRecord(options: CreatePendingOtpOptions): PendingOtpRecord {
  const now = finiteNumber(options.now, Date.now());
  const email = normalizePendingOtpEmail(options.email);
  const relayUrl = normalizePendingOtpRelayUrl(options.relayUrl);
  const cooldownMs =
    options.cooldownSeconds !== undefined && Number.isFinite(options.cooldownSeconds)
      ? Math.max(0, Math.round(options.cooldownSeconds * 1000))
      : OTP_RESEND_COOLDOWN_MS;
  const ttlMs =
    options.ttlMs !== undefined && Number.isFinite(options.ttlMs)
      ? Math.max(0, Math.floor(options.ttlMs))
      : OTP_EXPIRY_TTL_MS;
  return {
    v: 1,
    email,
    relayUrl,
    sentAtMs: now,
    cooldownUntilMs: now + cooldownMs,
    expiresAtMs: now + ttlMs,
  };
}

export function updatePendingOtpCooldown(
  prev: PendingOtpRecord,
  cooldownSeconds: number,
  now = Date.now(),
): PendingOtpRecord {
  const at = finiteNumber(now, Date.now());
  const secs = Number.isFinite(cooldownSeconds) ? Math.max(0, cooldownSeconds) : 0;
  return {
    v: 1,
    email: normalizePendingOtpEmail(prev.email),
    relayUrl: normalizePendingOtpRelayUrl(prev.relayUrl),
    sentAtMs: prev.sentAtMs,
    cooldownUntilMs: at + Math.round(secs * 1000),
    expiresAtMs: prev.expiresAtMs,
  };
}

export function remainingCooldownSeconds(record: PendingOtpRecord, now = Date.now()): number {
  const at = finiteNumber(now, Date.now());
  return Math.max(0, Math.ceil((record.cooldownUntilMs - at) / 1000));
}

export function remainingExpirySeconds(record: PendingOtpRecord, now = Date.now()): number {
  const at = finiteNumber(now, Date.now());
  return Math.max(0, Math.ceil((record.expiresAtMs - at) / 1000));
}

export function isPendingOtpExpired(record: PendingOtpRecord, now = Date.now()): boolean {
  const at = finiteNumber(now, Date.now());
  return at >= record.expiresAtMs;
}

function sanitizeRecord(raw: unknown): PendingOtpRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (typeof obj.email !== "string" || typeof obj.relayUrl !== "string") return null;
  const email = normalizePendingOtpEmail(obj.email);
  const relayUrl = normalizePendingOtpRelayUrl(obj.relayUrl);
  if (!email || !relayUrl) return null;
  if (
    typeof obj.sentAtMs !== "number" ||
    !Number.isFinite(obj.sentAtMs) ||
    typeof obj.cooldownUntilMs !== "number" ||
    !Number.isFinite(obj.cooldownUntilMs) ||
    typeof obj.expiresAtMs !== "number" ||
    !Number.isFinite(obj.expiresAtMs)
  ) {
    return null;
  }
  return {
    v: 1,
    email,
    relayUrl,
    sentAtMs: obj.sentAtMs,
    cooldownUntilMs: obj.cooldownUntilMs,
    expiresAtMs: obj.expiresAtMs,
  };
}

function parseStorePayload(raw: string): { payload: PendingOtpStorePayload; dirty: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (obj.activeEmail !== null && typeof obj.activeEmail !== "string") return null;
  if (!obj.byEmail || typeof obj.byEmail !== "object" || Array.isArray(obj.byEmail)) return null;

  let dirty = false;
  const byEmail: Record<string, PendingOtpRecord> = {};
  const entries = Object.entries(obj.byEmail as Record<string, unknown>);
  for (const [key, value] of entries) {
    const clean = sanitizeRecord(value);
    if (!clean) {
      dirty = true;
      continue;
    }
    if (key !== clean.email) dirty = true;
    const rawObj = value as Record<string, unknown>;
    if (Object.keys(rawObj).length !== 6) dirty = true;
    byEmail[clean.email] = clean;
  }

  let activeEmail: string | null = null;
  if (typeof obj.activeEmail === "string") {
    const normalizedActive = normalizePendingOtpEmail(obj.activeEmail);
    if (normalizedActive && byEmail[normalizedActive]) {
      activeEmail = normalizedActive;
      if (normalizedActive !== obj.activeEmail) dirty = true;
    } else {
      dirty = true;
    }
  }

  return {
    payload: { v: 1, activeEmail, byEmail },
    dirty,
  };
}

function getGlobalStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    const candidate = (globalThis as Record<string, unknown>)[kind];
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof (candidate as Storage).getItem === "function" &&
      typeof (candidate as Storage).setItem === "function" &&
      typeof (candidate as Storage).removeItem === "function"
    ) {
      return candidate as Storage;
    }
  } catch {
    // Accessing localStorage/sessionStorage can throw SecurityError in restricted environments.
  }
  return null;
}

function readRaw(storage?: Storage | null): string | null {
  if (storage === null) {
    return defaultMemoryValue;
  }
  if (storage !== undefined) {
    try {
      const value = storage.getItem(PENDING_OTP_STORAGE_KEY);
      if (value !== null) return value;
    } catch {
      return perStorageFallback.get(storage) ?? null;
    }
    return perStorageFallback.get(storage) ?? null;
  }
  const local = getGlobalStorage("localStorage");
  if (local) {
    try {
      const value = local.getItem(PENDING_OTP_STORAGE_KEY);
      if (value !== null) return value;
    } catch {
      // Fall through to sessionStorage / in-memory fallback.
    }
  }
  const session = getGlobalStorage("sessionStorage");
  if (session) {
    try {
      const value = session.getItem(PENDING_OTP_STORAGE_KEY);
      if (value !== null) return value;
    } catch {
      // Fall through to in-memory fallback.
    }
  }
  return defaultMemoryValue;
}

function writeRaw(value: string, storage?: Storage | null): void {
  if (storage === null) {
    defaultMemoryValue = value;
    return;
  }
  if (storage !== undefined) {
    try {
      storage.setItem(PENDING_OTP_STORAGE_KEY, value);
      perStorageFallback.delete(storage);
    } catch {
      perStorageFallback.set(storage, value);
    }
    return;
  }
  const local = getGlobalStorage("localStorage");
  if (local) {
    try {
      local.setItem(PENDING_OTP_STORAGE_KEY, value);
      defaultMemoryValue = null;
      const session = getGlobalStorage("sessionStorage");
      if (session) {
        try {
          session.removeItem(PENDING_OTP_STORAGE_KEY);
        } catch {
          // Ignore cleanup failure.
        }
      }
      return;
    } catch {
      // Fall through to sessionStorage / in-memory fallback.
    }
  }
  const session = getGlobalStorage("sessionStorage");
  if (session) {
    try {
      session.setItem(PENDING_OTP_STORAGE_KEY, value);
      defaultMemoryValue = null;
      return;
    } catch {
      // Fall through to in-memory fallback.
    }
  }
  defaultMemoryValue = value;
}

function removeRaw(storage?: Storage | null): void {
  if (storage === null) {
    defaultMemoryValue = null;
    return;
  }
  if (storage !== undefined) {
    perStorageFallback.delete(storage);
    try {
      storage.removeItem(PENDING_OTP_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
    return;
  }
  defaultMemoryValue = null;
  const local = getGlobalStorage("localStorage");
  if (local) {
    try {
      local.removeItem(PENDING_OTP_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  const session = getGlobalStorage("sessionStorage");
  if (session) {
    try {
      session.removeItem(PENDING_OTP_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
}

function prunePayload(payload: PendingOtpStorePayload, now: number, keepEmail?: string): boolean {
  let changed = false;
  for (const [email, rec] of Object.entries(payload.byEmail)) {
    if (isPendingOtpExpired(rec, now)) {
      delete payload.byEmail[email];
      changed = true;
    }
  }
  const keys = Object.keys(payload.byEmail);
  if (keys.length > MAX_TRACKED_EMAILS) {
    const sorted = keys
      .filter(k => k !== keepEmail)
      .sort((a, b) => (payload.byEmail[a]?.sentAtMs ?? 0) - (payload.byEmail[b]?.sentAtMs ?? 0));
    const excess = keys.length - MAX_TRACKED_EMAILS;
    for (let i = 0; i < excess && i < sorted.length; i++) {
      const victim = sorted[i];
      if (victim !== undefined) {
        delete payload.byEmail[victim];
        changed = true;
      }
    }
  }
  if (payload.activeEmail !== null && !payload.byEmail[payload.activeEmail]) {
    payload.activeEmail = null;
    changed = true;
  }
  return changed;
}

function persistPayload(payload: PendingOtpStorePayload, storage?: Storage | null): void {
  if (Object.keys(payload.byEmail).length === 0) {
    removeRaw(storage);
    return;
  }
  writeRaw(JSON.stringify(payload), storage);
}

export function savePendingOtp(
  record: PendingOtpRecord,
  storage?: Storage | null,
  now?: number,
): void {
  const clean = sanitizeRecord(record);
  if (!clean) return;
  const pruneNow = finiteNumber(now, clean.sentAtMs);

  let payload: PendingOtpStorePayload = { v: 1, activeEmail: null, byEmail: {} };
  const raw = readRaw(storage);
  if (raw !== null) {
    const parsed = parseStorePayload(raw);
    if (parsed) {
      payload = parsed.payload;
    }
  }

  payload.byEmail[clean.email] = clean;
  payload.activeEmail = clean.email;
  prunePayload(payload, pruneNow, clean.email);
  persistPayload(payload, storage);
}

export function loadPendingOtp(options: LoadPendingOtpOptions = {}): PendingOtpRecord | null {
  const storage = options.storage;
  const raw = readRaw(storage);
  if (raw === null) return null;

  const parsed = parseStorePayload(raw);
  if (!parsed) {
    removeRaw(storage);
    return null;
  }

  const now = finiteNumber(options.now, Date.now());
  const pruned = prunePayload(parsed.payload, now);
  if (parsed.dirty || pruned) {
    persistPayload(parsed.payload, storage);
  }

  const targetEmail = options.email !== undefined
    ? normalizePendingOtpEmail(options.email)
    : parsed.payload.activeEmail;
  if (!targetEmail) return null;

  const candidate = parsed.payload.byEmail[targetEmail];
  if (!candidate || isPendingOtpExpired(candidate, now)) return null;

  if (options.relayUrl !== undefined) {
    const normalizedRelay = normalizePendingOtpRelayUrl(options.relayUrl);
    if (!normalizedRelay || candidate.relayUrl !== normalizedRelay) return null;
  }

  return candidate;
}

export function clearActivePendingOtp(storage?: Storage | null, now?: number): void {
  const raw = readRaw(storage);
  if (raw === null) return;
  const parsed = parseStorePayload(raw);
  if (!parsed) {
    removeRaw(storage);
    return;
  }
  parsed.payload.activeEmail = null;
  if (now !== undefined && Number.isFinite(now)) {
    prunePayload(parsed.payload, now);
  }
  persistPayload(parsed.payload, storage);
}

/**
 * Retires a consumed pending OTP entry for one `(email, relayUrl)` identity (e.g., after OTP
 * verification succeeds and the user enters existing-account device authorization), clearing
 * `activeEmail` when it matches while leaving other identities' unverified pending OTPs intact.
 */
export function retirePendingOtp(options: {
  email: string;
  relayUrl?: string;
  storage?: Storage | null;
  now?: number;
}): void {
  const storage = options.storage;
  const targetEmail = normalizePendingOtpEmail(options.email);
  if (!targetEmail) return;
  const raw = readRaw(storage);
  if (raw === null) return;
  const parsed = parseStorePayload(raw);
  if (!parsed) {
    removeRaw(storage);
    return;
  }
  const existing = parsed.payload.byEmail[targetEmail];
  const targetRelay = options.relayUrl !== undefined ? normalizePendingOtpRelayUrl(options.relayUrl) : undefined;
  const relayMatches =
    existing !== undefined && (targetRelay === undefined || targetRelay === "" || existing.relayUrl === targetRelay);
  if (relayMatches) {
    delete parsed.payload.byEmail[targetEmail];
  }
  if (
    parsed.payload.activeEmail === targetEmail &&
    (relayMatches || !parsed.payload.byEmail[targetEmail])
  ) {
    parsed.payload.activeEmail = null;
  }
  if (options.now !== undefined && Number.isFinite(options.now)) {
    prunePayload(parsed.payload, options.now);
  }
  persistPayload(parsed.payload, storage);
}

export function clearAllPendingOtp(storage?: Storage | null): void {
  removeRaw(storage);
  clearAllOtpRetryCooldowns(storage);
}

interface OtpRetryCooldownStorePayload {
  v: 1;
  activeEmail: string | null;
  byEmail: Record<string, OtpRetryCooldownRecord>;
}

let defaultCooldownMemoryValue: string | null = null;
const perStorageCooldownFallback = new WeakMap<Storage, string>();

function sanitizeRetryCooldownRecord(raw: unknown): OtpRetryCooldownRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (typeof obj.email !== "string" || typeof obj.relayUrl !== "string") return null;
  const email = normalizePendingOtpEmail(obj.email);
  const relayUrl = normalizePendingOtpRelayUrl(obj.relayUrl);
  if (!email || !relayUrl) return null;
  if (typeof obj.cooldownUntilMs !== "number" || !Number.isFinite(obj.cooldownUntilMs)) return null;
  return {
    v: 1,
    email,
    relayUrl,
    cooldownUntilMs: obj.cooldownUntilMs,
  };
}

function parseRetryCooldownPayload(
  raw: string,
): { payload: OtpRetryCooldownStorePayload; dirty: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (obj.activeEmail !== null && typeof obj.activeEmail !== "string") return null;
  if (!obj.byEmail || typeof obj.byEmail !== "object" || Array.isArray(obj.byEmail)) return null;

  let dirty = false;
  const byEmail: Record<string, OtpRetryCooldownRecord> = {};
  for (const [key, value] of Object.entries(obj.byEmail as Record<string, unknown>)) {
    const clean = sanitizeRetryCooldownRecord(value);
    if (!clean) {
      dirty = true;
      continue;
    }
    if (key !== clean.email) dirty = true;
    if (Object.keys(value as Record<string, unknown>).length !== 4) dirty = true;
    byEmail[clean.email] = clean;
  }

  let activeEmail: string | null = null;
  if (typeof obj.activeEmail === "string") {
    const normalizedActive = normalizePendingOtpEmail(obj.activeEmail);
    if (normalizedActive && byEmail[normalizedActive]) {
      activeEmail = normalizedActive;
      if (normalizedActive !== obj.activeEmail) dirty = true;
    } else {
      dirty = true;
    }
  }

  return { payload: { v: 1, activeEmail, byEmail }, dirty };
}

function readCooldownRaw(storage?: Storage | null): string | null {
  if (storage === null) return defaultCooldownMemoryValue;
  if (storage !== undefined) {
    try {
      const value = storage.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
      if (value !== null) return value;
    } catch {
      return perStorageCooldownFallback.get(storage) ?? null;
    }
    return perStorageCooldownFallback.get(storage) ?? null;
  }
  const local = getGlobalStorage("localStorage");
  if (local) {
    try {
      const value = local.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
      if (value !== null) return value;
    } catch {
      // Fall through to sessionStorage / in-memory fallback.
    }
  }
  const session = getGlobalStorage("sessionStorage");
  if (session) {
    try {
      const value = session.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
      if (value !== null) return value;
    } catch {
      // Fall through to in-memory fallback.
    }
  }
  return defaultCooldownMemoryValue;
}

function writeCooldownRaw(value: string, storage?: Storage | null): void {
  if (storage === null) {
    defaultCooldownMemoryValue = value;
    return;
  }
  if (storage !== undefined) {
    try {
      storage.setItem(OTP_RETRY_COOLDOWN_STORAGE_KEY, value);
      perStorageCooldownFallback.delete(storage);
    } catch {
      perStorageCooldownFallback.set(storage, value);
    }
    return;
  }
  const local = getGlobalStorage("localStorage");
  if (local) {
    try {
      local.setItem(OTP_RETRY_COOLDOWN_STORAGE_KEY, value);
      defaultCooldownMemoryValue = null;
      const session = getGlobalStorage("sessionStorage");
      if (session) {
        try {
          session.removeItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
        } catch {
          // Ignore cleanup failure.
        }
      }
      return;
    } catch {
      // Fall through to sessionStorage / in-memory fallback.
    }
  }
  const session = getGlobalStorage("sessionStorage");
  if (session) {
    try {
      session.setItem(OTP_RETRY_COOLDOWN_STORAGE_KEY, value);
      defaultCooldownMemoryValue = null;
      return;
    } catch {
      // Fall through to in-memory fallback.
    }
  }
  defaultCooldownMemoryValue = value;
}

function removeCooldownRaw(storage?: Storage | null): void {
  if (storage === null) {
    defaultCooldownMemoryValue = null;
    return;
  }
  if (storage !== undefined) {
    perStorageCooldownFallback.delete(storage);
    try {
      storage.removeItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
    return;
  }
  defaultCooldownMemoryValue = null;
  const local = getGlobalStorage("localStorage");
  if (local) {
    try {
      local.removeItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  const session = getGlobalStorage("sessionStorage");
  if (session) {
    try {
      session.removeItem(OTP_RETRY_COOLDOWN_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
}

function pruneCooldownPayload(
  payload: OtpRetryCooldownStorePayload,
  now: number,
  keepEmail?: string,
): boolean {
  let changed = false;
  for (const [email, rec] of Object.entries(payload.byEmail)) {
    if (now >= rec.cooldownUntilMs) {
      delete payload.byEmail[email];
      changed = true;
    }
  }
  const keys = Object.keys(payload.byEmail);
  if (keys.length > MAX_TRACKED_EMAILS) {
    const sorted = keys
      .filter(k => k !== keepEmail)
      .sort((a, b) => (payload.byEmail[a]?.cooldownUntilMs ?? 0) - (payload.byEmail[b]?.cooldownUntilMs ?? 0));
    const excess = keys.length - MAX_TRACKED_EMAILS;
    for (let i = 0; i < excess && i < sorted.length; i++) {
      const victim = sorted[i];
      if (victim !== undefined) {
        delete payload.byEmail[victim];
        changed = true;
      }
    }
  }
  if (payload.activeEmail !== null && !payload.byEmail[payload.activeEmail]) {
    payload.activeEmail = null;
    changed = true;
  }
  return changed;
}

function persistCooldownPayload(payload: OtpRetryCooldownStorePayload, storage?: Storage | null): void {
  if (Object.keys(payload.byEmail).length === 0) {
    removeCooldownRaw(storage);
    return;
  }
  writeCooldownRaw(JSON.stringify(payload), storage);
}

export function remainingRetryCooldownSeconds(record: OtpRetryCooldownRecord, now = Date.now()): number {
  const at = finiteNumber(now, Date.now());
  return Math.max(0, Math.ceil((record.cooldownUntilMs - at) / 1000));
}

export function saveOtpRetryCooldown(options: SaveOtpRetryCooldownOptions): OtpRetryCooldownRecord | null {
  const now = finiteNumber(options.now, Date.now());
  const email = normalizePendingOtpEmail(options.email);
  const relayUrl = normalizePendingOtpRelayUrl(options.relayUrl);
  const secs = Number.isFinite(options.cooldownSeconds) ? Math.max(0, Math.ceil(options.cooldownSeconds)) : 0;
  if (!email || !relayUrl || secs <= 0) return null;

  const record: OtpRetryCooldownRecord = {
    v: 1,
    email,
    relayUrl,
    cooldownUntilMs: now + secs * 1000,
  };
  let payload: OtpRetryCooldownStorePayload = { v: 1, activeEmail: null, byEmail: {} };
  const raw = readCooldownRaw(options.storage);
  if (raw !== null) {
    const parsed = parseRetryCooldownPayload(raw);
    if (parsed) payload = parsed.payload;
  }
  payload.byEmail[email] = record;
  payload.activeEmail = email;
  pruneCooldownPayload(payload, now, email);
  persistCooldownPayload(payload, options.storage);
  return record;
}

export function loadOtpRetryCooldown(options: LoadOtpRetryCooldownOptions = {}): OtpRetryCooldownRecord | null {
  const storage = options.storage;
  const raw = readCooldownRaw(storage);
  if (raw === null) return null;

  const parsed = parseRetryCooldownPayload(raw);
  if (!parsed) {
    removeCooldownRaw(storage);
    return null;
  }

  const now = finiteNumber(options.now, Date.now());
  const pruned = pruneCooldownPayload(parsed.payload, now);
  if (parsed.dirty || pruned) {
    persistCooldownPayload(parsed.payload, storage);
  }

  const targetEmail = options.email !== undefined
    ? normalizePendingOtpEmail(options.email)
    : parsed.payload.activeEmail;
  if (!targetEmail) return null;

  const candidate = parsed.payload.byEmail[targetEmail];
  if (!candidate || now >= candidate.cooldownUntilMs) return null;

  if (options.relayUrl !== undefined) {
    const normalizedRelay = normalizePendingOtpRelayUrl(options.relayUrl);
    if (!normalizedRelay || candidate.relayUrl !== normalizedRelay) return null;
  }

  return candidate;
}

export function clearActiveOtpRetryCooldown(storage?: Storage | null, now?: number): void {
  const raw = readCooldownRaw(storage);
  if (raw === null) return;
  const parsed = parseRetryCooldownPayload(raw);
  if (!parsed) {
    removeCooldownRaw(storage);
    return;
  }
  parsed.payload.activeEmail = null;
  if (now !== undefined && Number.isFinite(now)) {
    pruneCooldownPayload(parsed.payload, now);
  }
  persistCooldownPayload(parsed.payload, storage);
}

export function clearOtpRetryCooldown(options: {
  email: string;
  relayUrl?: string;
  storage?: Storage | null;
  now?: number;
}): void {
  const storage = options.storage;
  const targetEmail = normalizePendingOtpEmail(options.email);
  if (!targetEmail) return;
  const raw = readCooldownRaw(storage);
  if (raw === null) return;
  const parsed = parseRetryCooldownPayload(raw);
  if (!parsed) {
    removeCooldownRaw(storage);
    return;
  }
  const existing = parsed.payload.byEmail[targetEmail];
  const targetRelay = options.relayUrl !== undefined ? normalizePendingOtpRelayUrl(options.relayUrl) : undefined;
  const relayMatches =
    existing !== undefined && (targetRelay === undefined || targetRelay === "" || existing.relayUrl === targetRelay);
  if (relayMatches) {
    delete parsed.payload.byEmail[targetEmail];
  }
  if (
    parsed.payload.activeEmail === targetEmail &&
    (relayMatches || !parsed.payload.byEmail[targetEmail])
  ) {
    parsed.payload.activeEmail = null;
  }
  if (options.now !== undefined && Number.isFinite(options.now)) {
    pruneCooldownPayload(parsed.payload, options.now);
  }
  persistCooldownPayload(parsed.payload, storage);
}

export function clearAllOtpRetryCooldowns(storage?: Storage | null): void {
  removeCooldownRaw(storage);
}

export function subscribePendingOtpCrossTab(
  onChange: (record: PendingOtpRecord | null) => void,
  options?: SubscribePendingOtpOptions,
): () => void {
  const target: StorageEventTargetLike | null =
    options?.target !== undefined
      ? options.target
      : typeof window !== "undefined" &&
          typeof window.addEventListener === "function" &&
          typeof window.removeEventListener === "function"
        ? window
        : null;

  if (!target) return () => {};

  const listener = (event: StorageEvent) => {
    if (event.key !== null && event.key !== PENDING_OTP_STORAGE_KEY) return;
    const loadOpts: LoadPendingOtpOptions = {};
    if (options?.relayUrl !== undefined) loadOpts.relayUrl = options.relayUrl;
    if (options?.email !== undefined) loadOpts.email = options.email;
    if (options?.now !== undefined) loadOpts.now = options.now();
    if (options?.storage !== undefined) loadOpts.storage = options.storage;
    onChange(loadPendingOtp(loadOpts));
  };

  target.addEventListener("storage", listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    target.removeEventListener("storage", listener);
  };
}
