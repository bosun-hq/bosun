// A local-service port that writes down every call it gets (the fake of src/enrollment/staging-local-service.ts underneath), for the
// tests of 安装本机服务: root `bun test` (tests/client-local-service) and the headless screens (LocalService.test.tsx). Pure TS.
import {
  fakeStagingLocalService, type StagingLocalServicePort, type StagingLocalServiceState, type StagingPairingConsent,
} from "../src/enrollment/staging-local-service";

export type Recorded = ReturnType<typeof recordingPort>;

export function recordingPort(initial: StagingLocalServiceState = { state: "not_installed" }, options: {
  /** Answer of operations ("install", "restart", "downgrade", "update", "uninstall"), instead of the fake's: the state to resolve with (and emit), or nothing for the fake's own. */
  answer?: (call: string) => StagingLocalServiceState | undefined;
  delayMs?: number;
  /** `status()` does not answer until `release()`: the host has not checked yet. */
  holdStatus?: boolean;
  /** Called with each call as it is made (a headless fixture shows the log on screen). */
  onCall?: (call: string) => void;
} = {}) {
  const fake = fakeStagingLocalService(initial);
  const calls: string[] = [];
  const note = (call: string) => { calls.push(call); options.onCall?.(call); };
  const grants: StagingPairingConsent[] = [];
  const installs: Array<StagingPairingConsent | undefined> = [];
  let subscribers = 0;
  let released = false;
  const waiting: Array<() => void> = [];
  const wait = () => options.delayMs ? new Promise<void>(resolve => setTimeout(resolve, options.delayMs)) : Promise.resolve();
  const answer = async (call: string, fallback: () => Promise<StagingLocalServiceState>) => {
    // A slow install shows its progress while it runs, as the real port does.
    if (call === "install" && options.delayMs) fake.emit({ state: "installing" });
    await wait();
    const forced = options.answer?.(call);
    if (forced) return fake.emit(forced);
    return fallback();
  };
  const port: StagingLocalServicePort & { emit: typeof fake.emit } = {
    emit: fake.emit,
    snapshot() { note("snapshot"); return fake.snapshot(); },
    subscribe(listener) {
      note("subscribe"); subscribers++;
      const stop = fake.subscribe(listener);
      let stopped = false;
      return () => { if (!stopped) { stopped = true; subscribers--; note("unsubscribe"); } stop(); };
    },
    status() {
      note("status");
      if (!options.holdStatus || released) return fake.status();
      return new Promise<StagingLocalServiceState>(resolve => { waiting.push(() => resolve(fake.snapshot())); });
    },
    authorizePairing() { note("authorizePairing"); const grant = fake.authorizePairing(); grants.push(grant); return grant; },
    install(request) {
      note(`install${request?.pairingConsent ? "(grant)" : "()"}${request?.restart ? "+restart" : ""}${request?.downgrade ? "+downgrade" : ""}`);
      installs.push(request?.pairingConsent);
      return answer("install", () => fake.install(request));
    },
    update(request) {
      note(`update${request?.restart ? "(restart)" : request?.downgrade ? "(downgrade)" : "()"}`);
      return answer(request?.restart ? "restart" : request?.downgrade ? "downgrade" : "update", () => fake.update(request));
    },
    uninstall() { note("uninstall"); return answer("uninstall", () => fake.uninstall()); },
  };
  return {
    port, calls, grants, installs, subscribers: () => subscribers,
    /** Answers the `status()` calls held by `holdStatus`; later ones answer at once. */
    release() { released = true; for (const answer of waiting.splice(0)) answer(); },
  };
}

/** The calls the UI may make by itself: reads. */
export const reads = new Set(["snapshot", "subscribe", "unsubscribe", "status"]);
