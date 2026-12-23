import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  Server,
  Smartphone,
  X,
} from "lucide-react";
import {
  createAccountLocalStore,
  DEFAULT_RELAY_URL,
  DesktopBridgeDataSource,
  IndexedDbLocalStore,
  loadDeviceKeys,
  prepareAccountLocalStore,
  recoverySyncSlotFor,
  saveDeviceKeys,
  savePersistedWebSession,
  validateRelayUrl,
  WebAccountClient,
  WebDeviceKeys,
  WebLiveSession,
  WebRecoverySyncStore,
  type AccountLookupResult,
  type DesktopPairingStarted,
  type DeviceKeyStore,
  type FetchLike,
  type RecoverySyncKeyStore,
  type SecondaryPairingHandle,
  type WebLocalStore,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { BosunMark } from "../components/Primitives.tsx";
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
  const { relayUrl, setRelayUrl } = usePreferences();
  const initialServerUrl = desktopBridge?.relayUrl || relayUrl || DEFAULT_RELAY_URL;
  const allowLoopback = authServices?.allowInsecureLoopback ?? (Boolean(desktopBridge) || isLoopbackBrowserOrigin());

  const [urlInput, setUrlInput] = useState(initialServerUrl);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<"email" | "otp" | "existing-account">("email");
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

  const keyStoreRef = useRef<DeviceKeyStore | null>(null);
  const recoverySyncRef = useRef<RecoverySyncKeyStore | null>(null);
  const authStoreRef = useRef<WebLocalStore | null>(null);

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

  const enterExistingAccountFallback = (ctx: ExistingAccountContext) => {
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

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail) return;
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
      setStep("otp");
      setOtp("");
      setStatusMsg(`已向 ${trimmedEmail} 发送 6 位验证码。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "验证码发送失败，请检查网络或服务地址设置。");
    } finally {
      setBusy(false);
    }
  };

  const handleResendOtp = async () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || busy) return;
    const validated = validatedServerOrError();
    if (!validated) return;
    setBusy(true);
    setErrorMsg(null);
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
      setStatusMsg(`已重新发送验证码至 ${trimmedEmail}。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "重新发送失败，请稍后重试。");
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
    try {
      // Packaged Mac native desktop bridge path: Rust core handles resumable first-device staging,
      // Keychain recovery-sync automatic re-login, SQLCipher persistence, and live relay connection.
      if (desktopBridge) {
        const outcome = await desktopBridge.signInDesktopEmailOtp(validated.httpOrigin, trimmedEmail, trimmedOtp);
        setOtp("");
        if (outcome.kind === "signedIn") {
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
      const client = new WebAccountClient({
        relayUrl: validated.socketUrl,
        allowInsecureLoopback: allowLoopback,
        ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
        ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
      });
      const lookup: AccountLookupResult = await client.verifyEmailOtp(trimmedEmail, trimmedOtp);
      setOtp("");
      const resolvedEmail = lookup.email ?? trimmedEmail;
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
      //    preserve the account and offer ONLY real account-preserving authorization options.
      enterExistingAccountFallback({
        accountId: lookup.accountId,
        email: resolvedEmail,
        sponsorOnline: lookup.sponsorOnline,
        sponsorReachable: lookup.sponsorReachable,
        pairV1: lookup.pairV1,
        hasPassphraseVault: lookup.hasPassphraseVault,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "登录验证失败，请重试。");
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
    pairingHandle?.cancel();
    setPairingHandle(null);
    if (desktopPairing && desktopBridge) {
      void desktopBridge.cancelDesktopPairing().catch(() => {});
    }
    setDesktopPairing(null);
    setExistingCtx(null);
    setOtp("");
    setPassphrase("");
    setManualRecoveryCode("");
    setManualRecoveryOpen(false);
    setStatusMsg(null);
    setErrorMsg(null);
    setStep("email");
  };

  const customServerActive = !isDefaultServerUrl(urlInput);

  return (
    <div
      data-testid="signin-screen"
      style={{
        minHeight: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(24px + var(--safe-top)) 18px calc(24px + var(--safe-bottom))",
        background: "var(--bg)",
      }}
    >
      <div style={{ width: "100%", maxWidth: 400, display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, textAlign: "center" }}>
          <BosunMark size={38} />
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, color: "var(--title)" }}>
              登录 Bosun
            </h1>
            <p style={{ margin: "4px 0 0", fontSize: 13.5, color: "var(--description)" }}>
              输入邮箱，通过验证码登录
            </p>
          </div>
        </div>

        {notice && (
          <div
            role="status"
            data-testid="signin-notice"
            style={{
              padding: "10px 12px",
              borderRadius: 12,
              border: "1px solid var(--warning-border)",
              background: "var(--warning-bg)",
              color: "var(--warning-fg)",
              fontSize: 12.5,
              lineHeight: 1.5,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>{notice}</span>
            {canRetryRestore && onRetryRestore && (
              <button
                type="button"
                data-testid="retry-restore-btn"
                className="btn btn--secondary btn--sm"
                style={{ flexShrink: 0 }}
                disabled={busy}
                onClick={onRetryRestore}
              >
                <RefreshCw size={13} strokeWidth={1.8} />
                <span>重试连接</span>
              </button>
            )}
          </div>
        )}

        <div className="surface-card" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14 }}>
          {step === "email" && (
            <form onSubmit={handleSendOtp} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>邮箱地址</span>
                <input
                  type="email"
                  required
                  autoComplete="email"
                  className="field"
                  data-testid="signin-email-input"
                  placeholder="you@example.com"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                />
              </label>

              <button
                type="submit"
                className="btn btn--primary"
                data-testid="signin-send-otp-btn"
                disabled={busy || !email.trim()}
              >
                <Mail size={16} strokeWidth={1.8} />
                <span>{busy ? "发送中…" : "继续"}</span>
              </button>
            </form>
          )}

          {step === "otp" && (
            <form onSubmit={handleVerifyOtp} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "8px 10px",
                  borderRadius: 10,
                  background: "var(--bg-medium)",
                  border: "1px solid var(--hairline)",
                  fontSize: 12.5,
                  color: "var(--subtitle)",
                }}
              >
                <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {email.trim()}
                </span>
                <button
                  type="button"
                  data-testid="signin-change-email-btn"
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--link, var(--accent))",
                    fontSize: 12,
                    cursor: "pointer",
                    flexShrink: 0,
                    padding: 0,
                  }}
                  disabled={busy}
                  onClick={resetToEmailStep}
                >
                  更换邮箱
                </button>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>6 位邮箱验证码</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  className="field mono tabular"
                  data-testid="signin-otp-input"
                  placeholder="000000"
                  value={otp}
                  onChange={e => setOtp(e.target.value)}
                />
              </label>

              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="submit"
                  className="btn btn--primary"
                  data-testid="signin-verify-otp-btn"
                  style={{ flex: 1 }}
                  disabled={busy || !otp.trim()}
                >
                  {busy ? "正在登录…" : "验证并登录"}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  data-testid="signin-resend-otp-btn"
                  disabled={busy}
                  onClick={() => void handleResendOtp()}
                >
                  重发
                </button>
              </div>
            </form>
          )}

          {step === "existing-account" && existingCtx && (
            <div data-testid="signin-existing-account" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: "var(--title)" }}>
                  授权此设备访问已有账号
                </div>
                <div style={{ fontSize: 12.5, color: "var(--description)", lineHeight: 1.5 }}>
                  账号 <span className="mono">{existingCtx.email}</span> 已在其他设备启用端到端加密。本设备未找到本地同步密钥，请选择一种方式验证并保留原有数据。
                </div>
              </div>

              {!desktopBridge && existingCtx.hasPassphraseVault && (
                <form
                  onSubmit={handleUnlockPassphrase}
                  data-testid="signin-passphrase-form"
                  style={{ display: "flex", flexDirection: "column", gap: 10 }}
                >
                  <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>恢复口令</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      className="field"
                      data-testid="signin-passphrase-input"
                      placeholder="输入你设置的恢复口令"
                      value={passphrase}
                      onChange={e => setPassphrase(e.target.value)}
                    />
                  </label>
                  <button
                    type="submit"
                    className="btn btn--primary"
                    data-testid="signin-passphrase-submit-btn"
                    disabled={busy || !passphrase.trim()}
                  >
                    <Lock size={15} strokeWidth={1.8} />
                    <span>{busy ? "解锁中…" : "使用口令解锁并登录"}</span>
                  </button>
                </form>
              )}

              {existingCtx.sponsorReachable || existingCtx.sponsorOnline ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {desktopPairing ? (
                    <>
                      <div
                        data-testid="signin-pair-sas"
                        style={{
                          padding: 14,
                          borderRadius: 12,
                          background: "var(--info-bg)",
                          border: "1px solid var(--info-border)",
                          textAlign: "center",
                        }}
                      >
                        <div style={{ fontSize: 12, color: "var(--info-fg)" }}>6 位确认码</div>
                        <div
                          className="mono tabular"
                          style={{
                            fontSize: 28,
                            fontWeight: 600,
                            letterSpacing: "0.18em",
                            color: "var(--title)",
                            marginTop: 4,
                          }}
                        >
                          {desktopPairing.sas}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn--secondary"
                        data-testid="signin-pair-cancel-btn"
                        disabled={busy}
                        onClick={() => void handleCancelDesktopPairing()}
                      >
                        <X size={15} strokeWidth={1.8} />
                        <span>取消等待</span>
                      </button>
                    </>
                  ) : pairingHandle ? (
                    <>
                      <div
                        data-testid="signin-pair-sas"
                        style={{
                          padding: 14,
                          borderRadius: 12,
                          background: "var(--info-bg)",
                          border: "1px solid var(--info-border)",
                          textAlign: "center",
                        }}
                      >
                        <div style={{ fontSize: 12, color: "var(--info-fg)" }}>6 位确认码</div>
                        <div
                          className="mono tabular"
                          style={{
                            fontSize: 28,
                            fontWeight: 600,
                            letterSpacing: "0.18em",
                            color: "var(--title)",
                            marginTop: 4,
                          }}
                        >
                          {pairingHandle.sas}
                        </div>
                      </div>
                      {pairingHandle.autoCompleting ? (
                        <button
                          type="button"
                          className="btn btn--secondary"
                          data-testid="signin-pair-cancel-btn"
                          disabled={busy}
                          onClick={() => void handleConfirmPairing(false)}
                        >
                          <X size={15} strokeWidth={1.8} />
                          <span>取消等待</span>
                        </button>
                      ) : (
                        <div style={{ display: "flex", gap: 8 }}>
                          <button
                            type="button"
                            className="btn btn--primary"
                            data-testid="signin-pair-confirm-btn"
                            style={{ flex: 1 }}
                            disabled={busy}
                            onClick={() => void handleConfirmPairing(true)}
                          >
                            <Check size={15} strokeWidth={2} />
                            <span>{busy ? "正在加入…" : "确认码一致，完成授权"}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn--secondary"
                            data-testid="signin-pair-cancel-btn"
                            disabled={busy}
                            onClick={() => void handleConfirmPairing(false)}
                          >
                            <X size={15} strokeWidth={1.8} />
                            <span>取消</span>
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--primary"
                      data-testid="signin-pair-start-btn"
                      disabled={busy}
                      onClick={() => void handleStartPairing()}
                    >
                      <Smartphone size={15} strokeWidth={1.8} />
                      <span>{busy ? "正在联系已登录设备…" : "向已登录设备请求批准"}</span>
                    </button>
                  )}
                </div>
              ) : (
                <div
                  data-testid="signin-no-online-sponsor"
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "var(--bg-medium)",
                    border: "1px solid var(--hairline)",
                    fontSize: 12.5,
                    lineHeight: 1.5,
                    color: "var(--description)",
                  }}
                >
                  未检测到其他在线的已登录设备。请打开已登录的设备保持在线后重新验证邮箱，或使用下方恢复密钥导入。
                </div>
              )}

              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <button
                  type="button"
                  data-testid="signin-manual-recovery-toggle"
                  onClick={() => setManualRecoveryOpen(v => !v)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    border: "none",
                    background: "transparent",
                    color: "var(--subtitle)",
                    fontSize: 12.5,
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  {manualRecoveryOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <KeyRound size={13} strokeWidth={1.8} />
                  <span>使用已有恢复密钥导入</span>
                </button>

                {manualRecoveryOpen && (
                  <form
                    onSubmit={handleManualRecovery}
                    data-testid="signin-manual-recovery-form"
                    style={{ display: "flex", flexDirection: "column", gap: 10 }}
                  >
                    <input
                      type="password"
                      autoComplete="off"
                      className="field mono"
                      data-testid="signin-manual-recovery-input"
                      placeholder="输入此账号的恢复密钥"
                      value={manualRecoveryCode}
                      onChange={e => setManualRecoveryCode(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn--primary"
                      data-testid="signin-manual-recovery-btn"
                      disabled={busy || !manualRecoveryCode.trim()}
                    >
                      {busy ? "正在恢复…" : "验证密钥并登录"}
                    </button>
                  </form>
                )}
              </div>

              <button
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="signin-back-to-email-btn"
                disabled={busy}
                onClick={resetToEmailStep}
              >
                <ArrowLeft size={14} strokeWidth={1.8} />
                <span>返回重新输入邮箱</span>
              </button>
            </div>
          )}

          {/* Collapsible Advanced custom server configuration (tucked out of default flow, always usable). */}
          <div style={{ borderTop: "1px solid var(--hairline)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <button
                type="button"
                data-testid="signin-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen(v => !v)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  border: "none",
                  background: "transparent",
                  color: "var(--description)",
                  fontSize: 12,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <Server size={12.5} strokeWidth={1.8} />
                <span>高级设置</span>
              </button>
              {customServerActive && (
                <span
                  data-testid="signin-custom-server-badge"
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: "var(--subtitle)",
                    background: "var(--bg-medium)",
                    border: "1px solid var(--hairline)",
                    borderRadius: 999,
                    padding: "2px 8px",
                    maxWidth: 210,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {urlInput.trim()}
                </span>
              )}
            </div>

            {advancedOpen && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  <span style={{ fontSize: 12, fontWeight: 500, color: "var(--subtitle)" }}>
                    自定义服务器地址
                  </span>
                  <input
                    type="text"
                    className="field mono"
                    data-testid="relay-url-input"
                    value={urlInput}
                    onChange={e => setUrlInput(e.target.value)}
                    placeholder="https://relay.bosun.sh"
                  />
                </label>
                <div
                  data-testid="signin-advanced-privacy-note"
                  style={{ fontSize: 11.5, color: "var(--description)", lineHeight: 1.5 }}
                >
                  对话内容与操作审批仅在已授权设备间加密传输，中继服务器无法读取明文。可在登录后于设置中查看完整说明。
                </div>
              </div>
            )}
          </div>

          {statusMsg && (
            <div data-testid="signin-status" style={{ fontSize: 12.5, color: "var(--info-fg)" }}>
              {statusMsg}
            </div>
          )}
          {errorMsg && (
            <div role="alert" data-testid="signin-error" style={{ fontSize: 12.5, color: "var(--danger)" }}>
              {errorMsg}
            </div>
          )}
        </div>

        {onReturnToNativeLocal && (
          <button
            type="button"
            className="btn btn--secondary"
            data-testid="return-native-local-btn"
            onClick={onReturnToNativeLocal}
          >
            <ArrowLeft size={15} strokeWidth={1.8} />
            <span>返回本机桌面工作区</span>
          </button>
        )}
      </div>
    </div>
  );
}
