import React, { useState } from "react";
import {
  ArrowRight,
  KeyRound,
  Link2,
  Mail,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import {
  DEFAULT_RELAY_URL,
  validateRelayUrl,
  WebAccountClient,
  type FirstDevicePrepared,
} from "@bosun/client-core";
import { BosunMark, SegmentedControl } from "../components/Primitives.tsx";
import { usePreferences } from "../state/preferences.tsx";

type SignInMode = "relay" | "pair" | "demo";

export function SignInScreen({
  onEnterDemo,
  onConnectLive,
}: {
  onEnterDemo: () => void;
  onConnectLive: (config: { relayUrl: string; accountId: string }) => void;
}) {
  const { relayUrl, setRelayUrl } = usePreferences();
  const [mode, setMode] = useState<SignInMode>("relay");
  const [urlInput, setUrlInput] = useState(relayUrl || DEFAULT_RELAY_URL);
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<"email" | "otp" | "enroll">("email");
  const [prepared, setPrepared] = useState<FirstDevicePrepared | null>(null);
  const [confirmGroupInput, setConfirmGroupInput] = useState("");
  const [accountIdInput, setAccountIdInput] = useState("");
  const [sasCode, setSasCode] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clientOrError = (): WebAccountClient | null => {
    try {
      const validated = validateRelayUrl(urlInput, true);
      setRelayUrl(validated.socketUrl);
      setErrorMsg(null);
      return new WebAccountClient({ relayUrl: validated.socketUrl, allowInsecureLoopback: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "中继地址无效");
      return null;
    }
  };

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const client = clientOrError();
    if (!client || !email.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await client.sendEmailOtp(email.trim());
      setStep("otp");
      setStatusMsg(`已向 ${email.trim()} 发送 6 位一次性验证码。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "验证码发送失败，请检查中继地址与 CORS 配置。");
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const client = clientOrError();
    if (!client || !otp.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const lookup = await client.verifyEmailOtp(email.trim(), otp.trim());
      if (lookup.accountId) {
        setAccountIdInput(lookup.accountId);
        setMode("pair");
        setStatusMsg("邮箱验证通过。请通过桌面端配对码将此浏览器加入账号。");
      } else {
        const nextPrepared = client.prepareFirstDeviceEnrollment();
        setPrepared(nextPrepared);
        setStep("enroll");
        setStatusMsg("新账号已在本机生成主密钥，请妥善保存恢复码并核对指定分组。");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "验证码校验失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmFirstDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    const client = clientOrError();
    if (!client || !prepared) return;
    if (!prepared.confirmGroup(confirmGroupInput)) {
      setErrorMsg(`第 ${prepared.confirmationGroup} 组恢复码不匹配，请重新核对。`);
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await client.bindFirstDevice(prepared);
      onConnectLive({ relayUrl: client.socketUrl, accountId: prepared.accountId });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "首台设备注册失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleStartPairing = async (e: React.FormEvent) => {
    e.preventDefault();
    const client = clientOrError();
    if (!client) return;
    if (!accountIdInput.trim()) {
      setErrorMsg("请先通过邮箱登录，或输入现有账号 ID（acc_...）。");
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const handle = await client.startSecondaryPairing({ accountId: accountIdInput.trim() });
      setSasCode(handle.sas);
      setStatusMsg("请在已登录的 Bosun 桌面端核对 6 位安全配对码并批准加入。");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "无法建立 CPace 配对信道，请确认中继可达。");
    } finally {
      setBusy(false);
    }
  };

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
      <div style={{ width: "100%", maxWidth: 420, display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, textAlign: "center" }}>
          <BosunMark size={38} />
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, color: "var(--title)" }}>
              Bosun
            </h1>
            <p style={{ margin: "4px 0 0", fontSize: 13.5, color: "var(--description)" }}>
              端到端加密移动工作台 · 连接你自己的本地 Agent 机器
            </p>
          </div>
        </div>

        <SegmentedControl
          label="登录方式"
          fullWidth
          touch
          testId="signin-mode-tabs"
          value={mode}
          onChange={next => {
            setMode(next);
            setErrorMsg(null);
          }}
          items={[
            { id: "relay", label: "连接中继" },
            { id: "pair", label: "配对加入" },
            { id: "demo", label: "本机离线" },
          ]}
        />

        <div className="surface-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          {mode !== "demo" && (
            <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>
                中继地址（支持 wss:// 或开发模式 ws://127.0.0.1）
              </span>
              <input
                type="url"
                className="field mono"
                data-testid="relay-url-input"
                value={urlInput}
                onChange={e => setUrlInput(e.target.value)}
                placeholder="wss://relay.bosun.sh"
              />
            </label>
          )}

          {mode === "relay" && step === "email" && (
            <form onSubmit={handleSendOtp} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>登录邮箱</span>
                <input
                  type="email"
                  required
                  className="field"
                  placeholder="you@example.com"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                />
              </label>
              <button type="submit" className="btn btn--primary" disabled={busy || !email.trim()}>
                <Mail size={16} strokeWidth={1.8} />
                <span>{busy ? "发送中…" : "发送邮箱验证码"}</span>
              </button>

              <div style={{ display: "flex", gap: 8, paddingTop: 4 }}>
                <a
                  href={`${validateSafeOrigin(urlInput)}/v0/auth/oauth/start?provider=github&state=web`}
                  className="btn btn--secondary btn--sm"
                  style={{ flex: 1, textDecoration: "none" }}
                >
                  <Link2 size={14} strokeWidth={1.8} />
                  <span>GitHub</span>
                </a>
                <a
                  href={`${validateSafeOrigin(urlInput)}/v0/auth/oauth/start?provider=google&state=web`}
                  className="btn btn--secondary btn--sm"
                  style={{ flex: 1, textDecoration: "none" }}
                >
                  <Link2 size={14} strokeWidth={1.8} />
                  <span>Google</span>
                </a>
                <a
                  href={`${validateSafeOrigin(urlInput)}/api/auth/passkey/generate-authenticate-options`}
                  className="btn btn--secondary btn--sm"
                  style={{ flex: 1, textDecoration: "none" }}
                >
                  <KeyRound size={14} strokeWidth={1.8} />
                  <span>通行密钥</span>
                </a>
              </div>
            </form>
          )}

          {mode === "relay" && step === "otp" && (
            <form onSubmit={handleVerifyOtp} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>6 位邮箱验证码</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className="field mono tabular"
                  placeholder="000000"
                  value={otp}
                  onChange={e => setOtp(e.target.value)}
                />
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" className="btn btn--primary" style={{ flex: 1 }} disabled={busy || !otp.trim()}>
                  {busy ? "校验中…" : "验证并继续"}
                </button>
                <button type="button" className="btn btn--secondary" onClick={() => setStep("email")}>
                  返回
                </button>
              </div>
            </form>
          )}

          {mode === "relay" && step === "enroll" && prepared && (
            <form onSubmit={handleConfirmFirstDevice} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--title)" }}>
                保存账号恢复码（仅显示一次）
              </div>
              <div
                className="mono"
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: "var(--bg-medium)",
                  border: "1px solid var(--hairline)",
                  fontSize: 13,
                  wordBreak: "break-all",
                  color: "var(--title)",
                }}
              >
                {prepared.recoveryCode}
              </div>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12.5, color: "var(--subtitle)" }}>
                  请输入第 {prepared.confirmationGroup} 组恢复码以确认备份
                </span>
                <input
                  type="text"
                  className="field mono"
                  value={confirmGroupInput}
                  onChange={e => setConfirmGroupInput(e.target.value)}
                />
              </label>
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? "注册中…" : "完成首台设备注册"}
              </button>
            </form>
          )}

          {mode === "pair" && (
            <form onSubmit={handleStartPairing} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--subtitle)" }}>
                  现有账号 ID（CPace / SAS 副设备配对）
                </span>
                <input
                  type="text"
                  className="field mono"
                  placeholder="acc_..."
                  value={accountIdInput}
                  onChange={e => setAccountIdInput(e.target.value)}
                />
              </label>

              {sasCode && (
                <div
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: "var(--info-bg)",
                    border: "1px solid var(--info-border)",
                    textAlign: "center",
                  }}
                >
                  <div style={{ fontSize: 12, color: "var(--info-fg)" }}>6 位安全核验码（SAS）</div>
                  <div
                    className="mono tabular"
                    style={{ fontSize: 28, fontWeight: 600, letterSpacing: "0.18em", color: "var(--title)", marginTop: 4 }}
                  >
                    {sasCode}
                  </div>
                </div>
              )}

              <button type="submit" className="btn btn--primary" disabled={busy}>
                <Smartphone size={16} strokeWidth={1.8} />
                <span>{busy ? "正在建立配对通道…" : "发起 CPace / SAS 配对"}</span>
              </button>
            </form>
          )}

          {mode === "demo" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <p style={{ margin: 0, fontSize: 13.5, color: "var(--subtitle)" }}>
                暂不登录账号，直接进入本机工作区查看机器、项目、审批流与用量视图，稍后随时可在设置中连接中继同步。
              </p>
              <button
                type="button"
                className="btn btn--primary"
                data-testid="enter-demo-btn"
                onClick={onEnterDemo}
              >
                <span>进入本机工作区</span>
                <ArrowRight size={16} strokeWidth={1.8} />
              </button>
            </div>
          )}

          {statusMsg && (
            <div style={{ fontSize: 12.5, color: "var(--info-fg)" }}>{statusMsg}</div>
          )}
          {errorMsg && (
            <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{errorMsg}</div>
          )}
        </div>

        {mode !== "demo" && (
          <button
            type="button"
            className="btn btn--secondary"
            data-testid="quick-demo-btn"
            onClick={onEnterDemo}
          >
            <span>跳过登录，进入本机工作区</span>
            <ArrowRight size={15} strokeWidth={1.8} />
          </button>
        )}

        <div
          style={{
            padding: "12px 14px",
            borderRadius: 14,
            border: "1px solid var(--hairline)",
            background: "var(--surface)",
            display: "flex",
            gap: 10,
            alignItems: "flex-start",
          }}
        >
          <ShieldCheck size={17} strokeWidth={1.8} style={{ color: "var(--success-fg)", flexShrink: 0, marginTop: 2 }} />
          <div style={{ fontSize: 12, color: "var(--description)", lineHeight: 1.55 }}>
            <strong style={{ color: "var(--subtitle)", fontWeight: 600 }}>Web 端加密安全边界：</strong>
            设备 Ed25519 / X25519 私钥经浏览器不可导出 WebCrypto AES-GCM 密钥加密后存入 IndexedDB，从不写入 localStorage；中继仅转发端到端密文，推送通知使用标准 VAPID 固定泛型文案（零明文）。Web 端运行信任当前静态资源来源，高敏感长期环境建议配合原生桌面端使用。
          </div>
        </div>
      </div>
    </div>
  );
}

function validateSafeOrigin(raw: string): string {
  try {
    return validateRelayUrl(raw, true).httpOrigin;
  } catch {
    return "https://relay.bosun.sh";
  }
}
