import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  Laptop,
  Loader2,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import {
  BOSUN_CLI_RELEASE,
  BOSUN_HOMEBREW_TAP_URL,
  BOSUN_LATEST_INSTALLER_URL,
  buildMachineCurlJoinCommand,
  buildMachineHomebrewJoinCommand,
  buildMachineInstallAndJoinCommand,
  formatInviteCountdown,
  MACHINE_CLI_PLATFORMS,
  PAIRING_ERROR_TEXT,
  machinePlatformDownloads,
  visibleMachineRuntimes,
  type BosunDataSource,
  type MachineCliPlatform,
  type MachineCliReleaseConfig,
  type MachineInviteCandidate,
  type MachineInviteHandle,
  type MachineInviteSasPrompt,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { BottomSheet, SegmentedControl, StatusDot } from "./Primitives.tsx";
import { ActionButton } from "./kit.tsx";
import { SandboxPanel, useSandboxes } from "../settings/CloudMachines.tsx";

type OnboardingStage =
  | { kind: "idle" }
  | { kind: "creating" }
  | { kind: "waiting"; invite: MachineInviteHandle }
  | { kind: "sas"; sasPrompt: MachineInviteSasPrompt; invite: MachineInviteHandle }
  | { kind: "confirm"; candidate: MachineInviteCandidate; invite: MachineInviteHandle }
  | { kind: "paired"; machine: { device: string; name: string; platform: string } }
  | { kind: "expired"; message: string }
  | { kind: "error"; message: string }
  | { kind: "offline" }
  | { kind: "unsupported" };

type InstallMode = "install_and_join" | "homebrew" | "curl" | "existing_cli";

function defaultInstallMode(
  cliRelease: MachineCliReleaseConfig | null,
  platform: MachineCliPlatform,
): InstallMode {
  if (cliRelease) return "install_and_join";
  return platform === "darwin-arm64" ? "homebrew" : "curl";
}

/** The app brings the command line program along, but not in the shell's search path. */
const MACOS_APP_CLI = "/Applications/Bosun.app/Contents/Helpers/bosun";

function defaultPlatform(): MachineCliPlatform {
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
    if (ua.includes("mac")) return "darwin-arm64";
  }
  return "linux-x64";
}

function formatSasDigits(sas: string): string {
  return sas.length === 6 ? `${sas.slice(0, 3)} ${sas.slice(3)}` : sas;
}

function platformDisplayName(platform: string): string {
  if (/^linux/i.test(platform)) return "Linux";
  if (/^(darwin|mac)/i.test(platform)) return "macOS";
  return platform || "机器";
}

function onboardingErrorMessage(err: unknown): string {
  if (err instanceof ProtocolError) {
    if (err.code === "expired") return "配对邀请已过期，请重新生成一次性命令。";
    if (err.code === "declined") return "已取消本次机器配对。";
    if (err.code === "wrong_role") return "该邀请仅允许添加执行机器，已拒绝非机器设备。";
    if (err.code === "disconnected") return "当前未连接到中继服务器，请等待连接恢复后重试。";
    if (err.code === "rv_busy") return "该一次性配对码已被使用或撤销，请重新生成。";
    if (err.code === "duplicate_device") return "这台机器已在当前账号设备列表中。";
    if (PAIRING_ERROR_TEXT[err.code]) return PAIRING_ERROR_TEXT[err.code]!;
  }
  // An error without Chinese was written for the log.
  return err instanceof Error && /\p{Script=Han}/u.test(err.message) ? err.message : "机器配对未能完成，请重试。";
}

export function ConnectMachineDialog({
  open,
  desktop,
  source,
  cliRelease = BOSUN_CLI_RELEASE,
  onClose,
  onOpenSettings,
  onMachinePaired,
}: {
  open: boolean;
  desktop: boolean;
  source: BosunDataSource;
  /** Defaults to build-time `BOSUN_CLI_RELEASE` (`null` unless `VITE_BOSUN_CLI_RELEASE_URL` is set). */
  cliRelease?: MachineCliReleaseConfig | null;
  onClose: () => void;
  onOpenSettings?: () => void;
  onMachinePaired?: (deviceId: string) => void;
}) {
  const [platform, setPlatform] = useState<MachineCliPlatform>(() => defaultPlatform());
  const [installMode, setInstallMode] = useState<InstallMode>(() =>
    defaultInstallMode(cliRelease, defaultPlatform()),
  );
  const [stage, setStage] = useState<OnboardingStage>({ kind: "idle" });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [busyAction, setBusyAction] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
  const [machinesTick, setMachinesTick] = useState(0);

  const activeInviteRef = useRef<MachineInviteHandle | null>(null);
  const platformRef = useRef<MachineCliPlatform>(platform);
  platformRef.current = platform;
  const runIdRef = useRef(0);
  const answeringRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const [reconnecting, setReconnecting] = useState(false);
  const sandboxes = useSandboxes(source, open);
  const [sandboxTab, setSandboxTab] = useState(false);
  useEffect(() => { if (!open) setSandboxTab(false); }, [open]);

  const revokeActiveInvite = useCallback(() => {
    runIdRef.current += 1;
    const prev = activeInviteRef.current;
    activeInviteRef.current = null;
    if (prev) {
      prev.close();
    }
  }, []);

  // Subscribe to live machine/device updates so paired status reflects online immediately.
  useEffect(() => {
    if (!open) return;
    return source.subscribe(ev => {
      if (ev.type === "machines" || ev.type === "devices" || ev.type === "connection") {
        setMachinesTick(t => t + 1);
      }
    });
  }, [open, source]);

  const startFreshInvite = useCallback(async () => {
    revokeActiveInvite();
    setCopyState("idle");
    setRefreshMsg(null);
    setBusyAction(false);

    if (source.connection() !== "connected") {
      setStage({ kind: "offline" });
      return;
    }
    if (!source.inviteMachine) {
      setStage({ kind: "unsupported" });
      return;
    }

    const myRun = runIdRef.current;
    setStage({ kind: "creating" });
    try {
      const invite = await source.inviteMachine();
      if (runIdRef.current !== myRun) {
        invite.close();
        return;
      }
      activeInviteRef.current = invite;
      setNowMs(Date.now());
      setStage({ kind: "waiting", invite });

      // Begin waiting immediately for the target machine to run the direct `bosun join` command.
      void invite
        .compare()
        .then(sasPrompt => {
          if (runIdRef.current !== myRun) {
            sasPrompt.close();
            return;
          }
          setStage({ kind: "sas", sasPrompt, invite });
        })
        .catch(err => {
          if (runIdRef.current !== myRun) return;
          activeInviteRef.current = null;
          const isExpired = err instanceof ProtocolError && err.code === "expired";
          setStage(
            isExpired
              ? { kind: "expired", message: onboardingErrorMessage(err) }
              : { kind: "error", message: onboardingErrorMessage(err) },
          );
        });
    } catch (err) {
      if (runIdRef.current !== myRun) return;
      setStage({ kind: "error", message: onboardingErrorMessage(err) });
    }
  }, [revokeActiveInvite, source]);

  // Open -> automatically issue fresh single-use invite; Close -> revoke active invite immediately!
  useEffect(() => {
    if (!open) {
      revokeActiveInvite();
      setStage({ kind: "idle" });
      setCopyState("idle");
      setRefreshMsg(null);
      return;
    }
    setInstallMode(defaultInstallMode(cliRelease, platformRef.current));
    void startFreshInvite();
    return () => {
      revokeActiveInvite();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [open, cliRelease, startFreshInvite, revokeActiveInvite]);

  // The machine can go away while the person compares or decides. An answer reports that by itself.
  const question = stage.kind === "sas" ? stage.sasPrompt : stage.kind === "confirm" ? stage.candidate : null;
  useEffect(() => {
    if (!question) return;
    answeringRef.current = false;
    const myRun = runIdRef.current;
    void question.stopped.then(reason => {
      if (runIdRef.current !== myRun || answeringRef.current) return;
      activeInviteRef.current = null;
      setStage({
        kind: reason instanceof ProtocolError && reason.code === "expired" ? "expired" : "error",
        message: onboardingErrorMessage(reason),
      });
    });
  }, [question]);

  const retryConnection = async () => {
    if (reconnecting) return;
    setReconnecting(true);
    const run = runIdRef.current;
    try {
      if (source.connection() !== "connected") await source.reconnect?.();
      for (let i = 0; i < 50 && source.connection() !== "connected"; i++) await new Promise(done => setTimeout(done, 200));
    } catch {
      // The notice that is still there says that there is no connection.
    } finally {
      setReconnecting(false);
    }
    if (runIdRef.current === run) void startFreshInvite();
  };

  // 1-second countdown ticker while waiting / SAS / confirming.
  const activeExpiresAt =
    stage.kind === "waiting"
      ? stage.invite.expiresAt
      : stage.kind === "sas"
        ? stage.sasPrompt.expiresAt
        : stage.kind === "confirm"
          ? stage.candidate.expiresAt
          : null;

  useEffect(() => {
    if (!open || activeExpiresAt === null) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= activeExpiresAt) {
        revokeActiveInvite();
        setStage({ kind: "expired", message: "一次性配对命令已过期，请重新生成。" });
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [open, activeExpiresAt, revokeActiveInvite]);

  // Escape closes ONLY the top dialog cleanly on desktop (capture phase so Settings behind does not close).
  useEffect(() => {
    if (!open || !desktop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, desktop, onClose]);

  const downloads = useMemo(
    () => machinePlatformDownloads(cliRelease, platform),
    [cliRelease, platform],
  );
  const platformInfo = useMemo(
    () => MACHINE_CLI_PLATFORMS.find(p => p.id === platform) ?? MACHINE_CLI_PLATFORMS[0]!,
    [platform],
  );

  const directJoinCommand = stage.kind === "waiting" ? stage.invite.command : null;
  const customInstallCommand = useMemo(
    () => buildMachineInstallAndJoinCommand(cliRelease, directJoinCommand),
    [cliRelease, directJoinCommand],
  );
  const homebrewJoinCommand = useMemo(
    () => buildMachineHomebrewJoinCommand(directJoinCommand, platform),
    [directJoinCommand, platform],
  );
  const curlJoinCommand = useMemo(
    () => buildMachineCurlJoinCommand(directJoinCommand),
    [directJoinCommand],
  );
  const activeCommand =
    installMode === "install_and_join" && customInstallCommand
      ? customInstallCommand
      : installMode === "homebrew" && homebrewJoinCommand
        ? homebrewJoinCommand
        : installMode === "curl" && curlJoinCommand
          ? curlJoinCommand
          : directJoinCommand;

  const handlePlatformChange = (nextPlatform: MachineCliPlatform) => {
    setPlatform(nextPlatform);
    setCopyState("idle");
    if (!cliRelease && installMode !== "existing_cli") {
      setInstallMode(defaultInstallMode(null, nextPlatform));
    }
  };

  const pairedMachineRecord = useMemo(() => {
    void machinesTick;
    if (stage.kind !== "paired") return null;
    return source.machines().find(m => m.id === stage.machine.device) ?? null;
  }, [stage, source, machinesTick]);

  const handleCopyCommand = async (text: string) => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
      copyTimerRef.current = setTimeout(() => setCopyState("idle"), 1800);
    } catch {
      setCopyState("failed");
    }
  };

  const handleSasDecision = async (matches: boolean) => {
    if (stage.kind !== "sas" || busyAction) return;
    const { sasPrompt, invite } = stage;
    const myRun = runIdRef.current;
    answeringRef.current = true;
    setBusyAction(true);
    try {
      const candidate = await sasPrompt.confirm(matches);
      if (runIdRef.current !== myRun) {
        candidate?.close();
        return;
      }
      if (!matches || !candidate) {
        activeInviteRef.current = null;
        setStage({ kind: "error", message: "验证码不一致，已安全中止本次配对。请核对后重新生成命令。" });
        return;
      }
      setStage({ kind: "confirm", candidate, invite });
    } catch (err) {
      if (runIdRef.current !== myRun) return;
      activeInviteRef.current = null;
      setStage({ kind: "error", message: onboardingErrorMessage(err) });
    } finally {
      setBusyAction(false);
    }
  };

  const handleCandidateDecision = async (approve: boolean) => {
    if (stage.kind !== "confirm" || busyAction) return;
    const { candidate } = stage;
    const myRun = runIdRef.current;
    answeringRef.current = true;
    setBusyAction(true);
    try {
      if (!approve) {
        await candidate.decline();
        if (runIdRef.current !== myRun) return;
        activeInviteRef.current = null;
        setStage({ kind: "error", message: "已拒绝该机器加入账号。" });
        return;
      }
      const result = await candidate.confirm();
      if (runIdRef.current !== myRun) return;
      activeInviteRef.current = null;
      setStage({ kind: "paired", machine: result });
      onMachinePaired?.(result.device);
    } catch (err) {
      if (runIdRef.current !== myRun) return;
      activeInviteRef.current = null;
      setStage({ kind: "error", message: onboardingErrorMessage(err) });
    } finally {
      setBusyAction(false);
    }
  };

  const handleRefreshMachines = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshMsg(null);
    try {
      if (source.refreshMachines) {
        await source.refreshMachines();
        setRefreshMsg("已请求最新机器状态。");
      } else {
        setMachinesTick(t => t + 1);
      }
    } catch (err) {
      setRefreshMsg(onboardingErrorMessage(err));
    } finally {
      setRefreshing(false);
    }
  };

  if (!open) return null;

  const countdownText = activeExpiresAt !== null ? formatInviteCountdown(activeExpiresAt, nowMs) : null;
  const showSetupControls =
    stage.kind === "creating" ||
    stage.kind === "waiting" ||
    stage.kind === "expired" ||
    stage.kind === "error" ||
    stage.kind === "unsupported";

  // Not while a machine is being confirmed.
  const tabs = sandboxes && (showSetupControls || stage.kind === "offline") && (
    <SegmentedControl<"own" | "sandbox"> role="tablist" label="要连接的机器" testId="connect-kind" size="sm" touch={!desktop}
      value={sandboxTab ? "sandbox" : "own"} onChange={kind => setSandboxTab(kind === "sandbox")}
      items={[{ id: "own", label: "我的设备", testId: "connect-kind:own" }, { id: "sandbox", label: "Sandbox", testId: "connect-kind:sandbox" }]} />
  );
  const showSandbox = Boolean(tabs) && sandboxTab;
  const content = sandboxes && showSandbox ? (
    <div className="bosun-connect-modal__body" data-testid="connect-machine-body">
      {tabs}
      <SandboxPanel source={source} sandboxes={sandboxes} />
    </div>
  ) : (
    <div className="bosun-connect-modal__body" data-testid="connect-machine-body">
      {tabs}
      {/* Platform selector (only actual supported targets: Linux x86_64 & macOS arm64) */}
      {showSetupControls && (
        <div className="bosun-connect-modal__section">
          <div className="bosun-connect-modal__row-head">
            <span className="bosun-connect-modal__label">目标平台</span>
            <span className="bosun-connect-modal__hint">{platformInfo.archLabel}</span>
          </div>
          <SegmentedControl<MachineCliPlatform>
            label="选择机器平台"
            testId="connect-platform-tabs"
            size="sm"
            touch={!desktop}
            value={platform}
            onChange={handlePlatformChange}
            items={MACHINE_CLI_PLATFORMS.map(item => ({
              id: item.id,
              label: item.shortLabel,
              testId: `connect-platform:${item.id}`,
              leading:
                item.id === "darwin-arm64" ? (
                  <Laptop size={13} strokeWidth={1.8} />
                ) : (
                  <Server size={13} strokeWidth={1.8} />
                ),
            }))}
          />
          <p className="bosun-connect-modal__subtext">{platformInfo.serviceHint}</p>
        </div>
      )}

      {/* Stage: Offline */}
      {stage.kind === "offline" && (
        <div className="bosun-connect-modal__alert bosun-connect-modal__alert--warning" role="alert" data-testid="connect-machine-offline">
          <AlertCircle size={16} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 1 }} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="bosun-connect-modal__alert-title">中继未连接</div>
            <p className="bosun-connect-modal__alert-desc">
              需要保持与中继服务器的连接才能签发一次性机器配对邀请。请等待重连或点击重试。
            </p>
          </div>
          <ActionButton
            type="button"
            className="btn btn--secondary btn--sm"
            data-testid="connect-machine-retry-btn"
            busy={reconnecting}
            disabled={reconnecting}
            onClick={() => retryConnection()}
          >
            <RefreshCw size={13} strokeWidth={1.8} className={reconnecting ? "bosun-spin" : ""} />
            <span>{reconnecting ? "正在重连…" : "重试"}</span>
          </ActionButton>
        </div>
      )}

      {/* Stage: Unsupported (e.g., bridge without live sponsor invite) */}
      {stage.kind === "unsupported" && (
        <div className="bosun-connect-modal__section" data-testid="connect-machine-unsupported">
          <div className="bosun-connect-modal__alert">
            <Terminal size={16} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 1 }} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="bosun-connect-modal__alert-title">当前会话不支持直接生成邀请码</div>
              <p className="bosun-connect-modal__alert-desc">
                请在登录云端账号的 Web 端生成一次性配对命令，或在目标机器安装 CLI 后运行{" "}
                <code className="mono">bosun join</code> 发起配对。
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Stage: Creating */}
      {stage.kind === "creating" && (
        <div className="bosun-connect-modal__section" data-testid="connect-machine-creating" aria-busy="true">
          <div className="bosun-connect-modal__row-head">
            <span className="bosun-connect-modal__label">正在生成一次性配对命令…</span>
          </div>
          <div className="bosun-skeleton bosun-connect-modal__cmd-skeleton" aria-hidden="true" />
        </div>
      )}

      {/* Stage: Waiting for machine to run command */}
      {stage.kind === "waiting" && (
        <div className="bosun-connect-modal__section" data-testid="connect-machine-waiting">
          <div className="bosun-connect-modal__row-head">
            <span className="bosun-connect-modal__label">在目标机器终端运行</span>
            <div className="bosun-connect-modal__countdown-row">
              {countdownText && (
                <span className="bosun-connect-modal__countdown mono tabular" data-testid="connect-invite-countdown">
                  剩余 {countdownText}
                </span>
              )}
              <ActionButton
                type="button"
                className="bosun-inline-action"
                data-testid="connect-invite-regenerate"
                onClick={() => startFreshInvite()}
              >
                <RefreshCw size={12.5} strokeWidth={1.8} />
                <span>重新生成</span>
              </ActionButton>
            </div>
          </div>

          {(cliRelease ? customInstallCommand : homebrewJoinCommand && curlJoinCommand) && (
            <SegmentedControl<InstallMode>
              label="选择命令类型"
              testId="connect-command-mode"
              size="xs"
              touch={!desktop}
              value={installMode}
              onChange={next => {
                setInstallMode(next);
                setCopyState("idle");
              }}
              items={
                cliRelease
                  ? [
                      { id: "install_and_join", label: "首次安装并连接", testId: "connect-mode:install_and_join" },
                      { id: "existing_cli", label: "已安装 CLI", testId: "connect-mode:existing_cli" },
                    ]
                  : [
                      { id: "homebrew", label: "Homebrew", testId: "connect-mode:homebrew" },
                      { id: "curl", label: "curl", testId: "connect-mode:curl" },
                      { id: "existing_cli", label: "已安装 CLI", testId: "connect-mode:existing_cli" },
                    ]
              }
            />
          )}

          {activeCommand && (
            <div className="bosun-connect-modal__cmd-box">
              <code className="bosun-connect-modal__cmd-code mono" data-testid="connect-invite-command">
                {activeCommand}
              </code>
              <button
                type="button"
                className="btn btn--secondary btn--sm bosun-connect-modal__copy-btn"
                data-testid="connect-invite-copy"
                onClick={() => void handleCopyCommand(activeCommand)}
              >
                {copyState === "copied" ? (
                  <>
                    <Check size={13} strokeWidth={2} />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy size={13} strokeWidth={1.8} />
                    <span>{copyState === "failed" ? "复制失败" : "复制"}</span>
                  </>
                )}
              </button>
            </div>
          )}

          {!cliRelease && (
            <p className="bosun-connect-modal__subtext" data-testid="connect-release-unhosted-note">
              {installMode === "homebrew" ? (
                platform === "darwin-arm64" ? (
                  <>
                    通过 Homebrew（
                    <a href={BOSUN_HOMEBREW_TAP_URL} target="_blank" rel="noopener noreferrer">
                      bosun-hq/homebrew-tap
                    </a>
                    ）安装 CLI 并自动注册 launchd 后台服务；没有 Homebrew 可切换到 <code className="mono">curl</code>。
                    如果那台 Mac 已安装 Bosun 桌面应用，可直接登录同一账号自动连接，或切到“已安装 CLI”把开头的{" "}
                    <code className="mono">bosun</code> 换成 <code className="mono">{MACOS_APP_CLI}</code>。
                  </>
                ) : (
                  <>
                    通过 Homebrew（
                    <a href={BOSUN_HOMEBREW_TAP_URL} target="_blank" rel="noopener noreferrer">
                      bosun-hq/homebrew-tap
                    </a>
                    ）在 {platformInfo.shortLabel} 上安装 CLI 并配置 systemd 后台服务；未安装 Homebrew 可切换到{" "}
                    <code className="mono">curl</code>。
                  </>
                )
              ) : installMode === "curl" ? (
                platform === "darwin-arm64" ? (
                  <>
                    通过官方脚本（
                    <a href={BOSUN_LATEST_INSTALLER_URL} target="_blank" rel="noopener noreferrer">
                      install.sh
                    </a>
                    ）校验 SHA-256 后安装到 <code className="mono">~/.local/bin/bosun</code> 并配置 launchd 后台服务；也可切到{" "}
                    <code className="mono">Homebrew</code>，或使用已安装的 Bosun 桌面应用（
                    <code className="mono">{MACOS_APP_CLI}</code>）。
                  </>
                ) : (
                  <>
                    通过官方脚本（
                    <a href={BOSUN_LATEST_INSTALLER_URL} target="_blank" rel="noopener noreferrer">
                      install.sh
                    </a>
                    ）校验 SHA-256 后安装到 <code className="mono">~/.local/bin/bosun</code> 并配置 systemd 后台服务（
                    {platformInfo.shortLabel}，无需 Homebrew）。
                  </>
                )
              ) : platform === "darwin-arm64" ? (
                <>
                  运行前请确保目标 Mac 已安装 Bosun CLI；未安装时可切到 <code className="mono">Homebrew</code> 或{" "}
                  <code className="mono">curl</code>。如果只安装了 Bosun 桌面应用，可直接登录同一账号，或把开头的{" "}
                  <code className="mono">bosun</code> 换成 <code className="mono">{MACOS_APP_CLI}</code>。
                </>
              ) : (
                <>
                  运行前请确保目标机器（{platformInfo.shortLabel}）已安装 Bosun CLI；未安装时可切到{" "}
                  <code className="mono">curl</code> 或 <code className="mono">Homebrew</code>。
                </>
              )}
            </p>
          )}

          <div className="bosun-connect-modal__status-row" role="status">
            <Loader2 size={15} strokeWidth={1.8} className="bosun-spin" />
            <span>等待目标机器连接… 单次有效，关闭或重新生成将立即撤销旧命令。</span>
          </div>
        </div>
      )}

      {/* Stage: SAS verification */}
      {stage.kind === "sas" && (
        <div className="bosun-connect-modal__section" data-testid="connect-machine-sas">
          <div className="bosun-connect-modal__row-head">
            <span className="bosun-connect-modal__label">核对 6 位安全验证码</span>
            {countdownText && (
              <span className="bosun-connect-modal__countdown mono tabular" data-testid="connect-invite-countdown">
                剩余 {countdownText}
              </span>
            )}
          </div>
          <div className="bosun-connect-modal__sas-box">
            <div className="bosun-connect-modal__sas-digits mono tabular" data-testid="connect-sas-digits">
              {formatSasDigits(stage.sasPrompt.sas)}
            </div>
            <p className="bosun-connect-modal__subtext" style={{ textAlign: "center" }}>
              确认目标机器终端显示相同的 6 位数字并在终端输入 <code className="mono">y</code> 后继续。
            </p>
          </div>
          <div className="bosun-connect-modal__action-row">
            <ActionButton
              type="button"
              className="btn btn--secondary"
              data-testid="connect-sas-decline"
              disabled={busyAction}
              onClick={() => handleSasDecision(false)}
            >
              数字不一致，拒绝
            </ActionButton>
            <ActionButton
              type="button"
              className="btn btn--primary"
              data-testid="connect-sas-approve"
              disabled={busyAction}
              onClick={() => handleSasDecision(true)}
            >
              {busyAction ? "等待确认…" : "验证码一致，继续"}
            </ActionButton>
          </div>
        </div>
      )}

      {/* Stage: Confirm adding verified machine */}
      {stage.kind === "confirm" && (
        <div className="bosun-connect-modal__section" data-testid="connect-machine-confirm">
          <div className="bosun-connect-modal__row-head">
            <span className="bosun-connect-modal__label">确认添加这台机器</span>
            {countdownText && (
              <span className="bosun-connect-modal__countdown mono tabular">
                剩余 {countdownText}
              </span>
            )}
          </div>
          <div className="bosun-connect-modal__candidate">
            <div className="bosun-connect-modal__candidate-head">
              {/^linux/i.test(stage.candidate.platform) ? (
                <Server size={17} strokeWidth={1.8} />
              ) : (
                <Laptop size={17} strokeWidth={1.8} />
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="bosun-connect-modal__candidate-name" data-testid="connect-candidate-name">
                  {stage.candidate.name}
                </div>
                <div className="bosun-connect-modal__subtext">
                  {platformDisplayName(stage.candidate.platform)} · 设备指纹{" "}
                  <code className="mono" data-testid="connect-candidate-device">{stage.candidate.device}</code>
                </div>
              </div>
            </div>
            <div className="bosun-connect-modal__scope-note">
              <ShieldCheck size={14} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>这台机器只会同步当前账号的会话并执行任务，不会拿到你的登录凭据。</span>
            </div>
          </div>
          <div className="bosun-connect-modal__action-row">
            <ActionButton
              type="button"
              className="btn btn--secondary"
              data-testid="connect-confirm-decline"
              disabled={busyAction}
              onClick={() => handleCandidateDecision(false)}
            >
              拒绝
            </ActionButton>
            <ActionButton
              type="button"
              className="btn btn--primary"
              data-testid="connect-confirm-approve"
              disabled={busyAction}
              onClick={() => handleCandidateDecision(true)}
            >
              {busyAction ? "正在授权…" : "确认添加机器"}
            </ActionButton>
          </div>
        </div>
      )}

      {/* Stage: Paired! Reflect live online & runtime discovery status */}
      {stage.kind === "paired" && (
        <div className="bosun-connect-modal__section" data-testid="connect-machine-paired">
          <div className="bosun-connect-modal__paired-card">
            <div className="bosun-connect-modal__candidate-head">
              <StatusDot
                tone={pairedMachineRecord?.online ? "success" : "warning"}
                pulse={!pairedMachineRecord?.online}
              />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="bosun-connect-modal__candidate-name">
                  {pairedMachineRecord?.name ?? stage.machine.name} 已加入账号
                </div>
                <div className="bosun-connect-modal__subtext" data-testid="connect-paired-status">
                  {pairedMachineRecord?.online
                    ? `在线 · ${visibleMachineRuntimes(pairedMachineRecord).length} 个可用运行时`
                    : "已写入设备列表，正在等待守护进程上报在线状态…"}
                </div>
              </div>
            </div>
            <div className="bosun-connect-modal__subtext">
              设备指纹 <code className="mono">{stage.machine.device}</code> · 可在机器终端运行{" "}
              <code className="mono">bosun status</code> 检查本地运行时。
            </div>
          </div>
          <div className="bosun-connect-modal__action-row">
            <ActionButton
              type="button"
              className="btn btn--secondary"
              data-testid="connect-paired-refresh"
              disabled={refreshing}
              onClick={() => handleRefreshMachines()}
            >
              <RefreshCw size={13} strokeWidth={1.8} className={refreshing ? "bosun-spin" : undefined} />
              <span>刷新机器列表</span>
            </ActionButton>
            <button
              type="button"
              className="btn btn--primary"
              data-testid="connect-paired-done"
              onClick={onClose}
            >
              完成
            </button>
          </div>
        </div>
      )}

      {/* Stage: Expired or Error */}
      {(stage.kind === "expired" || stage.kind === "error") && (
        <div className="bosun-connect-modal__alert bosun-connect-modal__alert--danger" role="alert" data-testid="connect-machine-error">
          <AlertCircle size={16} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 1 }} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="bosun-connect-modal__alert-title">
              {stage.kind === "expired" ? "配对邀请已过期" : "配对未能完成"}
            </div>
            <p className="bosun-connect-modal__alert-desc">{stage.message}</p>
          </div>
          <ActionButton
            type="button"
            className="btn btn--primary btn--sm"
            data-testid="connect-machine-retry-btn"
            onClick={() => startFreshInvite()}
          >
            <RefreshCw size={13} strokeWidth={1.8} />
            <span>重新生成</span>
          </ActionButton>
        </div>
      )}

      {/* Verified downloads (shown ONLY when a real HTTPS release distribution is configured) */}
      {showSetupControls && downloads && (
        <div className="bosun-connect-modal__downloads" data-testid="connect-verified-downloads">
          <div className="bosun-connect-modal__row-head">
            <span className="bosun-connect-modal__label">独立安装包与校验文件</span>
            <span className="bosun-connect-modal__hint mono">v{cliRelease?.version}</span>
          </div>
          <div className="bosun-connect-modal__download-links">
            <a
              href={downloads.archiveUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="bosun-connect-modal__dl-link"
              data-testid="connect-download-archive"
            >
              <Download size={13} strokeWidth={1.8} />
              <span className="mono truncate">{downloads.archiveName}</span>
            </a>
            <a
              href={downloads.checksumsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="bosun-connect-modal__dl-link"
              data-testid="connect-download-checksums"
            >
              <ShieldCheck size={13} strokeWidth={1.8} />
              <span className="mono">SHA256SUMS</span>
            </a>
            <a
              href={downloads.installerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="bosun-connect-modal__dl-link"
              data-testid="connect-download-installer"
            >
              <Terminal size={13} strokeWidth={1.8} />
              <span className="mono">install.sh</span>
            </a>
          </div>
        </div>
      )}

      {/* Footer actions (when not in dedicated SAS/Confirm/Paired action bars) */}
      {stage.kind !== "sas" && stage.kind !== "confirm" && stage.kind !== "paired" && (
        <div className="bosun-connect-modal__footer">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {source.refreshMachines && (
              <ActionButton
                type="button"
                className="btn btn--ghost btn--sm"
                data-testid="connect-machine-refresh-btn"
                disabled={refreshing}
                onClick={() => handleRefreshMachines()}
              >
                <RefreshCw size={13} strokeWidth={1.8} className={refreshing ? "bosun-spin" : undefined} />
                <span>刷新机器列表</span>
              </ActionButton>
            )}
            {onOpenSettings && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-testid="connect-machine-open-settings"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
              >
                查看机器设置
              </button>
            )}
          </div>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            data-testid="connect-machine-guide-close"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      )}
      {refreshMsg && (
        <div role="status" className="bosun-connect-modal__subtext" data-testid="connect-refresh-msg">
          {refreshMsg}
        </div>
      )}
    </div>
  );

  if (!desktop) {
    return (
      <BottomSheet
        open={open}
        title="连接机器"
        onClose={onClose}
        testId="connect-machine-guide"
      >
        {content}
      </BottomSheet>
    );
  }

  return (
    <div className="bosun-dialog-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-machine-title"
        data-testid="connect-machine-guide"
        className="bosun-dialog bosun-connect-modal"
        onClick={e => e.stopPropagation()}
      >
        <div className="bosun-connect-modal__header">
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3 id="connect-machine-title" className="bosun-connect-modal__title">
              连接机器
            </h3>
            <p className="bosun-connect-modal__desc">
              {showSandbox ? "创建一个云端的隔离环境，它会自动加入账号。" : "在运行代理的 Linux 或 macOS 机器上执行一次性配对命令，就能把它加入账号。"}
            </p>
          </div>
          <button
            type="button"
            className="bosun-icon-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={15} strokeWidth={1.8} />
          </button>
        </div>
        {content}
      </div>
    </div>
  );
}
