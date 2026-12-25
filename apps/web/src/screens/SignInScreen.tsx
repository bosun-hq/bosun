import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  ExternalLink,
  Loader2,
  Moon,
  RefreshCw,
  Smartphone,
  Sun,
} from "lucide-react";
import {
  AccountHttpError,
  accountErrorText,
  clearActiveOtpRetryCooldown,
  clearActivePendingOtp,
  clearAllPendingOtp,
  clearOtpRetryCooldown,
  createAccountLocalStore,
  createPendingOtpRecord,
  DEFAULT_RELAY_URL,
  DesktopBridgeDataSource,
  IndexedDbLocalStore,
  isNoSponsorError,
  localMachineErrorText,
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
  type LeftCopies,
  type FetchLike,
  type OAuthProvider,
  type OtpRetryCooldownRecord,
  type PendingOtpRecord,
  type RecoverySyncKeyStore,
  type SecondaryPairingHandle,
  type WebLocalStore,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { SPONSOR_POLL_INTERVAL_MS } from "../components/AccountApproval.tsx";
import { Bullets, Button, Modal } from "../components/kit.tsx";
import { AccountSwitchDialog } from "../components/AccountSwitchDialog.tsx";
import { LeftCopiesNotice } from "../components/LeftCopiesNotice.tsx";
import { SignInPoster } from "../components/SignInPoster.tsx";
import { mobileShell } from "../mobile/shell.ts";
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
  /** Leaves for the provider's page; defaults to `location.assign`. */
  navigate?: (url: string) => void;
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
}

type SignInStep = "email" | "otp" | "oauth" | "existing-account";

const OAUTH_PROVIDER_LABEL: Record<OAuthProvider, string> = { github: "GitHub", google: "Google" };
const OAUTH_POLL_INTERVAL_MS = 2_000;

/** The desktop's attempt as the screen tracks it. The poll secret stays inside the Rust core. */
interface OAuthFlow {
  provider: OAuthProvider;
  expiresAtMs: number;
}

/** Marks this tab as waiting for the provider to send it back; it holds no secret. */
const OAUTH_RETURN_KEY = "bosun:oauth-return";

interface OAuthReturn {
  provider: OAuthProvider;
  relayUrl: string;
  /** Repeated in the return address, so that going Back does not count as having signed in. */
  attempt: string;
  failed: boolean;
}

/** Reads and clears the marker, so a reload or a second tab never repeats the sign-in. */
function takeOAuthReturn(): OAuthReturn | null {
  if (typeof window === "undefined") return null;
  try {
    const signin = new URLSearchParams(window.location.search).get("signin");
    if (signin) window.history.replaceState(window.history.state, "", window.location.origin + window.location.pathname);
    const failed = signin === "failed";
    const stored = JSON.parse(window.sessionStorage.getItem(OAUTH_RETURN_KEY) ?? "null") as Omit<OAuthReturn, "failed"> | null;
    window.sessionStorage.removeItem(OAUTH_RETURN_KEY);
    if (!stored?.relayUrl || !(stored.provider in OAUTH_PROVIDER_LABEL)) return null;
    return failed || (signin && signin === stored.attempt) ? { ...stored, failed } : null;
  } catch {
    return null;
  }
}

/** The Rust core and the return link carry the code; the account service's web answers have it as the message. */
function oauthErrorCode(err: unknown): string {
  if (err instanceof AccountHttpError && err.code !== "http_error") return err.code;
  const raw = err instanceof Error ? err.message : "";
  const fromCore = /^OAuth sign-in failed \(([A-Za-z0-9_-]+)\)/.exec(raw);
  if (fromCore?.[1]) return fromCore[1];
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : "";
}

function oauthErrorMessage(err: unknown, provider: OAuthProvider): string {
  const label = OAUTH_PROVIDER_LABEL[provider];
  const raw = err instanceof Error ? err.message : "";
  switch (oauthErrorCode(err)) {
    case "account_disabled":
      return "这个账号已停用。";
    case "expired":
    case "invalid_code":
    case "no_pending":
      return `${label} 登录请求已过期，请重新发起。`;
    case "cancelled":
      return `${label} 登录已取消。`;
    case "oauth_failed":
      return `${label} 授权没有完成，可能被取消了。请再试一次。`;
    case "unavailable":
    case "provider_unavailable":
    case "invalid_provider":
      return `这个服务器没有启用 ${label} 登录。`;
    default:
      break;
  }
  if (err instanceof AccountHttpError && err.status === 429) return "请求太频繁，请稍等几秒再试。";
  if (/browser/i.test(raw)) return `没能打开浏览器，请检查服务器地址后重试。`;
  return accountErrorText(err, `${label} 登录失败，请重试。`);
}

const NO_SPONSOR_STATUS = "还是没有检测到在线的设备。";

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
  leftCopies,
  canRetryRestore,
  onRetryRestore,
  authServices,
  desktopBridge,
  onAuthenticated,
  onDesktopAuthenticated,
  onReturnToNativeLocal,
  onUseLocally,
}: {
  notice?: string | null;
  /** Conversations still stored here of an account that took this device out. */
  leftCopies?: LeftCopies;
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
  /** Works on this computer without an account, or while a sign-in waits for another device. Desktop only. */
  onUseLocally?: () => Promise<void>;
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
  const [oauthReturn] = useState(() => (desktopBridge ? null : takeOAuthReturn()));
  const [finishingOAuth, setFinishingOAuth] = useState<OAuthProvider | null>(oauthReturn && !oauthReturn.failed ? oauthReturn.provider : null);
  const finishingOAuthRef = useRef(false);
  const [email, setEmail] = useState(() => initialPending?.email ?? initialRetryCooldown?.email ?? "");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<SignInStep>(() => (initialPending ? "otp" : "email"));
  const [pendingOtp, setPendingOtp] = useState<PendingOtpRecord | null>(() => initialPending);
  const [desktopSendCooldown, setDesktopSendCooldown] = useState<OtpRetryCooldownRecord | null>(null);
  const [verifiedSessionRetry, setVerifiedSessionRetry] = useState<{
    email: string;
    relayUrl: string;
    accountId?: string | null;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [existingCtx, setExistingCtx] = useState<ExistingAccountContext | null>(null);
  const [providers, setProviders] = useState<{ github: boolean; google: boolean } | null>(null);
  const [oauth, setOauth] = useState<OAuthFlow | null>(null);
  const oauthPollBusyRef = useRef(false);
  const autoPairRef = useRef(false);
  const [pairingHandle, setPairingHandle] = useState<SecondaryPairingHandle | null>(null);
  const [desktopPairing, setDesktopPairing] = useState<DesktopPairingStarted | null>(null);
  const desktopPairingToastIdsRef = useRef<Set<string>>(new Set());
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(() =>
    oauthReturn?.failed ? oauthErrorMessage(new Error("oauth_failed"), oauthReturn.provider) : null,
  );
  const [busy, setBusy] = useState(false);
  const [startingLocal, setStartingLocal] = useState(false);
  const [workflowPaused, setWorkflowPaused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => readReducedMotionPreference());

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const otpInputRef = useRef<HTMLInputElement | null>(null);
  const prevStepRef = useRef<SignInStep>(step);
  const userInteractedRef = useRef(Boolean(oauthReturn));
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
      if (desktopBridge.authStateKind() === "signed_in" && !desktopBridge.accountRefusal()) {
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
      setErrorMsg(accountErrorText(err, "服务地址无效"));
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
    opts?: { relayUrl?: string; verifiedEmail?: string; requestApproval?: boolean },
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
    setOauth(null);
    // A fresh sign-in asks the other device straight away; a reload of this step waits for a click.
    autoPairRef.current = Boolean(opts?.requestApproval) && (ctx.sponsorReachable || ctx.sponsorOnline);
    setStep("existing-account");
    setStatusMsg(null);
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
        setErrorMsg(accountErrorText(err, "验证码发送失败，请检查网络或服务地址设置。"));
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
        setErrorMsg(accountErrorText(err, "重新发送失败，请稍后重试。"));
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
      },
      { relayUrl: validatedSocketUrl, verifiedEmail: submittedEmail, requestApproval: true },
    );
  };

  const [leaving, setLeaving] = useState(false);
  const handleUseLocally = async () => {
    if (!onUseLocally || busy) return;
    setBusy(true);
    setStartingLocal(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await onUseLocally();
    } catch (err) {
      setErrorMsg(localMachineErrorText((err as { code?: string }).code) ?? "没能在这台电脑上启动，请重试。");
      setBusy(false);
      setStartingLocal(false);
    }
  };

  /** The approval can wait: the person goes on with this computer, unless it cannot be used without the account. */
  const enterLocalOrFallback = async (ctx: ExistingAccountContext) => {
    // That would delete the copies of the refused account, which only the person decides.
    if (onUseLocally && !leftCopies) {
      try {
        await onUseLocally();
        return;
      } catch {
        // The approval is the only way in then.
      }
    }
    enterExistingAccountFallback(ctx, { requestApproval: true });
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
        setErrorMsg(accountErrorText(err, "完成登录失败，请稍后重试或重新发送验证码。"));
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
        await enterLocalOrFallback({
          accountId: outcome.accountId,
          email: outcome.email || trimmedEmail,
          sponsorOnline: outcome.sponsorOnline,
          sponsorReachable: outcome.sponsorReachable,
          pairV1: outcome.pairV1,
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
        const detail = accountErrorText(err, "请稍后再试").replace(/。$/, "");
        setErrorMsg(`邮箱已验证，但完成登录失败（${detail}）。请重试完成登录，或重新发送验证码。`);
      } else {
        setErrorMsg(accountErrorText(err, "登录验证失败，请重试。"));
      }
    } finally {
      setBusy(false);
    }
  };

  /** The device that was there is gone: back to waiting for one. */
  const noteNoSponsor = (err: unknown): boolean => {
    if (!isNoSponsorError(err)) return false;
    setExistingCtx(ctx => ctx && { ...ctx, sponsorOnline: false, sponsorReachable: false });
    setStatusMsg(NO_SPONSOR_STATUS);
    return true;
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
      } catch (err) {
        setDesktopPairing(null);
        if (!noteNoSponsor(err)) setErrorMsg(accountErrorText(err, "未能联系到已登录设备，请确认另一台设备保持在线后重试。"));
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
            setStatusMsg(null);
            setErrorMsg(accountErrorText(err, "设备批准失败，请重试。"));
          });
      } else {
        setBusy(false);
      }
    } catch (err) {
      if (!noteNoSponsor(err)) {
        setErrorMsg(accountErrorText(err, "未能联系到已登录设备，请确认另一台设备保持在线后重试。"));
      }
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
      setErrorMsg(accountErrorText(err, "设备批准失败，请重试。"));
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
    if (oauth && desktopBridge) {
      void desktopBridge.cancelDesktopOAuth().catch(() => {});
    }
    autoPairRef.current = false;
    setOauth(null);
    setOtp("");
    setStatusMsg(null);
    setErrorMsg(null);
    setStep("email");
  };

  const webClientFor = (socketUrl: string) =>
    new WebAccountClient({
      relayUrl: socketUrl,
      allowInsecureLoopback: allowLoopback,
      ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
      ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
    });

  // Which sign-in methods the chosen server offers. The GitHub / Google rows only render once the
  // server has said it supports them, so nobody is sent to a provider page that answers 404.
  const providersLoadedOnceRef = useRef(false);
  useEffect(() => {
    let validated: { socketUrl: string; httpOrigin: string };
    try {
      validated = validateRelayUrl(urlInput, allowLoopback);
    } catch {
      setProviders(null);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const delay = providersLoadedOnceRef.current ? 300 : 0;
    providersLoadedOnceRef.current = true;
    const timer = window.setTimeout(() => {
      const load = desktopBridge
        ? desktopBridge.desktopAuthProviders(validated.httpOrigin)
        : webClientFor(validated.socketUrl).fetchProviders(controller.signal);
      void load
        .then(result => {
          if (!cancelled) setProviders({ github: result.github, google: result.google });
        })
        .catch(() => {
          if (!cancelled) setProviders(null);
        });
    }, delay);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
    // `authServices` is stable for the lifetime of the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlInput, allowLoopback, desktopBridge]);

  const handleStartOAuth = async (provider: OAuthProvider) => {
    if (busy) return;
    userInteractedRef.current = true;
    clearPendingDeviceAuthHint();
    const validated = validatedServerOrError();
    if (!validated) return;
    setErrorMsg(null);
    setStatusMsg(null);
    setVerifiedSessionRetry(null);

    if (desktopBridge) {
      // The Rust core creates the secret, opens the system browser and remembers the attempt.
      setBusy(true);
      try {
        const started = await desktopBridge.startDesktopOAuth(validated.httpOrigin, provider);
        setOauth({ provider, expiresAtMs: started.expiresAtMs });
        setNowMs(Date.now());
        setStep("oauth");
      } catch (err) {
        setErrorMsg(oauthErrorMessage(err, provider));
      } finally {
        setBusy(false);
      }
      return;
    }

    const shell = mobileShell();
    if (!shell) {
      // Browser: this tab goes to the provider and Better Auth sends it back signed in.
      setBusy(true);
      try {
        const home = window.location.origin + window.location.pathname;
        const attempt = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
        const target = await webClientFor(validated.socketUrl)
          .startOAuthRedirect(provider, `${home}?signin=${attempt}`, `${home}?signin=failed`);
        window.sessionStorage.setItem(OAUTH_RETURN_KEY, JSON.stringify({ provider, relayUrl: validated.socketUrl, attempt }));
        (authServices?.navigate ?? (url => window.location.assign(url)))(target);
      } catch (err) {
        setErrorMsg(oauthErrorMessage(err, provider));
        setBusy(false);
      }
      return;
    }

    // iOS app: the system's authentication sheet runs the sign-in and hands its result to this app only.
    setBusy(true);
    try {
      const client = webClientFor(validated.socketUrl);
      const attempt = client.createOAuthAttempt(provider);
      const returned = await shell.signIn(attempt.startUrl);
      // The person closed the sheet, which needs no message.
      if (returned === null) return;
      setFinishingOAuth(provider);
      await client.redeemOAuthReturn(attempt, returned);
      await finishWebOAuth(provider, validated.socketUrl);
    } catch (err) {
      setErrorMsg(oauthErrorMessage(err, provider));
    } finally {
      setFinishingOAuth(null);
      setBusy(false);
    }
  };

  /** The session cookie is set, so this continues exactly like a verified email code. */
  const finishWebOAuth = async (provider: OAuthProvider, relayUrl: string) => {
    let verifiedEmail: string | null = null;
    let lookup: AccountLookupResult | null = null;
    try {
      const client = webClientFor(relayUrl);
      verifiedEmail = await client.lookupSessionEmail();
      if (!verifiedEmail) throw new Error("oauth_failed");
      setEmail(verifiedEmail);
      lookup = await client.lookupAccount();
      await completeVerifiedWebSignIn(client, relayUrl, verifiedEmail, lookup);
    } catch (err) {
      if (verifiedEmail) {
        setVerifiedSessionRetry({ email: verifiedEmail, relayUrl, ...(lookup ? { accountId: lookup.accountId } : {}) });
        const detail = accountErrorText(err, "请稍后再试").replace(/。$/, "");
        setErrorMsg(`${OAUTH_PROVIDER_LABEL[provider]} 已验证，但完成登录失败（${detail}）。请重试完成登录。`);
      } else {
        setErrorMsg(oauthErrorMessage(err, provider));
      }
    }
  };

  // Pressing Back on the provider's page can restore this one exactly as it was left.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // Back from the provider in a browser.
  useEffect(() => {
    if (!oauthReturn || oauthReturn.failed || finishingOAuthRef.current) return;
    finishingOAuthRef.current = true;
    setUrlInput(oauthReturn.relayUrl);
    void finishWebOAuth(oauthReturn.provider, oauthReturn.relayUrl).finally(() => setFinishingOAuth(null));
    // Runs once, for the return this screen was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCancelOAuth = () => {
    if (oauth && desktopBridge) {
      void desktopBridge.cancelDesktopOAuth().catch(() => {});
    }
    setOauth(null);
    setStatusMsg(null);
    setErrorMsg(null);
    setStep("email");
  };

  const handleReopenOAuth = async () => {
    if (!oauth || !desktopBridge) return;
    try {
      await desktopBridge.reopenDesktopOAuth();
    } catch (err) {
      setErrorMsg(oauthErrorMessage(err, oauth.provider));
    }
  };

  // While the person is in the system browser, ask the Rust core every two seconds (and as soon as this
  // window regains focus) whether the attempt has finished.
  useEffect(() => {
    if (step !== "oauth" || !oauth || !desktopBridge) return;
    const flow = oauth;
    let cancelled = false;

    const stopWithError = (message: string) => {
      void desktopBridge.cancelDesktopOAuth().catch(() => {});
      setOauth(null);
      setStatusMsg(null);
      setErrorMsg(message);
      setStep("email");
    };

    const tick = async () => {
      if (cancelled || oauthPollBusyRef.current) return;
      const now = Date.now();
      setNowMs(now);
      if (now >= flow.expiresAtMs) {
        stopWithError(`${OAUTH_PROVIDER_LABEL[flow.provider]} 登录请求已过期，请重新发起。`);
        return;
      }
      oauthPollBusyRef.current = true;
      try {
        const outcome = await desktopBridge.pollDesktopOAuth();
        if (cancelled || outcome.kind === "pending") return;
        if (outcome.kind === "signedIn") {
          clearAllPendingOtp();
          setPendingOtp(null);
          setOauth(null);
          onDesktopAuthenticated?.(desktopBridge);
          return;
        }
        if (outcome.email) setEmail(outcome.email);
        await enterLocalOrFallback({
          accountId: outcome.accountId,
          email: outcome.email,
          sponsorOnline: outcome.sponsorOnline,
          sponsorReachable: outcome.sponsorReachable,
          pairV1: outcome.pairV1,
        });
      } catch (err) {
        // The core already reports a dropped connection or a throttled poll as "pending", so any error ends the attempt.
        if (!cancelled) stopWithError(oauthErrorMessage(err, flow.provider));
      } finally {
        oauthPollBusyRef.current = false;
      }
    };

    const onVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void tick();
    };
    void tick();
    const id = window.setInterval(() => void tick(), OAUTH_POLL_INTERVAL_MS);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // The poll closes over the handlers of the render that started this attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, oauth, desktopBridge]);

  // Straight after a fresh sign-in on a new device, send the approval request without a second click.
  useEffect(() => {
    if (step !== "existing-account" || !existingCtx || busy || !autoPairRef.current) return;
    autoPairRef.current = false;
    if (pairingHandle || desktopPairing) return;
    void handleStartPairing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, existingCtx, busy, pairingHandle, desktopPairing]);

  /** Whether a device that can approve this one is there now. Throws when this sign-in no longer holds. */
  const lookupSponsors = async (ctx: ExistingAccountContext): Promise<ExistingAccountContext> => {
    if (desktopBridge) return { ...ctx, ...(await desktopBridge.checkDesktopSponsors()) };
    const validated = validateRelayUrl(urlInput, allowLoopback);
    const lookup = await new WebAccountClient({
      relayUrl: validated.socketUrl,
      allowInsecureLoopback: allowLoopback,
      ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
      ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
    }).lookupAccount();
    if (!lookup.accountId || lookup.accountId !== ctx.accountId) {
      throw new ProtocolError("account_changed", "登录会话已变更，请重新登录。");
    }
    return {
      ...ctx,
      sponsorOnline: lookup.sponsorOnline,
      sponsorReachable: lookup.sponsorReachable,
      pairV1: lookup.pairV1,
    };
  };

  const applySponsors = (next: ExistingAccountContext): boolean => {
    const found = next.sponsorReachable || next.sponsorOnline;
    if (found) {
      autoPairRef.current = true;
      setStatusMsg(null);
      setExistingCtx(next);
    }
    return found;
  };

  const handleRecheckDevices = async () => {
    if (!existingCtx || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      if (!applySponsors(await lookupSponsors(existingCtx))) setStatusMsg(NO_SPONSOR_STATUS);
    } catch (err) {
      setErrorMsg(accountErrorText(err, "检查失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  // While no device can approve this one, look again on its own: opening Bosun elsewhere is then enough.
  const waitingForSponsor =
    step === "existing-account" &&
    Boolean(existingCtx) &&
    !existingCtx?.sponsorOnline &&
    !existingCtx?.sponsorReachable &&
    !pairingHandle &&
    !desktopPairing;
  useEffect(() => {
    if (!waitingForSponsor || busy || !existingCtx) return;
    let cancelled = false;
    let asking = false;
    const id = window.setInterval(() => {
      // Also while hidden: the person is in the other window, opening Bosun there.
      if (asking) return;
      asking = true;
      lookupSponsors(existingCtx)
        .then(next => {
          if (!cancelled && applySponsors(next)) setErrorMsg(null);
        })
        .catch(err => {
          // A dropped connection stays quiet here; the button reports it.
          if (!cancelled && err instanceof AccountHttpError && err.status === 401) {
            setErrorMsg(accountErrorText(err, "登录会话已过期，请重新登录。"));
          }
        })
        .finally(() => {
          asking = false;
        });
    }, SPONSOR_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
    // The timer uses the handlers of the render that started it; the server cannot change on this step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingForSponsor, busy, existingCtx]);

  const customServerActive = !isDefaultServerUrl(urlInput);
  const serverLabel = (() => {
    // Falls back to the build's own default service, which custom builds replace.
    const trimmed = urlInput.trim() || DEFAULT_RELAY_URL;
    try {
      return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).host || trimmed;
    } catch {
      return trimmed;
    }
  })();
  const headingText =
    step === "otp"
      ? "输入验证码"
      : step === "oauth"
        ? "在浏览器里完成登录"
        : step === "existing-account"
          ? "授权这台设备"
          : finishingOAuth
            ? "正在登录"
            : "登录 Bosun";
  const emailSendLabel = busy
    ? "发送中…"
    : emailSendCooldownSec > 0
      ? `${emailSendCooldownSec} 秒后重试`
      : resumablePendingForInput && remainingCooldownSeconds(resumablePendingForInput, nowMs) > 0
        ? "继续验证"
        : "发送验证码";
  const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
  const themeToggleLabel = resolvedTheme === "dark" ? "切换浅色模式" : "切换深色模式";
  const hasSocial = Boolean(providers?.github || providers?.google);
  const sponsorAvailable = Boolean(existingCtx && (existingCtx.sponsorReachable || existingCtx.sponsorOnline));
  const activeSas = desktopPairing?.sas ?? pairingHandle?.sas ?? null;
  const oauthLabel = oauth ? OAUTH_PROVIDER_LABEL[oauth.provider] : "";
  const oauthSecondsLeft = oauth ? Math.max(0, Math.ceil((oauth.expiresAtMs - nowMs) / 1000)) : 0;
  const oauthCountdown = `${Math.floor(oauthSecondsLeft / 60)}:${String(oauthSecondsLeft % 60).padStart(2, "0")}`;

  const messages = (
    <>
      {errorMsg && (
        <p id="signin-inline-error" role="alert" data-testid="signin-error" className="bosun-signin__error">
          <CircleAlert size={16} strokeWidth={1.8} aria-hidden="true" />
          <span>{errorMsg}</span>
        </p>
      )}
      {statusMsg && (
        <p role="status" data-testid="signin-status" className="bosun-signin__status">
          {statusMsg}
        </p>
      )}
    </>
  );

  return (
    <div data-testid="signin-screen" className="bosun-signin" data-step={step}>
      <div className="bosun-signin__shell" data-testid="signin-main" data-layout="poster-left">
        <SignInPoster
          reducedMotion={reducedMotion}
          paused={workflowPaused}
          onTogglePaused={() => setWorkflowPaused(v => !v)}
        />

        <div className="bosun-signin__pane" data-testid="signin-form-panel">
          <header className="bosun-signin__header">
            {onReturnToNativeLocal ? (
              <button
                type="button"
                className="bosun-signin__back"
                data-testid="return-native-local-btn"
                onClick={onReturnToNativeLocal}
              >
                <ArrowLeft size={16} strokeWidth={1.8} aria-hidden="true" />
                <span>返回本机工作区</span>
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              data-testid="signin-theme-toggle"
              className="bosun-signin__icon-btn"
              title={themeToggleLabel}
              aria-label={themeToggleLabel}
              onClick={() => setTheme(nextTheme)}
            >
              {resolvedTheme === "dark" ? (
                <Sun size={16} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Moon size={16} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
          </header>

          <main className="bosun-signin__main">
            <section className="bosun-signin__col" key={step}>
              <div className="bosun-signin__heading-group">
                <h1 className="bosun-signin__title">{headingText}</h1>
                {step === "email" && finishingOAuth && (
                  <p role="status" className="bosun-signin__subtitle" data-testid="signin-oauth-finishing">
                    已通过 {OAUTH_PROVIDER_LABEL[finishingOAuth]} 授权，正在打开你的工作区。
                  </p>
                )}
                {step === "email" && !finishingOAuth && (
                  <p className="bosun-signin__subtitle">登录后，会话和审批会同步到你的其他设备。</p>
                )}
                {step === "otp" && (
                  <p className="bosun-signin__recipient">
                    <span>已发送到</span>
                    <bdi className="bosun-signin__recipient-email mono" data-testid="signin-otp-email">
                      {email.trim()}
                    </bdi>
                    <button
                      type="button"
                      data-testid="signin-change-email-btn"
                      className="bosun-signin__link-btn"
                      disabled={busy}
                      onClick={resetToEmailStep}
                    >
                      更换
                    </button>
                  </p>
                )}
                {step === "oauth" && oauth && (
                  <p className="bosun-signin__subtitle">
                    {desktopBridge
                      ? `已在默认浏览器打开 ${oauthLabel} 授权页。授权后会自动回到这里，不用手动切回来。`
                      : `已在新标签页打开 ${oauthLabel} 授权页。授权后回到这个标签页，会自动继续。`}
                  </p>
                )}
                {step === "existing-account" && existingCtx && (
                  <p className="bosun-signin__recipient">
                    <span>账号</span>
                    <bdi className="bosun-signin__recipient-email mono">{existingCtx.email}</bdi>
                    <button
                      type="button"
                      data-testid="signin-back-to-email-btn"
                      className="bosun-signin__link-btn"
                      disabled={busy}
                      onClick={resetToEmailStep}
                    >
                      换一个
                    </button>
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
                      className="bosun-signin__secondary-btn"
                      disabled={busy}
                      onClick={onRetryRestore}
                    >
                      <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
                      <span>重试连接</span>
                    </button>
                  )}
                </div>
              )}

              {leaving && (
                <Modal id="signin-leave-dialog" title="不登录，直接在本机使用？" onClose={() => setLeaving(false)}
                  footer={request => <>
                    <Button testId="signin-leave-cancel" label="取消" variant="tertiary" onClick={request} />
                    <Button testId="signin-leave-confirm" label="删除副本并继续" variant="danger-soft"
                      onClick={() => { setLeaving(false); void handleUseLocally(); }} />
                  </>}>
                  <Bullets lines={["这个账号留在这台电脑上的会话副本会被删除", "在这台电脑上运行过的会话都还在"]} />
                </Modal>
              )}
              {desktopBridge && <AccountSwitchDialog bridge={desktopBridge} />}
              {leftCopies && (
                <LeftCopiesNotice copies={leftCopies} browser={!desktopBridge} busy={busy} />
              )}

              {step === "email" && !finishingOAuth && (
                <div className="bosun-signin__methods">
                  {hasSocial && (
                    <>
                      <div className="bosun-signin__card bosun-signin__providers" data-testid="signin-providers">
                        {(["github", "google"] as const)
                          .filter(provider => providers?.[provider])
                          .map(provider => (
                            <button
                              key={provider}
                              type="button"
                              className="bosun-signin__provider"
                              data-testid={`signin-oauth-${provider}-btn`}
                              disabled={busy}
                              onClick={() => void handleStartOAuth(provider)}
                            >
                              <span>用 {OAUTH_PROVIDER_LABEL[provider]} 继续</span>
                              <ExternalLink size={16} strokeWidth={1.8} aria-hidden="true" />
                            </button>
                          ))}
                      </div>
                      <div className="bosun-signin__divider" role="presentation">
                        <span>或</span>
                      </div>
                    </>
                  )}

                  <form noValidate onSubmit={handleSendOtp} className="bosun-signin__form">
                    <label className="bosun-signin__label" htmlFor="signin-email-input">
                      {hasSocial ? "邮箱验证码" : "邮箱"}
                    </label>
                    <div className="bosun-signin__email-box" data-invalid={errorMsg ? "true" : undefined}>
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
                        className="bosun-signin__email-input"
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
                      <button
                        type="submit"
                        className="bosun-signin__send"
                        data-testid="signin-send-otp-btn"
                        aria-busy={busy || undefined}
                        disabled={busy || !email.trim() || emailSendCooldownSec > 0}
                      >
                        {busy && <Loader2 size={14} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />}
                        <span className="tabular">{emailSendLabel}</span>
                      </button>
                    </div>
                    {messages}
                    {canRetryVerifiedSession ? (
                      <button
                        type="button"
                        className="bosun-signin__link-btn bosun-signin__link-btn--row"
                        data-testid="signin-retry-verified-btn"
                        disabled={busy}
                        onClick={() => void handleRetryVerifiedSession()}
                      >
                        重试完成登录
                      </button>
                    ) : resumablePendingForInput ? (
                      <button
                        type="button"
                        className="bosun-signin__link-btn bosun-signin__link-btn--row"
                        data-testid="signin-resume-otp-btn"
                        disabled={busy}
                        onClick={handleResumeExistingPending}
                      >
                        已有未过期验证码，直接输入
                      </button>
                    ) : null}
                  </form>

                  <p className="bosun-signin__note">
                    {hasSocial
                      ? "第一次登录会自动创建账号。几种方式按邮箱对应同一个账号。"
                      : "第一次登录会自动创建账号，无需密码。"}
                  </p>
                  {onUseLocally && !onReturnToNativeLocal && (
                    <button
                      type="button"
                      className="bosun-signin__link-btn bosun-signin__link-btn--row"
                      data-testid="signin-use-locally-btn"
                      aria-busy={startingLocal || undefined}
                      disabled={busy}
                      onClick={() => { if (leftCopies) setLeaving(true); else void handleUseLocally(); }}
                    >
                      {startingLocal ? "正在启动…" : "先在本机使用"}
                    </button>
                  )}
                </div>
              )}

              {step === "otp" && (
                <form noValidate onSubmit={handleVerifyOtp} className="bosun-signin__form">
                  <div className="bosun-signin__otp" data-invalid={errorMsg ? "true" : undefined}>
                    <label className="sr-only" htmlFor="signin-otp-input">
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
                      className="bosun-signin__otp-input"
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
                    <div className="bosun-signin__otp-cells" aria-hidden="true">
                      {Array.from({ length: 6 }, (_, index) => (
                        <span
                          key={index}
                          className="bosun-signin__otp-cell mono tabular"
                          data-active={index === Math.min(otp.length, 5) ? "true" : undefined}
                          data-filled={index < otp.length ? "true" : undefined}
                        >
                          {otp[index] ?? ""}
                        </span>
                      ))}
                    </div>
                  </div>
                  {messages}
                  <button
                    type="submit"
                    className="bosun-signin__submit"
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
                      className="bosun-signin__link-btn tabular"
                      data-testid="signin-resend-otp-btn"
                      disabled={busy || resendCooldownSec > 0}
                      onClick={() => void handleResendOtp()}
                    >
                      {resendCooldownSec > 0 ? `${resendCooldownSec} 秒后可重新发送` : "重新发送"}
                    </button>
                    <span id="signin-otp-hint" className="bosun-signin__hint">
                      没收到？看看垃圾邮件
                    </span>
                  </div>
                </form>
              )}

              {step === "oauth" && oauth && (
                <div className="bosun-signin__stack" data-testid="signin-oauth-wait">
                  <div className="bosun-signin__card bosun-signin__card--pad">
                    <div className="bosun-signin__wait">
                      <span role="status" className="bosun-signin__wait-text">
                        <span className="bosun-signin__pulse" aria-hidden="true" />
                        等待 {oauthLabel} 授权…
                      </span>
                      <span className="bosun-signin__countdown mono tabular" data-testid="signin-oauth-countdown">
                        {oauthCountdown} 后过期
                      </span>
                    </div>
                    <div className="bosun-signin__rule" />
                    <div className="bosun-signin__actions">
                      <button
                        type="button"
                        className="bosun-signin__secondary-btn"
                        data-testid="signin-oauth-reopen-btn"
                        onClick={() => void handleReopenOAuth()}
                      >
                        <ExternalLink size={16} strokeWidth={1.8} aria-hidden="true" />
                        <span>重新打开浏览器</span>
                      </button>
                      <button
                        type="button"
                        className="bosun-signin__ghost-btn"
                        data-testid="signin-oauth-cancel-btn"
                        onClick={handleCancelOAuth}
                      >
                        取消，换一种方式
                      </button>
                    </div>
                  </div>
                  {messages}
                  <p className="bosun-signin__note">
                    {oauth.provider === "github"
                      ? "Bosun 只读取你的基本资料和邮箱，不会访问你的仓库。"
                      : "Bosun 只读取你的基本资料和邮箱。"}
                  </p>
                </div>
              )}

              {step === "existing-account" && existingCtx && (
                <div data-testid="signin-existing-account" className="bosun-signin__stack">
                  {activeSas ? (
                    <div className="bosun-signin__card bosun-signin__card--pad">
                      <p className="bosun-signin__card-text">
                        已向你的其他设备发出请求。在那台设备上核对这组数字，一致再点批准。
                      </p>
                      <div data-testid="signin-pair-sas" className="bosun-signin__sas mono tabular" aria-label={`确认码 ${activeSas}`}>
                        {activeSas}
                      </div>
                      {pairingHandle && !pairingHandle.autoCompleting && !desktopPairing ? (
                        <div className="bosun-signin__actions">
                          <button
                            type="button"
                            className="bosun-signin__submit bosun-signin__submit--grow"
                            data-testid="signin-pair-confirm-btn"
                            aria-busy={busy || undefined}
                            disabled={busy}
                            onClick={() => void handleConfirmPairing(true)}
                          >
                            {busy ? (
                              <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />
                            ) : (
                              <Check size={16} strokeWidth={1.8} aria-hidden="true" />
                            )}
                            <span>{busy ? "正在加入…" : "数字一致，完成授权"}</span>
                          </button>
                          <button
                            type="button"
                            className="bosun-signin__ghost-btn"
                            data-testid="signin-pair-cancel-btn"
                            disabled={busy}
                            onClick={() => void handleConfirmPairing(false)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div className="bosun-signin__wait">
                          <span role="status" className="bosun-signin__wait-text">
                            <span className="bosun-signin__pulse" aria-hidden="true" />
                            等待另一台设备批准…
                          </span>
                          <button
                            type="button"
                            className="bosun-signin__ghost-btn"
                            data-testid="signin-pair-cancel-btn"
                            disabled={busy}
                            onClick={() =>
                              void (desktopPairing ? handleCancelDesktopPairing() : handleConfirmPairing(false))
                            }
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  ) : sponsorAvailable ? (
                    <div className="bosun-signin__card bosun-signin__card--pad">
                      <div className="bosun-signin__device">
                        <Smartphone size={18} strokeWidth={1.8} aria-hidden="true" />
                        <div className="bosun-signin__device-text">
                          <span className="bosun-signin__device-title">用已登录的设备批准</span>
                          <span className="bosun-signin__device-sub">
                            <span className="bosun-signin__dot" aria-hidden="true" />
                            有设备在线
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="bosun-signin__submit"
                        data-testid="signin-pair-start-btn"
                        aria-busy={busy || undefined}
                        disabled={busy}
                        onClick={() => void handleStartPairing()}
                      >
                        {busy && <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />}
                        <span>{busy ? "正在联系已登录设备…" : "请求批准"}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="bosun-signin__card bosun-signin__card--pad" data-testid="signin-no-online-sponsor">
                      <div className="bosun-signin__device">
                        <Smartphone size={18} strokeWidth={1.8} aria-hidden="true" />
                        <div className="bosun-signin__device-text">
                          <span className="bosun-signin__device-title">没有在线的已登录设备</span>
                          <span className="bosun-signin__device-sub">
                            {desktopBridge || mobileShell() || !/^https?:$/.test(window.location.protocol)
                              ? "在登录过的浏览器里打开 Bosun 网页版"
                              : `在登录过的浏览器里打开 ${window.location.host}`}
                            ，或打开已登录的手机、电脑应用，并保持打开。检测到后会自动发出请求，在那边批准就行。
                          </span>
                        </div>
                      </div>
                      <div className="bosun-signin__rule" />
                      <div className="bosun-signin__actions bosun-signin__actions--end">
                        <button
                          type="button"
                          className="bosun-signin__secondary-btn"
                          data-testid="signin-recheck-btn"
                          aria-busy={busy || undefined}
                          disabled={busy}
                          onClick={() => void handleRecheckDevices()}
                        >
                          {busy ? (
                            <Loader2 size={16} strokeWidth={1.8} className="bosun-spin" aria-hidden="true" />
                          ) : (
                            <RefreshCw size={16} strokeWidth={1.8} aria-hidden="true" />
                          )}
                          <span>重新检查</span>
                        </button>
                      </div>
                    </div>
                  )}
                  {messages}
                  <p className="bosun-signin__note">
                    这个账号的记录是端到端加密的，新设备要由已登录的设备批准一次才能解密。
                    {desktopBridge ? "批准之后，再选择要不要接入这台电脑、使用上面的智能体。" : ""}
                    {activeSas ? "数字对不上就不要批准。" : ""}
                  </p>
                </div>
              )}
            </section>
          </main>

          <footer className="bosun-signin__footer">
            {advancedOpen && (
              <div className="bosun-signin__server-panel">
                <div className="bosun-signin__server-head">
                  <label className="bosun-signin__label" htmlFor="signin-relay-url-input">
                    服务器地址
                  </label>
                  {customServerActive && (
                    <button
                      type="button"
                      className="bosun-signin__link-btn"
                      onClick={() => setUrlInput(DEFAULT_RELAY_URL)}
                    >
                      恢复默认
                    </button>
                  )}
                </div>
                <input
                  id="signin-relay-url-input"
                  type="text"
                  className="bosun-signin__input mono"
                  data-testid="relay-url-input"
                  value={urlInput}
                  onChange={e => {
                    userInteractedRef.current = true;
                    setUrlInput(e.target.value);
                  }}
                  placeholder="https://relay.bosun.sh"
                />
                <p data-testid="signin-advanced-privacy-note" className="bosun-signin__note">
                  对话和审批只在已授权的设备之间加密传输，服务器读不到明文。自建服务器填它的地址即可。
                </p>
              </div>
            )}
            <div className="bosun-signin__server-line">
              <span>服务器</span>
              <span className="bosun-signin__server-host mono">{serverLabel}</span>
              <button
                type="button"
                data-testid="signin-advanced-toggle"
                aria-expanded={advancedOpen}
                className="bosun-signin__link-btn"
                onClick={() => setAdvancedOpen(v => !v)}
              >
                {advancedOpen ? "收起" : "更改"}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </div>
  );
}
