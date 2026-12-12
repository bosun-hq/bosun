// An isolated local daemon and account adapter. No network, keychain or real CLI.
import { cleanup, host, keymap, mount, Storage } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import { EnrollmentDesktop } from "../EnrollmentDesktop";
import type { CommandActions } from "../src/commands/types";
import type { DataEvent, Machine } from "../src/data/types";
import type { EnrollmentAdapter, VerifiedEnrollment } from "../src/enrollment/adapter";
import type { LocalMachinePort, LocalMachineState } from "../src/enrollment/local-mode";
import { rectsOf } from "../src/ui/measure";
import { FakeDataSource } from "./fixtures/fake";

const local = "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const mode = host.params.mode;
const unused = async (): Promise<never> => { throw new Error("Unexpected fixture action"); };
const row = (id: RuntimeSummary["id"], version: string, login: RuntimeSummary["login"] = "logged_in"): RuntimeSummary =>
  ({ id, version, login, limits: [], healthy: true, accountCount: login === "logged_in" ? 1 : null });

mount(() => {
  let scanned = false;
  let revision = 4;
  let conflict = mode === "retry";
  const disabled = new Set(["opencode"]);
  const calls: string[] = [];
  const log = (event: string) => {
    calls.push(event);
    return Storage.setItem("fixture-actions", calls.join(","));
  };
  const list = (): RuntimeSummary[] | null => {
    if (!scanned && mode === "scanning") return null;
    if (!scanned && mode === "partial") return [row("claude", "2.1.332")];
    if (!scanned && (mode === "empty" || mode === "empty-rescan-failed")) return [];
    const direct = [row("claude", "2.1.332"), row("codex", "0.174.0", !scanned && mode === "login" ? "logged_out" : "logged_in")];
    if (mode === "stable") return direct;
    return [...direct, { ...row("opencode", "0.4.12"), profiles: ["opencode_native_default"] },
      row("agy", "1.5.28", "logged_out"),
      ...(mode === "login" ? [row("grok", "1.5.1"), row("dsh", "0.7.8", "unknown")] : [])];
  };
  const source = new FakeDataSource({ connectDelayMs: 0, empty: true });
  source.machines = async (): Promise<Machine[]> => {
    const installed = list();
    return [
      { id: "remote", name: "Remote server", online: true, lastSeen: "", runtimes: [row("kiro", "1.0.0")] },
      { id: local, name: "开发机 MacBook Pro", online: true, lastSeen: "", taskProfileChildren: true,
        ...(!scanned && mode === "partial" && { runtimeScanPending: true as const }),
        machineSettings: { registeredProjects: 0, labelRevision: 0, daemonVersion: "0.1.4", runtimePreferences: { revision, disabled: [...disabled] } },
        ...(installed && { installedRuntimes: installed, runtimes: installed.filter(rt => !disabled.has(rt.id)) }) },
    ];
  };
  if (mode === "partial") {
    // Deliver the completed inventory through the live machines event, without a manual refresh.
    const observers = new Set<(event: DataEvent) => void>();
    const subscribe = source.subscribe.bind(source);
    source.subscribe = listener => {
      observers.add(listener);
      const stop = subscribe(listener);
      return () => { observers.delete(listener); stop(); };
    };
    cleanup(keymap.bind("alt+f", () => {
      scanned = true;
      void source.machines().then(machines => {
        for (const observer of observers) observer({ type: "machines", machines });
      });
    }, { when: "always" }));
  }
  const actions: CommandActions = {
    createThread: unused, promoteQueued: unused, retryQueued: unused, answer: unused,
    provideSecret: unused, declineSecret: unused, deleteSecret: unused,
    async setRuntimeEnabled(id, runtime, enabled, expected) {
      if (id !== local || expected !== revision) throw new Error("stale_revision");
      await log(`${runtime}:${enabled}:${expected}`);
      // Simulate a concurrent, unrelated edit immediately before the second write.
      if (conflict && revision === 5) {
        conflict = false;
        revision++;
        throw new Error("stale_revision");
      }
      revision++;
      if (enabled) disabled.delete(runtime);
      else disabled.add(runtime);
    },
    async refreshRuntimes(id) {
      if (id !== local) throw new Error("wrong target");
      await log("refresh");
      if ((mode === "refresh-failed" || mode === "empty-rescan-failed") && !scanned) {
        scanned = true;
        throw new Error("offline");
      }
      scanned = true;
    },
  };
  Object.assign(source, { commandActions: actions });
  const ready: LocalMachineState = { status: "ready", device: local, version: "0.1.4", channel: "production",
    socketPath: "", dataDir: "", daemonInstanceId: "fixture", mode: "local", otherDataDirs: [] };
  let state: LocalMachineState = mode === "failed" ? { status: "failed", reason: "本机服务未就绪", otherDataDirs: [] } : ready;
  const port: LocalMachinePort = {
    snapshot: () => state, subscribe: () => () => {}, async ensureReady() { return state = ready; },
    restart: unused, disable: unused, enable: unused,
  };
  const signedIn = (): VerifiedEnrollment => ({
    kind: "verified", accountLabel: "fixture", deviceLabel: "Mac",
    source: new FakeDataSource({ connectDelayMs: 0, empty: true }),
    pairing: { canPairLocal: false, subscribe: () => () => {}, compare: unused, decline: unused, prepareMachine: unused },
    close() {},
  });
  let firstOpen = true;
  const adapter: EnrollmentAdapter = {
    async resume() { return mode === "signed-in" ? signedIn() : null; },
    async openLocalSession() {
      if (mode === "open-failed" && firstOpen) { firstOpen = false; throw new Error("fixture unavailable"); }
      return { kind: "local", localMachine: port, source, close() {} };
    },
    async authProviders() {
      await log("providers");
      return { github: true, google: true, email: true, passkey: true };
    },
    sendSignInCode: async email => log(`code:${email}`),
    async signIn(_abort, credentials) {
      if (credentials?.otp !== "123456") throw new Error("unexpected code");
      await log("verified");
      return {
        kind: "first", close() {},
        async completeAutomatically() { await log("auto"); return signedIn(); },
        async prepare() { throw new Error("Clean enrollment must not ask for a recovery code"); },
      };
    },
    async signInWithPasskey() { await log("passkey"); return signedIn(); },
    async signInWithOAuth(provider, abort, options) {
      await log(provider);
      options?.onReopenReady?.(() => void log("reopen"));
      return new Promise((_, reject) => abort.addEventListener("abort", () => reject(new Error("cancelled"))));
    },
  };
  cleanup(keymap.bind("alt+m", () => {
    void rectsOf("onboarding-").then(frames => Storage.setItem("fixture-stage", JSON.stringify(frames)));
  }, { when: "always" }));
  return <EnrollmentDesktop adapter={adapter} claimFirstLaunchSignIn={async () => mode !== "upgrade"} />;
});
