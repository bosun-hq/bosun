// Test harness for P3 Zero-Click Local Mode & Settings -> 这台 Mac (headless + real macOS window screenshots).
import { host, mount, signal, Text, View } from "nsh";
import { ProtocolError } from "@bosun/protocol";
import { EnrollmentDesktop } from "../EnrollmentDesktop";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "./fixtures/fake";
import type { EnrollmentAdapter, VerifiedEnrollment } from "../src/enrollment/adapter";
import { absentLocalMachine, type LocalMachinePort, type LocalMachineState, type LocalOnlySession, type OtherDataDirectory } from "../src/enrollment/local-mode";
import { localService } from "../src/ui/local-service/service";
import { ThisMacPage } from "../src/ui/local-service/SettingsSection";
import { accountDetails } from "../src/enrollment/account";
import type { ClientIdentity } from "../src/identity";

const mode = host.params.mode ?? "local-ready";
const THIS_MAC_ID = "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa";

function createScriptedLocalPort(initial: LocalMachineState, opts: {
  delayMs?: number;
  failOnStart?: boolean;
  onAction?: (action: string) => void;
} = {}): LocalMachinePort & { push(next: LocalMachineState): void } {
  let state = initial;
  const listeners = new Set<(s: LocalMachineState) => void>();
  const emit = (next: LocalMachineState) => {
    state = next;
    for (const l of listeners) l(next);
    return next;
  };
  let disabled = initial.status === "disabled";
  const otherDataDirs = initial.otherDataDirs;

  const readyState = (m: "local" | "signed_in" = "local"): LocalMachineState => ({
    status: "ready",
    device: THIS_MAC_ID,
    version: "0.7.0",
    channel: "production",
    socketPath: "/tmp/bosun-test/run/local-relay.sock",
    dataDir: "/tmp/bosun-test/local",
    daemonInstanceId: "inst-001",
    mode: m,
    otherDataDirs,
  });

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    push: emit,
    async ensureReady(options) {
      opts.onAction?.(options?.explicitEnable ? "enable" : "ensureReady");
      if (disabled && !options?.explicitEnable) return emit({ status: "disabled", version: "0.7.0", otherDataDirs });
      disabled = false;
      emit({ status: "starting", startedAt: Date.now(), version: "0.7.0", otherDataDirs });
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.failOnStart) {
        opts.failOnStart = false;
        return emit({ status: "failed", reason: "本机服务启动超时，已自动恢复旧状态", version: "0.7.0", otherDataDirs });
      }
      return emit(readyState(options?.account ? "signed_in" : "local"));
    },
    async restart() {
      opts.onAction?.("restart");
      disabled = false;
      emit({ status: "restarting", device: THIS_MAC_ID, version: "0.7.0", otherDataDirs });
      await new Promise((r) => setTimeout(r, 20));
      return emit(readyState("local"));
    },
    async disable() {
      opts.onAction?.("disable");
      disabled = true;
      return emit({ status: "disabled", version: "0.7.0", otherDataDirs });
    },
    async enable() {
      return this.ensureReady({ explicitEnable: true });
    },
  };
}

import type { DataSource } from "../src/data/source";
import type { ProjectSource } from "../src/data/projects";

function makeLocalDataSource(online = true, withLocalThread = false): DataSource {
  const source: FakeDataSource & { projectSource?: ProjectSource } = new FakeDataSource({ connectDelayMs: 0, empty: !withLocalThread });
  const threads = source.threads.bind(source);
  source.threads = async () => (await threads()).filter(thread => withLocalThread && thread.id === "t-pay");
  source.projectSource = {
    async projects() {
      return online ? [{
        id: "prj_bosun",
        name: "bosun",
        path: "/Users/test/bosun",
        machineId: THIS_MAC_ID,
        branch: "main",
        remote: "",
        lastUsedAt: Date.now(),
        runtimes: ["Claude Code", "Codex"],
      }] : [];
    },
  };
  const origMachines = source.machines.bind(source);
  source.machines = async () => {
    const list = await origMachines();
    if (!online) return [];
    const first = list[0];
    // The first-launch scenario has finished its scan with no installed CLIs.
    // An absent inventory means the scan is still pending.
    return first ? [{ ...first, id: THIS_MAC_ID, name: "这台 Mac", online: true,
      ...(host.params.firstLaunch === "1" && { installedRuntimes: [] }) }] : [];
  };
  return source;
}

mount(() => {
  const actions = signal<string[]>([]);
  const logAction = (a: string) => actions.update((list) => [...list, a]);

  if (mode === "settings-page") {
    const sub = host.params.state ?? "ready";
    const otherDirs: OtherDataDirectory[] = host.params.other === "1"
      ? [{ path: "/Users/test/.bosun-other-account", reason: "other_account" }]
      : [];
    const initial: LocalMachineState = sub === "disabled"
      ? { status: "disabled", version: "0.7.0", otherDataDirs: otherDirs }
      : sub === "newer"
        ? { status: "newer_version_running", runningVersion: "0.9.0", otherDataDirs: otherDirs }
        : sub === "schema"
          ? { status: "schema_too_new", schemaVersion: 99, otherDataDirs: otherDirs }
          : sub === "failed"
            ? { status: "failed", reason: "新版本启动失败，已恢复到之前的服务", version: "0.7.0", otherDataDirs: otherDirs }
            : {
              status: "ready",
              device: THIS_MAC_ID,
              version: "0.7.0",
              channel: "production",
              socketPath: "/tmp/local-relay.sock",
              dataDir: "/tmp/local-data",
              daemonInstanceId: "inst-1",
              mode: "local",
              otherDataDirs: otherDirs,
            };
    const port = createScriptedLocalPort(initial, { onAction: logAction });
    const service = localService(port, { autoStart: false });
    return (
      <View class="flex-1 bg-background p-8">
        <ThisMacPage service={service} />
        <Text testID="fixture-actions" class="mt-4 text-xs text-helper">{actions().join(",")}</Text>
      </View>
    );
  }

  if (mode === "startup-delayed" || mode === "startup-failed") {
    const otherDirs: OtherDataDirectory[] = [{ path: "/Users/test/.bosun-other", reason: "other_account" }];
    const startTs = Date.now() - 400; // Already past the 300ms threshold for immediate inspection.
    const initial: LocalMachineState = mode === "startup-failed"
      ? { status: "failed", reason: "新版本启动失败，已恢复到之前的服务", version: "0.7.0", otherDataDirs: otherDirs }
      : { status: "starting", startedAt: startTs, version: "0.7.0", otherDataDirs: otherDirs };
    const port = createScriptedLocalPort(initial, { onAction: logAction });
    const service = localService(port, { autoStart: false });
    const source = makeLocalDataSource(true);
    return (
      <View class="flex-1">
        <Desktop source={source} localService={service} onSignIn={() => logAction("open-sign-in")} />
        <View
          role="button"
          testID="fixture-finish-start"
          accessibilityLabel="finish"
          onPress={() => port.push({
            status: "ready",
            device: THIS_MAC_ID,
            version: "0.7.0",
            channel: "production",
            socketPath: "/tmp/local-relay.sock",
            dataDir: "/tmp/local-data",
            daemonInstanceId: "inst-2",
            mode: "local",
            otherDataDirs: otherDirs,
          })}
          class="absolute right-4 top-14 h-7 items-center justify-center rounded bg-fill px-2"
        ><Text class="text-[11px] text-helper">就绪</Text></View>
        <Text testID="fixture-actions" class="absolute bottom-0 left-0 text-[10px]">{actions().join(",")}</Text>
      </View>
    );
  }

  // A package built without the helper. "unopened" is the same build whose local session cannot be opened, "first" signs
  // up the account's first device, which completes by itself without the recovery code exam.
  if (mode === "no-local-service" || mode === "no-local-service-unopened" || mode === "no-local-service-first") {
    const verified: VerifiedEnrollment = {
      kind: "verified",
      source: makeLocalDataSource(true),
      accountLabel: "acc_" + "a".repeat(26),
      deviceLabel: "这台 Mac",
      pairing: {
        canPairLocal: false,
        subscribe: () => () => {},
        async compare() { throw new Error("unused"); },
        async decline() {},
        async prepareMachine() { throw new Error("unused"); },
      },
      close() {},
    };
    const unserved: EnrollmentAdapter = {
      withoutLocalService: true,
      async resume() { return null; },
      async openLocalSession(): Promise<LocalOnlySession> {
        if (mode === "no-local-service-unopened") throw new Error("fixture: the local session cannot open");
        return { kind: "local", source: makeLocalDataSource(false), localMachine: absentLocalMachine(), close() {} };
      },
      async sendSignInCode(email) { logAction(`code:${email}`); },
      async signIn() {
        if (mode !== "no-local-service-first") return verified;
        return {
          kind: "first" as const, close() {},
          async prepare() { throw new Error("fixture: the first device completes by itself"); },
          async completeAutomatically() { logAction("completed-automatically"); return { ...verified, offerLocalMachine: false }; },
        };
      },
    };
    return (
      <View class="flex-1">
        <EnrollmentDesktop adapter={unserved} />
        <Text testID="fixture-actions" class="absolute bottom-0 left-0 text-[10px]">{actions().join(",")}</Text>
      </View>
    );
  }

  // Full P3 zero-click desktop launch + optional sign-in + sign-out back to local mode!
  const otherDirs: OtherDataDirectory[] = [{ path: "/Users/test/.bosun-other-account", reason: "other_account" }];
  const localPort = createScriptedLocalPort({
    status: "ready",
    device: THIS_MAC_ID,
    version: "0.7.0",
    channel: "production",
    socketPath: "/tmp/local-relay.sock",
    dataDir: "/tmp/local-data",
    daemonInstanceId: "inst-3",
    mode: "local",
    otherDataDirs: otherDirs,
  }, { onAction: logAction });

  let signedIn = false;
  let attachAttempts = 0;
  let detachAttempts = 0;
  const accountId = "acc_" + "a".repeat(26);
  const relay = "wss://relay.example.test/ws";
  const withLocalThread = mode === "local-upgrade" || mode === "local-upgrade-failure";
  const localSource = makeLocalDataSource(true, withLocalThread);
  const makeVerified = (): VerifiedEnrollment => {
    const source = makeLocalDataSource(true);
    return {
      kind: "verified",
      source,
      accountLabel: accountId,
      localAttachment: { account: accountId, relay, async enrollMachine() { throw new Error("unused fixture socket"); } },
      details: {
        relayHost: "relay.example.test", relayEndpoint: relay,
        profile: () => ({ account: accountId, labels: {} }),
        roster: () => [], subscribe: () => () => {}, securityCode: () => undefined,
        async testRecovery() { return false; }, async rename() {}, async remember() {},
        async removeDevice() { throw new Error("unexpected fixture device removal"); },
        async signOut() { signedIn = false; logAction("signed-out"); },
      },
      deviceLabel: "这台 Mac",
      localMachine: localPort,
      pairing: {
        canPairLocal: false,
        subscribe: () => () => {},
        async compare() { throw new Error("unused"); },
        async decline() {},
        async prepareMachine() { throw new Error("unused"); },
      },
      close() {},
    };
  };

  const adapter: EnrollmentAdapter = {
    async resume() {
      return signedIn ? makeVerified() : null;
    },
    async openLocalSession(): Promise<LocalOnlySession> {
      logAction("open-local-session");
      return {
        kind: "local",
        source: localSource,
        localMachine: localPort,
        localThreadIds: () => withLocalThread ? ["t-pay"] : [],
        async attachSignedInAccount(target) {
          if (target.account !== accountId || target.relay !== relay) throw new Error("wrong fixture account");
          if (++attachAttempts === 1 && mode === "local-upgrade-failure") {
            logAction("attach-failed");
            throw new ProtocolError("local_unavailable", "fixture daemon is starting");
          }
          logAction("attach-signed-in-account");
        },
        async detachSignedInAccount() {
          if (++detachAttempts === 1 && mode === "local-upgrade-failure") {
            logAction("detach-failed");
            throw new ProtocolError("busy", "fixture daemon is completing a command");
          }
          logAction("detached-signed-in-account");
        },
        close() {
          logAction("close-local-session");
        },
      };
    },
    async signIn() {
      signedIn = true;
      logAction("signed-in");
      return makeVerified();
    },
  };

  const launch = signal(0);
  let prompted = false;
  const claimFirstLaunchSignIn = async () => {
    if (prompted) return false;
    prompted = true;
    return true;
  };
  return (
    <View class="flex-1">
      <Each of={[launch()]}>{() => <EnrollmentDesktop adapter={adapter}
        {...(host.params.firstLaunch === "1" && { claimFirstLaunchSignIn })} />}</Each>
      <If when={host.params.firstLaunch === "1"}>
        <View role="button" testID="fixture-relaunch" class="h-6" onPress={() => launch.update(value => value + 1)}><Text>Relaunch fixture</Text></View>
      </If>
      <Text testID="fixture-actions" class="absolute bottom-0 left-0 text-[10px]">{actions().join(",")}</Text>
    </View>
  );
});
