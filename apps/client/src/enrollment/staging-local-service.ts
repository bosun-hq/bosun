import { isDeviceId } from "@bosun/identity";
import type { SponsorAdapter } from "./adapter";

const errorCodes = ["unsupported", "bundle_missing", "signature_invalid", "wrong_architecture", "build_mismatch", "foreign_installation",
  "account_mismatch", "operation_in_progress", "downgrade_refused", "background_items_disabled", "service_manager_unavailable",
  "bootstrap_failed", "startup_timeout", "rollback_pending",
  "pairing_failed", "invalid_request", "unavailable"] as const;

export type StagingLocalServiceError = typeof errorCodes[number];
export type StagingLocalServiceState =
  | { state: "not_installed" | "checking_bundle" | "installing" | "starting" | "pairing" | "restart_pending" | "broken" }
  | { state: "activation_pending"; device: string }
  | { state: "ready"; device: string; paired: boolean }
  | { state: "error"; code: StagingLocalServiceError };

type Action = "status" | "install" | "update" | "uninstall";
type Options = { restart?: boolean; downgrade?: boolean };
declare const pairingGrant: unique symbol;
export type StagingPairingConsent = { readonly [pairingGrant]: true };
type InstallOptions = Options & { pairingConsent?: StagingPairingConsent };

export interface StagingLocalServicePort {
  snapshot(): StagingLocalServiceState;
  subscribe(listener: (value: StagingLocalServiceState) => void): () => void;
  status(): Promise<StagingLocalServiceState>;
  /** Obtain once in the user action that authorizes the machine addition. */
  authorizePairing(): StagingPairingConsent;
  install(options?: InstallOptions): Promise<StagingLocalServiceState>;
  update(options?: Options): Promise<StagingLocalServiceState>;
  uninstall(): Promise<StagingLocalServiceState>;
}

function failure(raw: unknown): StagingLocalServiceError {
  const code = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : null;
  return errorCodes.find(value => value === code) ?? "unavailable";
}

function nativeState(text: string): StagingLocalServiceState {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (["not_installed", "starting", "restart_pending", "broken"].includes(raw?.state as string)) {
    return { state: raw.state as "not_installed" | "starting" | "restart_pending" | "broken" };
  }
  if (raw?.state === "ready" && isDeviceId(raw.device) && typeof raw.paired === "boolean") {
    return { state: "ready", device: raw.device, paired: raw.paired };
  }
  return { state: "error", code: failure(raw?.error) };
}

export function stagingLocalService(input: {
  account: string; run(request: string): Promise<string>; pairing: Pick<SponsorAdapter, "prepareMachine">;
  signal: AbortSignal; authorize(): void;
  online(device: string): Promise<boolean>;
  watchPresence?(listener: () => void): () => void;
}): StagingLocalServicePort {
  let state: StagingLocalServiceState = { state: "not_installed" };
  let queued: Promise<unknown> = Promise.resolve();
  const observers = new Set<(value: StagingLocalServiceState) => void>();
  const consents = new WeakSet<StagingPairingConsent>();
  const set = (next: StagingLocalServiceState) => {
    state = next;
    for (const listener of observers) listener(next);
    return next;
  };
  const native = async (action: Action, options: Options) => nativeState(await input.run(JSON.stringify({
    action, account: input.account, restart: options.restart === true, downgrade: options.downgrade === true,
  })));
  async function present(value: StagingLocalServiceState): Promise<StagingLocalServiceState> {
    if (value.state === "activation_pending" || (value.state === "ready" && value.paired)) {
      const { device } = value;
      return await input.online(device).catch(() => false) ? { state: "ready", device, paired: true } : { state: "activation_pending", device };
    }
    return value;
  }
  function exec(action: Action, options: Options = {}, mayPair = false) {
    const done = queued.then(async () => {
      try {
        input.signal.throwIfAborted();
        input.authorize();
        if (action === "install" || action === "update") set({ state: "checking_bundle" });
        if (action === "install") set({ state: "installing" });
        const result = await native(action, options);
        input.signal.throwIfAborted();
        if (!mayPair || result.state !== "ready" || result.paired) return set(await present(result));
        set({ state: "pairing" });
        try {
          const signal = AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]);
          const candidate = await input.pairing.prepareMachine({ transport: "local" }, signal);
          try {
            if (candidate.device !== result.device) throw new Error("pairing_failed");
            input.authorize();
            await candidate.confirm(signal);
          } finally { candidate.close(); }
          for (let attempt = 0; attempt < 12; attempt++) {
            signal.throwIfAborted();
            const current = await native("status", {});
            if (current.state === "ready" && current.paired && current.device === result.device) return set(await present(current));
            if (current.state === "error") return set(current);
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          return set({ state: "error", code: "pairing_failed" });
        } catch { return set({ state: "error", code: "pairing_failed" }); }
      } catch (error) { return set({ state: "error", code: failure(error) }); }
    });
    queued = done.catch(() => {});
    return done;
  }
  let presenceRevision = 0;
  const unwatch = input.watchPresence?.(() => {
    const revision = ++presenceRevision;
    const visible = state;
    void present(visible).then(value => {
      if (!input.signal.aborted && state === visible && revision === presenceRevision && value.state !== visible.state) set(value);
    });
  });
  input.signal.addEventListener("abort", () => { unwatch?.(); observers.clear(); }, { once: true });
  return {
    snapshot: () => state,
    subscribe(listener) { observers.add(listener); return () => { observers.delete(listener); }; },
    authorizePairing() {
      input.signal.throwIfAborted();
      input.authorize();
      const consent = Object.freeze({}) as StagingPairingConsent;
      consents.add(consent);
      return consent;
    },
    status: () => exec("status"),
    install: options => exec("install", options, options?.pairingConsent !== undefined && consents.delete(options.pairingConsent)),
    update: options => exec("update", options), uninstall: () => exec("uninstall"),
  };
}

export function fakeStagingLocalService(initial: StagingLocalServiceState = { state: "not_installed" }, device = `dev_${"a".repeat(26)}`) {
  let state = initial;
  const listeners = new Set<(value: StagingLocalServiceState) => void>();
  const consents = new WeakSet<StagingPairingConsent>();
  const emit = (value: StagingLocalServiceState) => { state = value; listeners.forEach(fn => fn(value)); return value; };
  return {
    emit, snapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async status() { return state; },
    authorizePairing() {
      const consent = Object.freeze({}) as StagingPairingConsent;
      consents.add(consent);
      return consent;
    },
    async install(options) {
      const paired = options?.pairingConsent !== undefined && consents.delete(options.pairingConsent);
      emit({ state: "checking_bundle" }); emit({ state: "installing" });
      if (paired) emit({ state: "pairing" });
      return emit({ state: "ready", device, paired });
    },
    async update(options) {
      if (state.state === "not_installed" || state.state === "broken") return state;
      return options?.restart ? emit({ state: "ready", device, paired: true }) : emit({ state: "restart_pending" });
    },
    async uninstall() { return emit({ state: "not_installed" }); },
  } satisfies StagingLocalServicePort & { emit(value: StagingLocalServiceState): StagingLocalServiceState };
}
