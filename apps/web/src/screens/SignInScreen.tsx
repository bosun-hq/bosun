import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Loader2,
  Lock,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Smartphone,
  Sun,
  X,
} from "lucide-react";
import {
  AccountHttpError,
  clearActiveOtpRetryCooldown,
  clearActivePendingOtp,
  clearAllPendingOtp,
  clearOtpRetryCooldown,
  createAccountLocalStore,
  createPendingOtpRecord,
  DEFAULT_RELAY_URL,
  DesktopBridgeDataSource,
  IndexedDbLocalStore,
  loadDeviceKeys,
  loadOtpRetryCooldown,
  loadPendingOtp,
  normalizePendingOtpEmail,
  normalizePendingOtpRelayUrl,
  OTP_RETRY_COOLDOWN_STORAGE_KEY,
  prepareAccountLocalStore,
  recoverySyncSlotFor,
  remainingCooldownSeconds,
  remainingRetryCooldownSeconds,
  retirePendingOtp,
  saveDeviceKeys,
  saveOtpRetryCooldown,
  savePendingOtp,
  savePersistedWebSession,
  subscribePendingOtpCrossTab,
  updatePendingOtpCooldown,
  validateRelayUrl,
  WebAccountClient,
  WebDeviceKeys,
  WebLiveSession,
  WebRecoverySyncStore,
  type AccountLookupResult,
  type DesktopPairingStarted,
  type DeviceKeyStore,
  type FetchLike,
  type OtpRetryCooldownRecord,
  type PendingOtpRecord,
  type RecoverySyncKeyStore,
  type SecondaryPairingHandle,
  type WebLocalStore,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { BosunMark } from "../components/Primitives.tsx";
import { SignInWorkflowGraphic } from "../components/SignInWorkflowGraphic.tsx";
import { usePreferences } from "../state/preferences.tsx";

export interface WebAuthServices {
  keyStore?: DeviceKeyStore;
  /** Separate encrypted store for client-side automatic re-login recovery sync slots. */
  recoverySync?: RecoverySyncKeyStore;
  /** Store holding the persisted web session pointer (`WEB_AUTH_SESSION_KEY`). */
  authStore?: WebLocalStore;
  /** Optional account-scoped data store resolver; defaults to isolated per-account IndexedDB. */
  resolveAccountStore?: (accountId: string) => WebLocalStore;
  fetchImpl?: FetchLike;
  openSocket?: (url: string) => WebSocket;
  allowInsecureLoopback?: boolean;
  authTimeoutMs?: number;
}

export function isLoopbackBrowserOrigin(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isDefaultServerUrl(raw: string): boolean {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return true;
  return (
    trimmed === DEFAULT_RELAY_URL ||
    trimmed === `${DEFAULT_RELAY_URL}/ws` ||
    trimmed === "https://relay.bosun.sh" ||
    trimmed === "relay.bosun.sh"
  );
}

interface ExistingAccountContext {
  accountId: string;
  email: string;
  sponsorOnline: boolean;
  sponsorReachable: boolean;
  pairV1: boolean;
  hasPassphraseVault: boolean;
}

const STALE_RECOVERY_CODES = new Set([
  "invalid_recovery",
  "wrong_account",
  "stale_recovery_generation",
  "recovery_upgrade_required",
]);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PENDING_DEVICE_AUTH_SESSION_KEY = "bosun.web.pendingDeviceAuth.v1";

interface PendingDeviceAuthHint {
  v: 1;
  relayUrl: string;
}

function readPendingDeviceAuthHint(): PendingDeviceAuthHint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_DEVICE_AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingDeviceAuthHint> | null;
    if (!parsed || parsed.v !== 1 || typeof parsed.relayUrl !== "string" || !parsed.relayUrl.trim()) {
      window.sessionStorage.removeItem(PENDING_DEVICE_AUTH_SESSION_KEY);
      return null;
    }
    return { v: 1, relayUrl: parsed.relayUrl.trim() };
  } catch {
    return null;
  }
}

/**
 * Stores ONLY the non-secret relay origin marker in `sessionStorage` while awaiting cross-device
 * authorization so refreshing the current tab can safely re-verify via `GET /v0/accounts` using the
 * browser's HTTP-only session cookie. Never stores credentials, tokens, email, accountId, or OTP.
 */
function savePendingDeviceAuthHint(relayUrl: string): void {
  if (typeof window === "undefined") return;
  const trimmed = relayUrl.trim();
  if (!trimmed) return;
  try {
    const payload: PendingDeviceAuthHint = { v: 1, relayUrl: trimmed };
    window.sessionStorage.setItem(PENDING_DEVICE_AUTH_SESSION_KEY, JSON.stringify(payload));
  } catch {
    // Ignore restricted/private sessionStorage errors.
  }
}

function clearPendingDeviceAuthHint(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(PENDING_DEVICE_AUTH_SESSION_KEY);
  } catch {
    // Ignore restricted/private sessionStorage errors.
  }
}

function sanitizeOtpInput(raw: string): string {
  return raw.normalize("NFKC").replace(/\D+/g, "").slice(0, 6);
}

function readReducedMotionPreference(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function SignInScreen({
  notice,
  canRetryRestore,
  onRetryRestore,
  authServices,
  desktopBridge,
  onAuthenticated,
  onDesktopAuthenticated,
  onReturnToNativeLocal,
}: {
  notice?: string | null;
  canRetryRestore?: boolean;
  onRetryRestore?: () => void;
  authServices?: WebAuthServices;
  /** Present ONLY when running inside a validated packaged desktop bridge (`bosun-desktop`). */
  desktopBridge?: DesktopBridgeDataSource;
  onAuthenticated: (
    session: WebLiveSession,
    meta: { relayUrl: string; accountId: string; email?: string; dataStore: WebLocalStore },
  ) => void;
  onDesktopAuthenticated?: (bridge: DesktopBridgeDataSource) => void;
  /** ONLY provided when an already-validated packaged Mac native local bridge opened sign-in. Never set on standalone Web. */
  onReturnToNativeLocal?: () => void;
}) {
  const { relayUrl, setRelayUrl, resolvedTheme, setTheme } = usePreferences();
  const initialServerUrl = desktopBridge?.relayUrl || relayUrl || DEFAULT_RELAY_URL;
  const allowLoopback = authServices?.allowInsecureLoopback ?? (Boolean(desktopBridge) || isLoopbackBrowserOrigin());

  // Restore any active non-expired pending OTP metadata synchronously on mount (never stores OTP digits).
  const initialPendingRef = useRef<PendingOtpRecord | null | undefined>(undefined);
  if (initialPendingRef.current === undefined) {
    initialPendingRef.current = !desktopBridge ? loadPendingOtp() : null;
  }
  const initialPending = initialPendingRef.current;

  // Restore any active short-lived 429 retry deadline on the email step (never fabricates a pending OTP).
  const initialRetryCooldownRef = useRef<OtpRetryCooldownRecord | null | undefined>(undefined);
  if (initialRetryCooldownRef.current === undefined) {
    initialRetryCooldownRef.current = !desktopBridge && !initialPending ? loadOtpRetryCooldown() : null;
  }
  const initialRetryCooldown = initialRetryCooldownRef.current;

  const [urlInput, setUrlInput] = useState(() => {
    if (initialPending && normalizePendingOtpRelayUrl(initialServerUrl) !== initialPending.relayUrl) {
      return initialPending.relayUrl;
    }
    if (initialRetryCooldown && normalizePendingOtpRelayUrl(initialServerUrl) !== initialRetryCooldown.relayUrl) {
      return initialRetryCooldown.relayUrl;
    }
    return initialServerUrl;
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [email, setEmail] = useState(() => initialPending?.email ?? initialRetryCooldown?.email ?? "");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<"email" | "otp" | "existing-account">(() =>
    initialPending ? "otp" : "email",
  );
  const [pendingOtp, setPendingOtp] = useState<PendingOtpRecord | null>(() => initialPending);
  const [desktopSendCooldown, setDesktopSendCooldown] = useState<OtpRetryCooldownRecord | null>(null);
  const [verifiedSessionRetry, setVerifiedSessionRetry] = useState<{
    email: string;
    relayUrl: string;
    accountId?: string | null;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [existingCtx, setExistingCtx] = useState<ExistingAccountContext | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [manualRecoveryOpen, setManualRecoveryOpen] = useState(false);
  const [manualRecoveryCode, setManualRecoveryCode] = useState("");
  const [pairingHandle, setPairingHandle] = useState<SecondaryPairingHandle | null>(null);
  const [desktopPairing, setDesktopPairing] = useState<DesktopPairingStarted | null>(null);
  const desktopPairingToastIdsRef = useRef<Set<string>>(new Set());
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [workflowPaused, setWorkflowPaused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => readReducedMotionPreference());

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const otpInputRef = useRef<HTMLInputElement | null>(null);
  const prevStepRef = useRef<"email" | "otp" | "existing-account">(step);
  const userInteractedRef = useRef(false);
  const keyStoreRef = useRef<DeviceKeyStore | null>(null);
  const recoverySyncRef = useRef<RecoverySyncKeyStore | null>(null);
  const authStoreRef = useRef<WebLocalStore | null>(null);

  const resendCooldownSec = pendingOtp ? remainingCooldownSeconds(pendingOtp, nowMs) : 0;

  const activeEmailRetryCooldown = useMemo<OtpRetryCooldownRecord | null>(() => {
    if (step !== "email") return null;
    const normalizedEmail = normalizePendingOtpEmail(email);
    const normalizedRelay = normalizePendingOtpRelayUrl(urlInput);
    if (!normalizedEmail || !normalizedRelay) return null;
    if (desktopBridge) {
      if (
        desktopSendCooldown &&
        desktopSendCooldown.email === normalizedEmail &&
        desktopSendCooldown.relayUrl === normalizedRelay &&
        nowMs < desktopSendCooldown.cooldownUntilMs
      ) {
        return desktopSendCooldown;
      }
      return null;
    }
    return loadOtpRetryCooldown({ email: normalizedEmail, relayUrl: normalizedRelay, now: nowMs });
  }, [step, email, urlInput, desktopBridge, desktopSendCooldown, nowMs]);

  const emailSendCooldownSec = activeEmailRetryCooldown
    ? remainingRetryCooldownSeconds(activeEmailRetryCooldown, nowMs)
    : 0;

  const canRetryVerifiedSession = useMemo(() => {
    if (desktopBridge || step !== "email" || !verifiedSessionRetry) return false;
    const normalizedEmail = normalizePendingOtpEmail(email);
    const normalizedRelay = normalizePendingOtpRelayUrl(urlInput);
    return (
      Boolean(normalizedEmail) &&
      normalizedEmail === normalizePendingOtpEmail(verifiedSessionRetry.email) &&
      normalizedRelay === normalizePendingOtpRelayUrl(verifiedSessionRetry.relayUrl)
    );
  }, [desktopBridge, step, verifiedSessionRetry, email, urlInput]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    setReducedMotion(mq.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);

  // Auto-focus OTP input when entering OTP step, and return focus cleanly to email on back navigation.
  useEffect(() => {
    const prevStep = prevStepRef.current;
    prevStepRef.current = step;
    if (step === "otp") {
      otpInputRef.current?.focus({ preventScroll: true });
    } else if (step === "email" && prevStep !== "email") {
      emailInputRef.current?.focus({ preventScroll: true });
    }
  }, [step]);

  // Timestamp-driven 1s cooldown ticker + immediate wall-clock snap on visibility/focus resume.
  useEffect(() => {
    if (step !== "otp" || !pendingOtp) return;
    const syncClock = () => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      if (!desktopBridge) {
        const fresh = loadPendingOtp({ email: pendingOtp.email, relayUrl: pendingOtp.relayUrl, now: currentNow });
        if (fresh && fresh.cooldownUntilMs !== pendingOtp.cooldownUntilMs) {
          setPendingOtp(fresh);
        }
      }
    };
    syncClock();
    const onVisibility = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        syncClock();
      }
    };
    window.addEventListener("focus", syncClock);
    document.addEventListener("visibilitychange", onVisibility);
    const id =
      remainingCooldownSeconds(pendingOtp, Date.now()) > 0
        ? window.setInterval(() => setNowMs(Date.now()), 1000)
        : null;
    return () => {
      window.removeEventListener("focus", syncClock);
      document.removeEventListener("visibilitychange", onVisibility);
      if (id !== null) window.clearInterval(id);
    };
  }, [step, pendingOtp, desktopBridge]);

  // Timestamp-driven retry ticker & cross-tab sync for persisted 429 retry deadlines on the email step.
  useEffect(() => {
    if (step !== "email") return;
    const syncClock = () => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      if (desktopBridge) {
        setDesktopSendCooldown(prev => (prev && currentNow >= prev.cooldownUntilMs ? null : prev));
      }
    };
    const onVisibility = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        syncClock();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === OTP_RETRY_COOLDOWN_STORAGE_KEY) {
        syncClock();
      }
    };
    window.addEventListener("focus", syncClock);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onStorage);
    const id = activeEmailRetryCooldown ? window.setInterval(syncClock, 1000) : null;
    return () => {
      window.removeEventListener("focus", syncClock);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onStorage);
      if (id !== null) window.clearInterval(id);
    };
  }, [step, desktopBridge, activeEmailRetryCooldown?.email, activeEmailRetryCooldown?.cooldownUntilMs]);

  // Cross-tab synchronization for resend cooldown & completed login clears.
  useEffect(() => {
    if (desktopBridge || step !== "otp" || !pendingOtp) return;
    return subscribePendingOtpCrossTab(
      next => {
        setNowMs(Date.now());
        if (next) {
          setPendingOtp(next);
        }
      },
      { email: pendingOtp.email, relayUrl: pendingOtp.relayUrl },
    );
  }, [desktopBridge, step, pendingOtp?.email, pendingOtp?.relayUrl]);

  const resumablePendingForInput = useMemo(() => {
    void nowMs;
    if (desktopBridge || step !== "email") return null;
    const trimmed = email.trim();
    if (!trimmed) return null;
    const normalizedRelay = normalizePendingOtpRelayUrl(urlInput);
    if (!normalizedRelay) return null;
    return loadPendingOtp({ email: trimmed, relayUrl: normalizedRelay });
  }, [desktopBridge, step, email, urlInput, nowMs]);

  const getKeyStore = (): DeviceKeyStore => {
    if (authServices?.keyStore) return authServices.keyStore;
    if (!keyStoreRef.current) keyStoreRef.current = new WebDeviceKeys();
    return keyStoreRef.current;
  };
  const getRecoverySync = (): RecoverySyncKeyStore => {
    if (authServices?.recoverySync) return authServices.recoverySync;
    if (!recoverySyncRef.current) recoverySyncRef.current = new WebRecoverySyncStore();
    return recoverySyncRef.current;
  };
  const getAuthStore = (): WebLocalStore => {
    if (authServices?.authStore) return authServices.authStore;
    if (!authStoreRef.current) authStoreRef.current = new IndexedDbLocalStore();
    return authStoreRef.current;
  };
  const getAccountStore = (accountId: string): WebLocalStore => {
    if (authServices?.resolveAccountStore) return authServices.resolveAccountStore(accountId);
    return createAccountLocalStore(accountId);
  };

  useEffect(() => {
    return () => {
      pairingHandle?.cancel();
    };
  }, [pairingHandle]);

  useEffect(() => {
    if (!desktopBridge || !desktopPairing) return;
    const checkBridgeState = () => {
      if (desktopBridge.authStateKind() === "signed_in") {
        setDesktopPairing(null);
        setStatusMsg(null);
        setErrorMsg(null);
        onDesktopAuthenticated?.(desktopBridge);
        return;
      }
      const newErrorToast = desktopBridge
        .toasts()
        .find(
          t =>
            t.tone === "error" &&
            !desktopPairingToastIdsRef.current.has(t.id) &&
            (t.title.includes("批准") || t.title.includes("拒绝") || t.title.includes("初始化")),
        );
      if (newErrorToast) {
        desktopPairingToastIdsRef.current.add(newErrorToast.id);
        setDesktopPairing(null);
        setStatusMsg(null);
        setErrorMsg(newErrorToast.detail ? `${newErrorToast.title}：${newErrorToast.detail}` : newErrorToast.title);
      }
    };
    checkBridgeState();
    return desktopBridge.subscribe(checkBridgeState);
  }, [desktopBridge, desktopPairing, onDesktopAuthenticated]);

  const validatedServerOrError = (): { socketUrl: string; httpOrigin: string } | null => {
    try {
      const validated = validateRelayUrl(urlInput, allowLoopback);
      setRelayUrl(validated.socketUrl);
      setErrorMsg(null);
      return validated;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "服务地址无效");
      return null;
    }
  };

  const clientOrError = (): WebAccountClient | null => {
    const validated = validatedServerOrError();
    if (!validated) return null;
    return new WebAccountClient({
      relayUrl: validated.socketUrl,
      allowInsecureLoopback: allowLoopback,
      ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
      ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
    });
  };

  const openAndVerifySession = async (params: {
    socketUrl: string;
    accountId: string;
    deviceId: string;
    email?: string;
    initialDeviceEntries?: readonly unknown[];
  }) => {
    const keyStore = getKeyStore();
    const authStore = getAuthStore();
    const dataStore = getAccountStore(params.accountId);
    await prepareAccountLocalStore(dataStore, params.accountId);
    const session = new WebLiveSession({
      relayUrl: params.socketUrl,
      accountId: params.accountId,
      keyStore,
      localStore: dataStore,
      allowInsecureLoopback: allowLoopback,
      requireExistingKeys: true,
      ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
      ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
      ...(params.initialDeviceEntries ? { initialDeviceEntries: params.initialDeviceEntries } : {}),
    });
    try {
      await session.start();
      await session.waitForAuth(authServices?.authTimeoutMs ?? 10_000);
      await savePersistedWebSession(
        authStore,
        {
          accountId: params.accountId,
          deviceId: params.deviceId,
          relayUrl: params.socketUrl,
          ...(params.email ? { email: params.email } : {}),
        },
        allowLoopback,
      );
      clearAllPendingOtp();
      clearPendingDeviceAuthHint();
      setPendingOtp(null);
      setDesktopSendCooldown(null);
      setVerifiedSessionRetry(null);
      onAuthenticated(session, {
        relayUrl: params.socketUrl,
        accountId: params.accountId,
        ...(params.email ? { email: params.email } : {}),
        dataStore,
      });
    } catch (err) {
      session.close();
      throw err;
    }
  };

  const enterExistingAccountFallback = (
    ctx: ExistingAccountContext,
    opts?: { relayUrl?: string; verifiedEmail?: string },
  ) => {
    if (!desktopBridge) {
      const relay = opts?.relayUrl ?? urlInput;
      if (opts?.verifiedEmail) {
        retirePendingOtp({ email: opts.verifiedEmail, relayUrl: relay });
      }
      if (ctx.email) {
        retirePendingOtp({ email: ctx.email, relayUrl: relay });
      }
      savePendingDeviceAuthHint(relay);
    }
    setPendingOtp(null);
    setVerifiedSessionRetry(null);
    setExistingCtx(ctx);
    const hasPrimaryAlt = ctx.sponsorReachable || ctx.sponsorOnline || (!desktopBridge && ctx.hasPassphraseVault);
    setManualRecoveryOpen(!hasPrimaryAlt);
    setStep("existing-account");
    setStatusMsg(
      ctx.sponsorReachable || ctx.sponsorOnline
        ? "邮箱验证已通过。检测到已有在线设备，可一键请求批准加入此账号。"
        : "邮箱验证已通过。为保护原有账号与历史记录，请验证授权后继续。",
    );
  };

  // On reload after verified OTP entered `existing-account` (with consumed pending OTP retired),
  // safely verify the live server session via `GET /v0/accounts`: resume device authorization when
  // the session is still valid, otherwise clear the hint and remain cleanly at the email step.
  useEffect(() => {
    if (desktopBridge || initialPending) return;
    const hint = readPendingDeviceAuthHint();
    if (!hint) return;
    let validated: { socketUrl: string; httpOrigin: string };
    try {
      validated = validateRelayUrl(hint.relayUrl, allowLoopback);
    } catch {
      clearPendingDeviceAuthHint();
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const client = new WebAccountClient({
      relayUrl: validated.socketUrl,
      allowInsecureLoopback: allowLoopback,
      ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
      ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
    });

    void client
      .lookupAccount(controller.signal)
      .then(lookup => {
        if (cancelled || userInteractedRef.current) return;
        if (!lookup.accountId) {
          clearPendingDeviceAuthHint();
          return;
        }
        const resolvedEmail = lookup.email ?? "";
        if (resolvedEmail) setEmail(resolvedEmail);
        setUrlInput(validated.socketUrl);
        enterExistingAccountFallback(
          {
            accountId: lookup.accountId,
            email: resolvedEmail,
            sponsorOnline: lookup.sponsorOnline,
            sponsorReachable: lookup.sponsorReachable,
            pairV1: lookup.pairV1,
            hasPassphraseVault: lookup.hasPassphraseVault,
          },
          { relayUrl: validated.socketUrl },
        );
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        clearPendingDeviceAuthHint();
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
    // Mount-only resume check when reloading while awaiting device authorization.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    userInteractedRef.current = true;
    clearPendingDeviceAuthHint();
    const trimmedEmail = email.trim();
    if (!trimmedEmail || emailSendCooldownSec > 0) return;
    if (!EMAIL_PATTERN.test(trimmedEmail)) {
      setErrorMsg("请输入有效的邮箱地址");
      emailInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const validated = validatedServerOrError();
    if (!validated) return;
    setVerifiedSessionRetry(null);

    // If this mailbox already has an active cooldown in local metadata, jump directly back to the OTP
    // step with the exact remaining countdown instead of triggering a redundant send / 429.
    if (!desktopBridge) {
      const existing = loadPendingOtp({ email: trimmedEmail, relayUrl: validated.socketUrl });
      if (existing && remainingCooldownSeconds(existing) > 0) {
        savePendingOtp(existing);
        setPendingOtp(existing);
        setNowMs(Date.now());
        setStep("otp");
        setOtp("");
        setStatusMsg(null);
        setErrorMsg(null);
        return;
      }
    }

    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      if (desktopBridge) {
        await desktopBridge.sendDesktopEmailOtp(validated.httpOrigin, trimmedEmail);
      } else {
        const client = new WebAccountClient({
          relayUrl: validated.socketUrl,
          allowInsecureLoopback: allowLoopback,
          ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
          ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
        });
        await client.sendEmailOtp(trimmedEmail);
      }
      const nextRec = createPendingOtpRecord({ email: trimmedEmail, relayUrl: validated.socketUrl });
      if (!desktopBridge) {
        clearOtpRetryCooldown({ email: trimmedEmail, relayUrl: validated.socketUrl });
        savePendingOtp(nextRec);
      }
      setDesktopSendCooldown(null);
      setPendingOtp(nextRec);
      setNowMs(Date.now());
      setStep("otp");
      setOtp("");
    } catch (err) {
      if (err instanceof AccountHttpError && err.status === 429) {
        const waitSec = Math.max(1, err.retryAfterSeconds ?? 60);
        const nowAt = Date.now();
        // Do NOT fabricate a pending OTP or enter the OTP step on a 429 from email: a prior code
        // may already have been consumed. Persist only a short-lived scoped retry deadline so the
        // countdown survives reload while still allowing the user to switch to another email.
        if (desktopBridge) {
          setDesktopSendCooldown({
            v: 1,
            email: normalizePendingOtpEmail(trimmedEmail),
            relayUrl: normalizePendingOtpRelayUrl(validated.socketUrl),
            cooldownUntilMs: nowAt + waitSec * 1000,
          });
        } else {
          saveOtpRetryCooldown({
            email: trimmedEmail,
            relayUrl: validated.socketUrl,
            cooldownSeconds: waitSec,
            now: nowAt,
          });
        }
        setNowMs(nowAt);
        setErrorMsg(`发送过于频繁，请 ${waitSec} 秒后再重新发送验证码。`);
      } else {
        setErrorMsg(err instanceof Error ? err.message : "验证码发送失败，请检查网络或服务地址设置。");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResendOtp = async () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || busy || resendCooldownSec > 0) return;
    const validated = validatedServerOrError();
    if (!validated) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      if (desktopBridge) {
        await desktopBridge.sendDesktopEmailOtp(validated.httpOrigin, trimmedEmail);
      } else {
        const client = new WebAccountClient({
          relayUrl: validated.socketUrl,
          allowInsecureLoopback: allowLoopback,
          ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
          ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
        });
        await client.sendEmailOtp(trimmedEmail);
      }
      const nextRec = createPendingOtpRecord({ email: trimmedEmail, relayUrl: validated.socketUrl });
      if (!desktopBridge) savePendingOtp(nextRec);
      setPendingOtp(nextRec);
      setNowMs(Date.now());
      setStatusMsg("已重新发送验证码，请查收最新邮件。");
    } catch (err) {
      if (err instanceof AccountHttpError && err.status === 429) {
        const waitSec = err.retryAfterSeconds ?? 60;
        const updated = pendingOtp
          ? updatePendingOtpCooldown(pendingOtp, waitSec)
          : createPendingOtpRecord({
              email: trimmedEmail,
              relayUrl: validated.socketUrl,
              cooldownSeconds: waitSec,
            });
        if (!desktopBridge) savePendingOtp(updated);
        setPendingOtp(updated);
        setNowMs(Date.now());
        setErrorMsg(`操作过于频繁，请 ${waitSec} 秒后再重新发送。`);
      } else {
        // Delivery/network failure: do NOT lock out resend; keep button actionable with inline error.
        setErrorMsg(err instanceof Error ? err.message : "重新发送失败，请稍后重试。");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResumeExistingPending = () => {
    if (!resumablePendingForInput) return;
    savePendingOtp(resumablePendingForInput);
    setPendingOtp(resumablePendingForInput);
    setNowMs(Date.now());
    setOtp("");
    setErrorMsg(null);
    setStatusMsg(null);
    setStep("otp");
  };

  const completeVerifiedWebSignIn = async (
    client: WebAccountClient,
    validatedSocketUrl: string,
    submittedEmail: string,
    lookup: AccountLookupResult,
  ) => {
    const resolvedEmail = lookup.email ?? submittedEmail;
    const loginIdentity = resolvedEmail.trim().toLowerCase();
    const recoverySync = getRecoverySync();
    const keyStore = getKeyStore();

    // 1. Brand-new account OR interrupted first-device registration for this identity:
    //    resume or create atomically via protected staged journal and enter workspace directly.
    const hasStaged = await client.hasStagedFirstDevice(recoverySync, loginIdentity, lookup.accountId);
    if (!lookup.accountId || hasStaged) {
      const enrolled = await client.completeFirstDeviceDirectly({
        recoverySync,
        loginIdentity,
        expectedAccountId: lookup.accountId,
        onDeviceReady: async device => {
          await keyStore.clear?.();
          await saveDeviceKeys(keyStore, device);
        },
      });
      try {
        await openAndVerifySession({
          socketUrl: client.socketUrl,
          accountId: enrolled.accountId,
          deviceId: enrolled.device.device,
          email: resolvedEmail,
          initialDeviceEntries: enrolled.list.entries,
        });
      } finally {
        enrolled.device.sign.seed.fill(0);
        enrolled.device.box.secretKey.fill(0);
      }
      return;
    }

    // 2. Existing account on this browser: reuse active enrolled device keys if still valid.
    try {
      const existingDevice = await loadDeviceKeys(keyStore, true);
      try {
        await openAndVerifySession({
          socketUrl: client.socketUrl,
          accountId: lookup.accountId,
          deviceId: existingDevice.device,
          email: resolvedEmail,
        });
        return;
      } finally {
        existingDevice.sign.seed.fill(0);
        existingDevice.box.secretKey.fill(0);
      }
    } catch {
      // Active device keys missing (e.g., after explicit sign-out) or rotated/revoked.
    }

    // 3. Existing account re-login via isolated client-side encrypted recovery-sync store:
    //    enrolls a fresh device on the EXACT SAME accountId and enters workspace directly.
    const syncSlot = recoverySyncSlotFor(lookup.accountId);
    const syncedRecoveryCode = await recoverySync.get(syncSlot);
    if (syncedRecoveryCode) {
      try {
        const recovered = await client.recoverDeviceWithRecoveryCode({
          accountId: lookup.accountId,
          recoveryCode: syncedRecoveryCode,
          recoverySync,
        });
        try {
          await keyStore.clear?.();
          await saveDeviceKeys(keyStore, recovered.device);
          await openAndVerifySession({
            socketUrl: client.socketUrl,
            accountId: recovered.accountId,
            deviceId: recovered.device.device,
            email: resolvedEmail,
            initialDeviceEntries: recovered.list.entries,
          });
          return;
        } finally {
          recovered.device.sign.seed.fill(0);
          recovered.device.box.secretKey.fill(0);
        }
      } catch (err) {
        const code = err instanceof ProtocolError ? err.code : "";
        if (STALE_RECOVERY_CODES.has(code)) {
          await recoverySync.delete(syncSlot).catch(() => {});
        } else {
          throw err;
        }
      }
    }

    // 4. Cross-device / non-managed legacy account with no local keys or recovery-sync slot:
    //    retire the consumed OTP for this identity and offer ONLY real account-preserving
    //    authorization options.
    enterExistingAccountFallback(
      {
        accountId: lookup.accountId,
        email: resolvedEmail,
        sponsorOnline: lookup.sponsorOnline,
        sponsorReachable: lookup.sponsorReachable,
        pairV1: lookup.pairV1,
        hasPassphraseVault: lookup.hasPassphraseVault,
      },
      { relayUrl: validatedSocketUrl, verifiedEmail: submittedEmail },
    );
  };

  const handleRetryVerifiedSession = async () => {
    if (!verifiedSessionRetry || desktopBridge || busy) return;
    const validated = validatedServerOrError();
    if (!validated) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const client = new WebAccountClient({
        relayUrl: validated.socketUrl,
        allowInsecureLoopback: allowLoopback,
        ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
        ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
      });
      const expectedEmail = normalizePendingOtpEmail(verifiedSessionRetry.email);
      const lookup = await client.lookupAccount();

      // Strictly confirm the live browser session cookie STILL belongs to the exact verified email
      // (and accountId if already known) so another tab replacing the cookie can never hijack retry.
      let verifiedCookieEmail = lookup.email ? normalizePendingOtpEmail(lookup.email) : "";
      if (!verifiedCookieEmail) {
        let sessionEmail: string | null = null;
        try {
          sessionEmail = await client.lookupSessionEmail();
        } catch (sessionErr) {
          setVerifiedSessionRetry(null);
          if (sessionErr instanceof AccountHttpError && sessionErr.status === 401) {
            setErrorMsg("登录会话已过期，请重新发送验证码登录。");
          } else {
            setErrorMsg("无法确认当前登录会话归属，请重新发送验证码登录。");
          }
          return;
        }
        if (!sessionEmail) {
          setVerifiedSessionRetry(null);
          setErrorMsg("登录会话已过期，请重新发送验证码登录。");
          return;
        }
        verifiedCookieEmail = normalizePendingOtpEmail(sessionEmail);
      }

      if (verifiedCookieEmail !== expectedEmail) {
        setVerifiedSessionRetry(null);
        setErrorMsg("当前浏览器会话已切换至其他邮箱，请重新发送验证码登录。");
        return;
      }
      if (
        verifiedSessionRetry.accountId !== undefined &&
        verifiedSessionRetry.accountId !== null &&
        lookup.accountId !== verifiedSessionRetry.accountId
      ) {
        setVerifiedSessionRetry(null);
        setErrorMsg("当前浏览器会话已变更，请重新发送验证码登录。");
        return;
      }

      await completeVerifiedWebSignIn(client, validated.socketUrl, verifiedSessionRetry.email, lookup);
    } catch (err) {
      if (err instanceof AccountHttpError && err.status === 401) {
        setVerifiedSessionRetry(null);
        setErrorMsg("登录会话已过期，请重新发送验证码登录。");
      } else {
        setErrorMsg(err instanceof Error ? err.message : "完成登录失败，请稍后重试或重新发送验证码。");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    const trimmedOtp = otp.trim();
    if (!trimmedEmail || !trimmedOtp) return;
    const validated = validatedServerOrError();
    if (!validated) return;

    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    let otpConsumed = false;
    let verifiedEmailForRetry = trimmedEmail;
    let verifiedAccountIdForRetry: string | null | undefined = undefined;
    const retireConsumedOtp = (resolved?: string) => {
      otpConsumed = true;
      if (resolved?.trim()) verifiedEmailForRetry = resolved.trim();
      if (!desktopBridge) {
        retirePendingOtp({ email: trimmedEmail, relayUrl: validated.socketUrl });
        if (resolved && normalizePendingOtpEmail(resolved) !== normalizePendingOtpEmail(trimmedEmail)) {
          retirePendingOtp({ email: resolved, relayUrl: validated.socketUrl });
        }
      }
      setPendingOtp(null);
    };
    try {
      // Packaged Mac native desktop bridge path: Rust core handles resumable first-device staging,
      // Keychain recovery-sync automatic re-login, SQLCipher persistence, and live relay connection.
      if (desktopBridge) {
        const outcome = await desktopBridge.signInDesktopEmailOtp(validated.httpOrigin, trimmedEmail, trimmedOtp);
        setOtp("");
        if (outcome.kind === "signedIn") {
          clearAllPendingOtp();
          setPendingOtp(null);
          onDesktopAuthenticated?.(desktopBridge);
          return;
        }
        enterExistingAccountFallback({
          accountId: outcome.accountId,
          email: outcome.email || trimmedEmail,
          sponsorOnline: outcome.sponsorOnline,
          sponsorReachable: outcome.sponsorReachable,
          pairV1: outcome.pairV1,
          hasPassphraseVault: outcome.hasPassphraseVault,
        });
        return;
      }

      // Standalone browser Web path: email -> verify OTP -> enter workspace directly (ZERO recovery UI).
      // Retire the pending OTP immediately once `POST /api/auth/sign-in/email-otp` succeeds, even if
      // the follow-up `GET /v0/accounts` lookup or device enrollment/WebSocket step fails transiently.
      const client = new WebAccountClient({
        relayUrl: validated.socketUrl,
        allowInsecureLoopback: allowLoopback,
        ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
        ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
      });
      const lookup: AccountLookupResult = await client.verifyEmailOtp(
        trimmedEmail,
        trimmedOtp,
        undefined,
        () => retireConsumedOtp(),
      );
      setOtp("");
      const resolvedEmail = lookup.email ?? trimmedEmail;
      verifiedAccountIdForRetry = lookup.accountId;
      retireConsumedOtp(resolvedEmail);
      await completeVerifiedWebSignIn(client, validated.socketUrl, trimmedEmail, lookup);
    } catch (err) {
      if (otpConsumed) {
        setOtp("");
        setEmail(verifiedEmailForRetry);
        setVerifiedSessionRetry({
          email: verifiedEmailForRetry,
          relayUrl: validated.socketUrl,
          ...(verifiedAccountIdForRetry !== undefined ? { accountId: verifiedAccountIdForRetry } : {}),
        });
        setStep("email");
        const detail = err instanceof Error && err.message ? err.message : "网络连接中断";
        setErrorMsg(`邮箱已验证，但完成登录失败（${detail}）。请重试完成登录，或重新发送验证码。`);
      } else {
        setErrorMsg(err instanceof Error ? err.message : "登录验证失败，请重试。");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUnlockPassphrase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!existingCtx || !passphrase.trim() || desktopBridge) return;
    const client = clientOrError();
    if (!client) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    const submittedPassphrase = passphrase;
    try {
      const recovered = await client.recoverDeviceWithPassphrase({
        accountId: existingCtx.accountId,
        passphrase: submittedPassphrase,
        recoverySync: getRecoverySync(),
      });
      setPassphrase("");
      const keyStore = getKeyStore();
      try {
        await keyStore.clear?.();
        await saveDeviceKeys(keyStore, recovered.device);
        await openAndVerifySession({
          socketUrl: client.socketUrl,
          accountId: recovered.accountId,
          deviceId: recovered.device.device,
          email: existingCtx.email,
          initialDeviceEntries: recovered.list.entries,
        });
      } finally {
        recovered.device.sign.seed.fill(0);
        recovered.device.box.secretKey.fill(0);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "恢复口令解锁失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const handleStartPairing = async () => {
    if (!existingCtx) return;
    const validated = validatedServerOrError();
    if (!validated) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);

    if (desktopBridge) {
      try {
        desktopPairingToastIdsRef.current = new Set(desktopBridge.toasts().map(t => t.id));
        const started = await desktopBridge.startDesktopPairing(
          validated.httpOrigin,
          existingCtx.accountId,
          existingCtx.email,
        );
        setDesktopPairing(started);
        setStatusMsg("请在已登录的 Bosun 设备上核对下方 6 位确认码并点击批准，批准后将自动登录。");
      } catch (err) {
        setDesktopPairing(null);
        setErrorMsg(err instanceof Error ? err.message : "未能联系到已登录设备，请确认另一台设备保持在线后重试。");
      } finally {
        setBusy(false);
      }
      return;
    }

    const client = new WebAccountClient({
      relayUrl: validated.socketUrl,
      allowInsecureLoopback: allowLoopback,
      ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
      ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
    });
    try {
      pairingHandle?.cancel();
      const handle = await client.startSecondaryPairing({
        accountId: existingCtx.accountId,
        recoverySync: getRecoverySync(),
      });
      setPairingHandle(handle);
      if (handle.autoCompleting) {
        setStatusMsg("请在已登录的 Bosun 设备上核对下方 6 位确认码并点击批准，批准后此页面会自动完成登录。");
        setBusy(false);
        void handle
          .waitForCompletion()
          .then(async result => {
            const keyStore = getKeyStore();
            await keyStore.clear?.();
            await saveDeviceKeys(keyStore, handle.device);
            setPairingHandle(null);
            await openAndVerifySession({
              socketUrl: client.socketUrl,
              accountId: existingCtx.accountId,
              deviceId: handle.device.device,
              email: existingCtx.email,
              initialDeviceEntries: result.list.entries,
            });
          })
          .catch(err => {
            setPairingHandle(prev => (prev === handle ? null : prev));
            const code = err instanceof ProtocolError ? err.code : "";
            if (code === "cancelled") return;
            const message =
              code === "declined"
                ? "已登录设备拒绝了此次登录请求。"
                : code === "expired"
                  ? "设备批准请求已过期，请重新发起。"
                  : err instanceof Error
                    ? err.message
                    : "设备批准失败，请重试。";
            setStatusMsg(null);
            setErrorMsg(message);
          });
      } else {
        setStatusMsg("请在已登录的 Bosun 设备上核对下方 6 位确认码，一致后点击确认即可完成加入。");
        setBusy(false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "未能联系到已登录设备，请确认另一台设备保持在线后重试。");
      setBusy(false);
    }
  };

  const handleCancelDesktopPairing = async () => {
    setDesktopPairing(null);
    setStatusMsg(null);
    if (desktopBridge) {
      await desktopBridge.cancelDesktopPairing().catch(() => {});
    }
  };

  const handleConfirmPairing = async (matches: boolean) => {
    if (!pairingHandle || !existingCtx || desktopBridge) return;
    const handle = pairingHandle;
    if (!matches) {
      handle.cancel();
      setPairingHandle(null);
      setStatusMsg(null);
      setErrorMsg("已取消设备批准，安全码不一致时切勿继续。");
      return;
    }
    const client = clientOrError();
    if (!client) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const result = await handle.confirm(true);
      if (!result) {
        setErrorMsg("设备批准未完成，请重试。");
        return;
      }
      const keyStore = getKeyStore();
      await keyStore.clear?.();
      await saveDeviceKeys(keyStore, handle.device);
      setPairingHandle(null);
      await openAndVerifySession({
        socketUrl: client.socketUrl,
        accountId: existingCtx.accountId,
        deviceId: handle.device.device,
        email: existingCtx.email,
        initialDeviceEntries: result.list.entries,
      });
    } catch (err) {
      setPairingHandle(null);
      setErrorMsg(err instanceof Error ? err.message : "设备批准失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const handleManualRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedCode = manualRecoveryCode.trim();
    if (!existingCtx || !trimmedCode) return;
    const validated = validatedServerOrError();
    if (!validated) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      if (desktopBridge) {
        await desktopBridge.recoverDesktopAccountWithCode(
          validated.httpOrigin,
          existingCtx.accountId,
          trimmedCode,
          existingCtx.email,
        );
        setManualRecoveryCode("");
        onDesktopAuthenticated?.(desktopBridge);
        return;
      }
      const client = new WebAccountClient({
        relayUrl: validated.socketUrl,
        allowInsecureLoopback: allowLoopback,
        ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
        ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
      });
      const recovered = await client.recoverDeviceWithRecoveryCode({
        accountId: existingCtx.accountId,
        recoveryCode: trimmedCode,
        recoverySync: getRecoverySync(),
      });
      setManualRecoveryCode("");
      const keyStore = getKeyStore();
      try {
        await keyStore.clear?.();
        await saveDeviceKeys(keyStore, recovered.device);
        await openAndVerifySession({
          socketUrl: client.socketUrl,
          accountId: recovered.accountId,
          deviceId: recovered.device.device,
          email: existingCtx.email,
          initialDeviceEntries: recovered.list.entries,
        });
      } finally {
        recovered.device.sign.seed.fill(0);
        recovered.device.box.secretKey.fill(0);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "恢复密钥验证失败，请检查输入后重试。");
    } finally {
      setBusy(false);
    }
  };

  const resetToEmailStep = () => {
    userInteractedRef.current = true;
    pairingHandle?.cancel();
    setPairingHandle(null);
    if (desktopPairing && desktopBridge) {
      void desktopBridge.cancelDesktopPairing().catch(() => {});
    }
    if (!desktopBridge) {
      clearActivePendingOtp();
      clearActiveOtpRetryCooldown();
      clearPendingDeviceAuthHint();
    }
    setDesktopPairing(null);
    setExistingCtx(null);
    setVerifiedSessionRetry(null);
    setOtp("");
    setPassphrase("");
    setManualRecoveryCode("");
    setManualRecoveryOpen(false);
    setStatusMsg(null);
    setErrorMsg(null);
    setStep("email");
  };

  const customServerActive = !isDefaultServerUrl(urlInput);
  const headingText =
    step === "otp" ? "输入验证码" : step === "existing-account" ? "授权此设备" : "登录 Bosun";
  const emailSendLabel = busy
    ? "发送中…"
    : emailSendCooldownSec > 0
      ? `${emailSendCooldownSec} 秒后重试`
      : resumablePendingForInput && remainingCooldownSeconds(resumablePendingForInput, nowMs) > 0
        ? "继续验证"
        : "发送验证码";
  const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
  const themeToggleLabel = resolvedTheme === "dark" ? "切换浅色模式" : "切换深色模式";
  const pauseToggleLabel = workflowPaused ? "继续动画" : "暂停动画";

  return (
    <div data-testid="signin-screen" className="bosun-signin">
      <div className="bosun-signin__shell">
        <header className="bosun-signin__header">
          <div className="bosun-signin__wordmark">
            <BosunMark size={26} />
            <span>Bosun</span>
          </div>
          <div className="bosun-signin__header-actions">
            <button
              type="button"
              data-testid="signin-theme-toggle"
              className="btn--icon bosun-signin__icon-btn"
              title={themeToggleLabel}
              aria-label={themeToggleLabel}
              onClick={() => setTheme(nextTheme)}
            >
              {resolvedTheme === "dark" ? (
                <Sun size={18} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Moon size={18} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
          </div>
        </header>

        <main className="bosun-signin__main" data-testid="signin-main" data-layout="workflow-left">
          <div className="bosun-signin__panel" data-testid="signin-form-panel">
            <section className="bosun-signin__col">
              <div className="bosun-signin__heading-group">
                <h1 className="bosun-signin__title">{headingText}</h1>
                {step === "email" && (
                  <p className="bosun-signin__subtitle">
                    在手机或其他电脑上继续会话、审批命令。
                    <br />
                    代码和工作树留在本机。
                  </p>
                )}
                {step === "otp" && (
                  <p className="bosun-signin__recipient">
                    <span>已发送至</span>
                    <bdi className="bosun-signin__recipient-email mono" data-testid="signin-otp-email">
                      {email.trim()}
                    </bdi>
                    <button
                      type="button"
                      data-testid="signin-change-email-btn"
                      className="bosun-signin__change-btn"
                      disabled={busy}
                      onClick={resetToEmailStep}
                    >
                      更换邮箱
                    </button>
                  </p>
                )}
                {step === "existing-account" && existingCtx && (
                  <p className="bosun-signin__recipient">
                    <span>账号</span>
                    <bdi className="bosun-signin__recipient-email mono">{existingCtx.email}</bdi>
                  </p>
                )}
              </div>

              {notice && (
                <div role="status" data-testid="signin-notice" className="bosun-signin__notice">
                  <span className="bosun-signin__notice-text">{notice}</span>
                  {canRetryRestore && onRetryRestore && (
                    <button
                      type="button"
                      data-testid="retry-restore-btn"
                      className="btn btn--secondary btn--sm bosun-signin__notice-btn"
                      disabled={busy}
                      onClick={onRetryRestore}
                    >
                      <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
                      <span>重试连接</span>
                    </button>
                  )}
                </div>
              )}

              {step === "email" && (
                <form noValidate onSubmit={handleSendOtp} className="bosun-signin__form">
                  <div className="bosun-signin__field">
                    <label className="bosun-signin__label" htmlFor="signin-email-input">
                      邮箱地址
                    </label>
                    <input
                      ref={emailInputRef}
                      id="signin-email-input"
                      type="email"
                      required
                      readOnly={busy}
                      autoComplete="email"
                      inputMode="email"
                      aria-invalid={Boolean(errorMsg)}
                      aria-describedby={errorMsg ? "signin-inline-error" : undefined}
                      className="field bosun-signin__input"
                      data-testid="signin-email-input"
                      placeholder="you@example.com"
                      value={email}
                      onChange={e => {
                        userInteractedRef.current = true;
                        if (!desktopBridge) clearActiveOtpRetryCooldown();
                        setEmail(e.target.value);
                        if (errorMsg) setErrorMsg(null);
                      }}
                    />
                  </div>

                  {errorMsg && (
                    <p
                      id="signin-inline-error"
                      role="alert"
                      data-testid="signin-error"
                      className="bosun-signin__error"
                    >
                      {errorMsg}
                    </p>
                  )}
                  {statusMsg && (
                    <p role="status" data-testid="signin-status" className="bosun-signin__status">
                      {statusMsg}
                    </p>
                  )}

                  <button
                    type="submit"
                    className="btn btn--primary bosun-signin__submit"
                    data-testid="signin-send-otp-btn"
                    aria-busy={busy || undefined}
                    disabled={busy || !email.trim() || emailSendCooldownSec > 0}
                  >
                    {busy && <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />}
                    <span>{emailSendLabel}</span>
                  </button>

                  {canRetryVerifiedSession ? (
                    <div className="bosun-signin__otp-footer">
                      <button
                        type="button"
                        className="bosun-signin__resume-btn"
                        data-testid="signin-retry-verified-btn"
                        disabled={busy}
                        onClick={() => void handleRetryVerifiedSession()}
                      >
                        重试完成登录
                      </button>
                    </div>
                  ) : resumablePendingForInput ? (
                    <div className="bosun-signin__otp-footer">
                      <button
                        type="button"
                        className="bosun-signin__resume-btn"
                        data-testid="signin-resume-otp-btn"
                        disabled={busy}
                        onClick={handleResumeExistingPending}
                      >
                        已有未过期验证码，直接输入
                      </button>
                    </div>
                  ) : null}
                </form>
              )}

              {step === "otp" && (
                <form noValidate onSubmit={handleVerifyOtp} className="bosun-signin__form">
                  <div className="bosun-signin__field">
                    <label className="bosun-signin__label" htmlFor="signin-otp-input">
                      6 位验证码
                    </label>
                    <input
                      id="signin-otp-input"
                      ref={otpInputRef}
                      type="text"
                      readOnly={busy}
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={6}
                      autoComplete="one-time-code"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-invalid={Boolean(errorMsg)}
                      aria-describedby={errorMsg ? "signin-inline-error" : "signin-otp-hint"}
                      className="field mono tabular bosun-signin__input bosun-signin__otp-input"
                      data-testid="signin-otp-input"
                      value={otp}
                      onChange={e => {
                        setOtp(sanitizeOtpInput(e.target.value));
                        if (errorMsg) setErrorMsg(null);
                      }}
                      onPaste={e => {
                        const pasted = e.clipboardData?.getData("text") ?? "";
                        const digits = sanitizeOtpInput(pasted);
                        if (digits) {
                          e.preventDefault();
                          setOtp(digits);
                          if (errorMsg) setErrorMsg(null);
                        }
                      }}
                    />
                    {errorMsg && (
                      <p
                        id="signin-inline-error"
                        role="alert"
                        data-testid="signin-error"
                        className="bosun-signin__error"
                      >
                        {errorMsg}
                      </p>
                    )}
                    {statusMsg && (
                      <p role="status" data-testid="signin-status" className="bosun-signin__status">
                        {statusMsg}
                      </p>
                    )}
                  </div>

                  <button
                    type="submit"
                    className="btn btn--primary bosun-signin__submit"
                    data-testid="signin-verify-otp-btn"
                    aria-busy={busy || undefined}
                    disabled={busy || otp.length !== 6}
                  >
                    {busy && <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />}
                    <span>{busy ? "验证中…" : "验证并登录"}</span>
                  </button>

                  <div className="bosun-signin__otp-footer">
                    <button
                      type="button"
                      className="bosun-signin__resend-btn tabular"
                      data-testid="signin-resend-otp-btn"
                      disabled={busy || resendCooldownSec > 0}
                      onClick={() => void handleResendOtp()}
                    >
                      {resendCooldownSec > 0 ? `${resendCooldownSec} 秒后重发` : "重新发送"}
                    </button>
                    <span id="signin-otp-hint" className="bosun-signin__otp-hint">
                      未收到邮件可检查垃圾箱
                    </span>
                  </div>
                </form>
              )}

              {step === "existing-account" && existingCtx && (
                <div data-testid="signin-existing-account" className="bosun-signin__existing">
                  <p className="bosun-signin__existing-desc">
                    此账号已在其他设备启用端到端加密。本设备未找到本地同步密钥，请选择一种方式验证并保留原有数据。
                  </p>

                  {!desktopBridge && existingCtx.hasPassphraseVault && (
                    <form
                      onSubmit={handleUnlockPassphrase}
                      data-testid="signin-passphrase-form"
                      className="bosun-signin__form"
                    >
                      <div className="bosun-signin__field">
                        <label className="bosun-signin__label" htmlFor="signin-passphrase-input">
                          恢复口令
                        </label>
                        <input
                          id="signin-passphrase-input"
                          type="password"
                          autoComplete="current-password"
                          className="field bosun-signin__input"
                          data-testid="signin-passphrase-input"
                          placeholder="输入你设置的恢复口令"
                          value={passphrase}
                          onChange={e => setPassphrase(e.target.value)}
                        />
                      </div>
                      <button
                        type="submit"
                        className="btn btn--primary bosun-signin__submit"
                        data-testid="signin-passphrase-submit-btn"
                        aria-busy={busy || undefined}
                        disabled={busy || !passphrase.trim()}
                      >
                        {busy ? (
                          <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />
                        ) : (
                          <Lock size={15} strokeWidth={1.8} aria-hidden="true" />
                        )}
                        <span>{busy ? "解锁中…" : "使用口令解锁并登录"}</span>
                      </button>
                    </form>
                  )}

                  {existingCtx.sponsorReachable || existingCtx.sponsorOnline ? (
                    <div className="bosun-signin__stack">
                      {desktopPairing ? (
                        <>
                          <div data-testid="signin-pair-sas" className="bosun-signin__sas-panel">
                            <div className="bosun-signin__sas-label">6 位确认码</div>
                            <div className="bosun-signin__sas-code mono tabular">{desktopPairing.sas}</div>
                          </div>
                          <button
                            type="button"
                            className="btn btn--secondary bosun-signin__secondary-btn"
                            data-testid="signin-pair-cancel-btn"
                            disabled={busy}
                            onClick={() => void handleCancelDesktopPairing()}
                          >
                            <X size={15} strokeWidth={1.8} aria-hidden="true" />
                            <span>取消等待</span>
                          </button>
                        </>
                      ) : pairingHandle ? (
                        <>
                          <div data-testid="signin-pair-sas" className="bosun-signin__sas-panel">
                            <div className="bosun-signin__sas-label">6 位确认码</div>
                            <div className="bosun-signin__sas-code mono tabular">{pairingHandle.sas}</div>
                          </div>
                          {pairingHandle.autoCompleting ? (
                            <button
                              type="button"
                              className="btn btn--secondary bosun-signin__secondary-btn"
                              data-testid="signin-pair-cancel-btn"
                              disabled={busy}
                              onClick={() => void handleConfirmPairing(false)}
                            >
                              <X size={15} strokeWidth={1.8} aria-hidden="true" />
                              <span>取消等待</span>
                            </button>
                          ) : (
                            <div className="bosun-signin__action-row">
                              <button
                                type="button"
                                className="btn btn--primary bosun-signin__submit bosun-signin__action-grow"
                                data-testid="signin-pair-confirm-btn"
                                aria-busy={busy || undefined}
                                disabled={busy}
                                onClick={() => void handleConfirmPairing(true)}
                              >
                                {busy ? (
                                  <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />
                                ) : (
                                  <Check size={15} strokeWidth={1.8} aria-hidden="true" />
                                )}
                                <span>{busy ? "正在加入…" : "确认码一致，完成授权"}</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn--secondary bosun-signin__secondary-btn"
                                data-testid="signin-pair-cancel-btn"
                                disabled={busy}
                                onClick={() => void handleConfirmPairing(false)}
                              >
                                <X size={15} strokeWidth={1.8} aria-hidden="true" />
                                <span>取消</span>
                              </button>
                            </div>
                          )}
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--primary bosun-signin__submit"
                          data-testid="signin-pair-start-btn"
                          aria-busy={busy || undefined}
                          disabled={busy}
                          onClick={() => void handleStartPairing()}
                        >
                          {busy ? (
                            <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />
                          ) : (
                            <Smartphone size={15} strokeWidth={1.8} aria-hidden="true" />
                          )}
                          <span>{busy ? "正在联系已登录设备…" : "向已登录设备请求批准"}</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <div data-testid="signin-no-online-sponsor" className="bosun-signin__panel-note">
                      未检测到其他在线的已登录设备。请打开已登录的设备保持在线后重新验证邮箱，或使用下方恢复密钥导入。
                    </div>
                  )}

                  <div className="bosun-signin__stack">
                    <button
                      type="button"
                      data-testid="signin-manual-recovery-toggle"
                      aria-expanded={manualRecoveryOpen}
                      className="bosun-signin__disclosure"
                      onClick={() => setManualRecoveryOpen(v => !v)}
                    >
                      {manualRecoveryOpen ? (
                        <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      <KeyRound size={14} strokeWidth={1.8} aria-hidden="true" />
                      <span>使用已有恢复密钥导入</span>
                    </button>

                    {manualRecoveryOpen && (
                      <form
                        onSubmit={handleManualRecovery}
                        data-testid="signin-manual-recovery-form"
                        className="bosun-signin__form"
                      >
                        <input
                          type="password"
                          autoComplete="off"
                          aria-label="恢复密钥"
                          className="field mono bosun-signin__input"
                          data-testid="signin-manual-recovery-input"
                          placeholder="输入此账号的恢复密钥"
                          value={manualRecoveryCode}
                          onChange={e => setManualRecoveryCode(e.target.value)}
                        />
                        <button
                          type="submit"
                          className="btn btn--primary bosun-signin__submit"
                          data-testid="signin-manual-recovery-btn"
                          aria-busy={busy || undefined}
                          disabled={busy || !manualRecoveryCode.trim()}
                        >
                          {busy && <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />}
                          <span>{busy ? "正在恢复…" : "验证密钥并登录"}</span>
                        </button>
                      </form>
                    )}
                  </div>

                  {statusMsg && (
                    <p role="status" data-testid="signin-status" className="bosun-signin__status">
                      {statusMsg}
                    </p>
                  )}
                  {errorMsg && (
                    <p
                      id="signin-inline-error"
                      role="alert"
                      data-testid="signin-error"
                      className="bosun-signin__error"
                    >
                      {errorMsg}
                    </p>
                  )}

                  <button
                    type="button"
                    className="btn btn--secondary btn--sm bosun-signin__secondary-btn"
                    data-testid="signin-back-to-email-btn"
                    disabled={busy}
                    onClick={resetToEmailStep}
                  >
                    <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>返回重新输入邮箱</span>
                  </button>
                </div>
              )}

              {/* Compact collapsed Advanced controls; custom server URL renders ONLY when expanded. */}
              <div className="bosun-signin__meta">
                <button
                  type="button"
                  data-testid="signin-advanced-toggle"
                  aria-expanded={advancedOpen}
                  className="bosun-signin__advanced-toggle"
                  onClick={() => setAdvancedOpen(v => !v)}
                >
                  {advancedOpen ? (
                    <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <span>高级设置</span>
                </button>

                {advancedOpen && (
                  <div className="bosun-signin__advanced-panel">
                    <div className="bosun-signin__field">
                      <div className="bosun-signin__field-head">
                        <label className="bosun-signin__label" htmlFor="signin-relay-url-input">
                          自定义服务器地址
                        </label>
                        {customServerActive && (
                          <button
                            type="button"
                            className="bosun-signin__reset-server"
                            onClick={() => setUrlInput(DEFAULT_RELAY_URL)}
                          >
                            恢复默认
                          </button>
                        )}
                      </div>
                      <input
                        id="signin-relay-url-input"
                        type="text"
                        className="field mono bosun-signin__input"
                        data-testid="relay-url-input"
                        value={urlInput}
                        onChange={e => {
                          userInteractedRef.current = true;
                          setUrlInput(e.target.value);
                        }}
                        placeholder="https://relay.bosun.sh"
                      />
                    </div>
                    <p data-testid="signin-advanced-privacy-note" className="bosun-signin__privacy-note">
                      对话内容与操作审批仅在已授权设备间加密传输，中继服务器无法读取明文。可在登录后于设置中查看完整说明。
                    </p>
                  </div>
                )}

                {onReturnToNativeLocal && (
                  <button
                    type="button"
                    className="btn btn--secondary bosun-signin__secondary-btn bosun-signin__native-return"
                    data-testid="return-native-local-btn"
                    onClick={onReturnToNativeLocal}
                  >
                    <ArrowLeft size={15} strokeWidth={1.8} aria-hidden="true" />
                    <span>返回本机桌面工作区</span>
                  </button>
                )}
              </div>
            </section>
          </div>

          <aside className="bosun-signin__visual" data-testid="signin-workflow-visual">
            <SignInWorkflowGraphic paused={workflowPaused} reducedMotion={reducedMotion} />
          </aside>
        </main>

        <footer className="bosun-signin__bottom">
          {!reducedMotion && (
            <button
              type="button"
              data-testid="signin-workflow-pause"
              className="btn--icon bosun-signin__icon-btn bosun-signin__pause-btn"
              aria-pressed={workflowPaused}
              aria-label={pauseToggleLabel}
              title={pauseToggleLabel}
              onClick={() => setWorkflowPaused(v => !v)}
            >
              {workflowPaused ? (
                <Play size={18} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Pause size={18} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
