// P3 Local Service handle for UI screens (NewThreadView startup status & Settings -> 这台 Mac).
// Wraps LocalMachinePort (or adapts a legacy StagingLocalServicePort into zero-prompt takeover)
// behind a single reactive LocalService interface with zero install/pair/foreign-service prompts.
import { cleanup, signal, type Signal } from "nsh";
import {
  humanLocalFailure,
  localStartupBanner,
  STARTUP_BANNER_DELAY_MS,
  type LocalChannel,
  type LocalMachinePort,
  type LocalMachineState,
  type LocalStartupBanner,
  type OtherDataDirectory,
  type QueuedFirstMessage,
} from "../../enrollment/local-mode";
import type { StagingLocalServicePort, StagingLocalServiceState } from "../../enrollment/staging-local-service";

export interface LocalService {
  state: Signal<LocalMachineState>;
  /** Current delayed banner for NewThreadView (reacts after 300ms threshold). */
  banner(): LocalStartupBanner | null;
  /** Device id of this Mac when ready (used to match against store.machines()). */
  device(): string | undefined;
  /** Whether a restart/enable/disable/retry action is currently in flight. */
  busy: Signal<boolean>;
  retry(): Promise<void>;
  restart(): Promise<void>;
  disable(): Promise<void>;
  enable(): Promise<void>;
  dispose(): void;
}

export function createFirstMessageQueue() {
  const pending = signal<QueuedFirstMessage | null>(null);
  return {
    pending,
    enqueue(text: string, now = Date.now()): void {
      const trimmed = text.trim();
      if (!trimmed) return;
      pending.set({ text: trimmed, queuedAt: now });
    },
    take(): QueuedFirstMessage | null {
      const item = pending();
      if (item) pending.set(null);
      return item;
    },
    clear(): void {
      pending.set(null);
    },
  };
}

function createLocalMachineView(
  port: LocalMachinePort,
  options: { now?: () => number; autoStart?: boolean } = {},
): LocalService {
  const nowFn = options.now ?? Date.now;
  const state = signal<LocalMachineState>(port.snapshot());
  const busy = signal(false);
  const tick = signal(nowFn());
  let delayTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleDelayReveal = (current: LocalMachineState) => {
    if (delayTimer !== undefined) {
      clearTimeout(delayTimer);
      delayTimer = undefined;
    }
    if (current.status === "starting") {
      const remaining = STARTUP_BANNER_DELAY_MS - (nowFn() - current.startedAt);
      if (remaining > 0) {
        delayTimer = setTimeout(() => {
          delayTimer = undefined;
          tick.set(nowFn());
        }, remaining);
      }
    }
  };

  scheduleDelayReveal(state());
  const unsubscribe = port.subscribe((next) => {
    state.set(next);
    tick.set(nowFn());
    scheduleDelayReveal(next);
  });

  const runAction = async (work: () => Promise<LocalMachineState>) => {
    if (busy()) return;
    busy.set(true);
    try {
      const next = await work();
      state.set(next);
      tick.set(nowFn());
      scheduleDelayReveal(next);
    } finally {
      busy.set(false);
    }
  };

  if (options.autoStart !== false && state().status === "starting") {
    void runAction(() => port.ensureReady());
  }

  const dispose = () => {
    unsubscribe();
    if (delayTimer !== undefined) {
      clearTimeout(delayTimer);
      delayTimer = undefined;
    }
  };
  cleanup(dispose);

  return {
    state,
    banner: () => {
      tick();
      return localStartupBanner(state(), nowFn());
    },
    device: () => {
      const s = state();
      return s.status === "ready" ? s.device : s.status === "restarting" ? s.device : undefined;
    },
    busy,
    retry: () => runAction(() => port.ensureReady()),
    restart: () => runAction(() => port.restart()),
    disable: () => runAction(() => port.disable()),
    enable: () => runAction(() => port.enable()),
    dispose,
  };
}

/**
 * Adapt the legacy native StagingLocalServicePort into the P3 zero-prompt LocalMachinePort.
 * Automatically absorbs foreign_installation / service_manager_unavailable / operation_in_progress
 * and authorizes same-host pairing silently on launch (P3.B.8 & P3.D).
 */
export function localMachinePortFromStaging(
  port: StagingLocalServicePort,
  options: { channel?: LocalChannel; version?: string; now?: () => number } = {},
): LocalMachinePort {
  const channel = options.channel ?? "staging";
  const version = options.version ?? "";
  const now = options.now ?? Date.now;
  let disabled = false;
  let startedAt = now();
  let otherDataDirs: OtherDataDirectory[] = [];
  const listeners = new Set<(state: LocalMachineState) => void>();

  const translate = (raw: StagingLocalServiceState): LocalMachineState => {
    if (disabled) return { status: "disabled", version, otherDataDirs };
    switch (raw.state) {
      case "ready":
        return {
          status: "ready",
          device: raw.device,
          version,
          channel,
          socketPath: "",
          dataDir: "",
          daemonInstanceId: "",
          mode: raw.paired ? "signed_in" : "local",
          otherDataDirs,
        };
      case "activation_pending":
      case "checking_bundle":
      case "installing":
      case "starting":
      case "pairing":
      case "restart_pending":
      case "not_installed":
        return { status: "starting", startedAt, version, otherDataDirs };
      case "broken":
        return { status: "failed", reason: "本机服务异常中断，请重试", version, otherDataDirs };
      case "error":
        if (raw.code === "operation_in_progress") {
          return { status: "starting", startedAt, version, otherDataDirs };
        }
        if (raw.code === "downgrade_refused") {
          return { status: "newer_version_running", runningVersion: "较新版本", otherDataDirs };
        }
        return { status: "failed", reason: humanLocalFailure(raw.code), version, otherDataDirs };
    }
  };

  let current = translate(port.snapshot());
  const emit = (next: LocalMachineState) => {
    current = next;
    for (const listener of listeners) listener(next);
    return next;
  };

  const unsub = port.subscribe((raw) => {
    emit(translate(raw));
  });

  const ensureReady = async (opts?: { explicitEnable?: boolean }): Promise<LocalMachineState> => {
    if (disabled && !opts?.explicitEnable) return emit({ status: "disabled", version, otherDataDirs });
    disabled = false;
    startedAt = now();
    emit({ status: "starting", startedAt, version, otherDataDirs });
    try {
      const checked = await port.status();
      if (checked.state === "activation_pending" || (checked.state === "ready" && checked.paired)) return emit(translate(checked));
      if (checked.state === "restart_pending") return emit(translate(await port.update()));
      // Zero-prompt takeover + same-host auto-join (P3.B & P3.D).
      const consent = port.authorizePairing();
      const installed = await port.install({ restart: true, pairingConsent: consent });
      if (installed.state === "error" && installed.code === "operation_in_progress") {
        await new Promise((r) => setTimeout(r, 400));
        const retried = await port.status();
        return emit(translate(retried));
      }
      return emit(translate(installed));
    } catch {
      return emit({ status: "failed", reason: "本机服务暂时无法启动，请重试", version, otherDataDirs });
    }
  };

  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) unsub();
      };
    },
    ensureReady,
    async restart() {
      disabled = false;
      emit({ status: "restarting", version, otherDataDirs });
      try {
        const updated = await port.update({ restart: true });
        return emit(translate(updated));
      } catch {
        return emit({ status: "failed", reason: "重新启动本机服务失败，请重试", version, otherDataDirs });
      }
    },
    async disable() {
      disabled = true;
      try { await port.uninstall(); } catch { /* keep disabled flag even if already stopped */ }
      return emit({ status: "disabled", version, otherDataDirs });
    },
    async enable() {
      return ensureReady({ explicitEnable: true });
    },
  };
}

export function localService(
  source: LocalMachinePort | StagingLocalServicePort,
  options: { now?: () => number; autoStart?: boolean } = {},
): LocalService {
  const port: LocalMachinePort = "ensureReady" in source
    ? source
    : localMachinePortFromStaging(source, { now: options.now });
  return createLocalMachineView(port, options);
}
