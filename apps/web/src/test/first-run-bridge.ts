import { DesktopBridgeDataSource, type PendingAccount } from "@bosun/client-core";

export const NEW_MAC = "dev_new_mac";
const EMPTY_USAGE = { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] };

function runtime(id: string, displayName: string, more: Record<string, unknown> = {}) {
  return { id, displayName, installed: true, enabled: true, loggedIn: true, login: "logged_in", healthy: true, limited: false, ...more };
}

/** The desktop app on a computer that nobody has used yet, with the answers of its Rust core. */
export function firstRunBridge(start: { signsIn?: "needs_keys"; localError?: string } = {}) {
  const calls: Record<string, unknown>[] = [];
  const core = {
    auth: { kind: "signed_out" } as Record<string, unknown>,
    pending: null as PendingAccount | null,
    setupDone: false,
    offer: undefined as "ask" | "available" | "otherAccount" | undefined,
    machine: false,
    sponsor: false,
    localError: start.localError,
    leaveError: undefined as string | undefined,
    earlierLocked: false,
    unlockError: undefined as string | undefined,
    usageConsent: { decided: true, allowedRuntimes: ["claude", "codex", "agy"], revision: 0 },
    refusal: undefined as string | undefined,
    switching: undefined as { from: string; to: string; threads: number } | undefined,
    threads: [] as Record<string, unknown>[],
    toasts: [] as { id: string; tone: string; title: string; detail?: string }[],
    runtimes: [
      runtime("codex", "Codex", {
        version: "0.177.0",
        models: [{ id: "gpt-5.5", label: "Default (recommended)", default: true }],
      }),
      runtime("claude", "Claude Code", { version: "2.1.48", loggedIn: false, login: "logged_out" }),
    ],
  };
  const snapshot = () => ({
    state: {
      connectionState: { kind: core.auth.kind === "signed_out" ? "disconnected" : "connected" },
      authState: core.auth,
      machines: core.machine
        ? [{ id: NEW_MAC, name: "Mac mini", platform: "macOS", online: true, isLocal: true, lastSeenMs: Date.now(), runtimes: core.runtimes,
            reported: { machineSettings: { daemonVersion: "0.1.0", registeredProjects: 0, labelRevision: 1, runtimePreferences: { disabled: [], revision: 1 }, usageConsent: core.usageConsent } } }]
        : [],
      projects: [],
      threads: core.threads,
      ...(core.refusal ? { accountRefusal: core.refusal } : {}),
      attention: [],
      subtasks: [],
      usage: EMPTY_USAGE,
      settings: {
        relayUrl: "ws://127.0.0.1:41237/ws",
        accountUrl: "http://127.0.0.1:41237",
        agentSetupDone: core.setupDone,
        ...(core.earlierLocked ? { earlierSignInLocked: true } : {}),
        ...(core.switching ? { accountSwitch: core.switching } : {}),
        ...(core.pending ? { pendingAccount: core.pending } : {}),
        ...(core.offer ? { localMachineOffer: core.offer } : {}),
      },
      toasts: core.toasts,
    },
    devices: [],
    threadDetails: {},
  });
  const refuse = (body: Record<string, unknown>) => new Response(JSON.stringify({ ok: false, error: "refused", ...body }), { status: 400 });
  const act = (action: Record<string, unknown>): Record<string, unknown> | Response => {
    switch (action.kind) {
      case "deleteAccountCopies":
        core.auth = { kind: "signed_out" };
        core.refusal = undefined;
        core.threads = [];
        return { kind: "ok" };
      case "answerAccountSwitch":
        core.switching = undefined;
        return { kind: "ok" };
      case "startLocalUse":
        if (core.localError) return refuse({ code: core.localError });
        core.auth = { kind: "local_only" };
        core.machine = true;
        return { kind: "ok" };
      case "leaveAccountForLocalUse":
        if (core.leaveError) return refuse({ code: core.leaveError });
        core.auth = { kind: "local_only" };
        core.machine = true;
        return { kind: "ok" };
      case "unlockEarlierSignIn":
        if (core.unlockError) return refuse({ code: core.unlockError });
        core.auth = { kind: "signed_in", accountId: "acc_first", deviceId: "dev_client", email: "user@example.test" };
        core.pending = null;
        return { kind: "signedIn", accountId: "acc_first", email: "user@example.test" };
      case "signInEmailOtp":
        if (start.signsIn !== "needs_keys") return { kind: "ok" };
        core.pending = { accountId: "acc_first", email: "user@example.test", serviceUrl: "http://127.0.0.1:41237", active: true };
        return { kind: "enrollmentRequired", accountId: "acc_first", email: "user@example.test", sponsorOnline: core.sponsor, sponsorReachable: core.sponsor, pairV1: true };
      case "startDevicePairing":
        if (!core.sponsor) return refuse({ account: { code: "no_sponsor", status: 409 } });
        if (core.pending) core.pending = { ...core.pending, joining: true };
        return { kind: "pairingStarted", pairingId: "rv_1", sas: "654321", expiresAt: Date.now() + 180_000 };
      case "checkDeviceSponsors":
        return { kind: "deviceSponsors", sponsorOnline: core.sponsor, sponsorReachable: core.sponsor, pairV1: true };
      case "forgetPendingAccount":
        core.pending = null;
        return { kind: "ok" };
      case "finishAgentSetup":
        core.setupDone = true;
        return { kind: "ok" };
      case "changeMachine": {
        const { op, runtime, enabled, allowedRuntimes } = action.command as { op: string; runtime: string; enabled: boolean; allowedRuntimes: string[] };
        if (op === "machine_usage_consent_set") {
          core.usageConsent = { decided: true, allowedRuntimes, revision: core.usageConsent.revision + 1 };
          return { kind: "ok" };
        }
        core.runtimes = core.runtimes.map(rt => (rt.id === runtime ? { ...rt, enabled } : rt));
        return { kind: "ok" };
      }
      case "createThread":
        return { kind: "threadCreated", threadId: "thr_first" };
      case "authProviders":
        return { kind: "authProviders", email: true, github: false, google: false };
      default:
        return { kind: "ok" };
    }
  };
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:41236", token: "tok_first", client: "bosun-desktop" },
    snapshot() as never,
    {
      fetchImpl: async (_url, init) => {
        const action = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push(action);
        const outcome = act(action);
        return outcome instanceof Response ? outcome : new Response(JSON.stringify({ ok: true, outcome, snapshot: snapshot() }), { status: 200 });
      },
    },
  );
  return {
    bridge,
    calls,
    /** What the core would report by itself. */
    report(next: { [K in keyof typeof core]?: (typeof core)[K] | undefined }) {
      Object.assign(core, next);
      (bridge as unknown as { applySnapshot(data: unknown): void }).applySnapshot(snapshot());
    },
  };
}
