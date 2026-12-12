import { host, mount, signal, Text, View } from "nsh";
import { EnrollmentDesktop } from "../EnrollmentDesktop";
import { FakeDataSource } from "./fixtures/fake";
import {
  EnrollmentFailure, unavailableEnrollment,
  type EnrollmentAdapter, type ExistingAccount, type JoinNotice, type SponsorAdapter, type VerifiedEnrollment,
} from "../src/enrollment/adapter";
import { onboarding } from "../src/enrollment/onboarding";
import { accountDetails } from "../src/enrollment/account";
import { loginMethodsClient } from "../src/enrollment/native-login-methods";
import type { ClientIdentity } from "../src/identity";
import { recordingPort } from "./localServicePort";

const mode = host.params.mode;

// Real enrollment and native login-methods composition with scripted account service responses.
const loginAccount = "acc_" + "abcdefgh".repeat(3) + "ab";
const loginSnapshot = (account: string) => ({
  account,
  email: { address: "us@example.test", verified: true, canSignIn: true, canChange: true },
  passkeys: [{ id: "pk-1", name: "iCloud 钥匙串", createdAt: Date.UTC(2026, 9, 1) }],
  github: [{ id: "gh-1", linkedAt: Date.UTC(2026, 8, 12), canSignIn: true }],
});
function loginTransport(mode: string) {
  let session = false;
  let probes = 0;
  const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { ...init, headers: { "Content-Type": "application/json", ...init.headers } });
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname.replace("/v0/account/login-methods", "");
    if (mode === "login-methods-403") return json({ error: "forbidden" }, { status: 403 });
    if (mode === "login-methods-404") return new Response("Not Found", { status: 404 });
    const cookie = new Headers(init?.headers).get("Cookie");
    if (path === "" && !cookie) {
      if (mode === "login-methods-snapshot") return json(loginSnapshot(loginAccount));
      // NSURLSession supplies an ambient cookie when the field is absent. The scripted ambient account differs from this one.
      if (mode === "login-methods-ambient" && cookie === null) return json(loginSnapshot("acc_" + "z".repeat(26)));
      if (mode === "login-methods-html") return new Response("<html>Welcome</html>", { headers: { "Content-Type": "text/html" } });
      if (mode === "login-methods-banner") return new Response("bosun-relay\n", { headers: { "Content-Type": "text/plain" } });
      if (mode === "login-methods-retry" && ++probes <= 2) {
        return new Response("{", { status: probes === 1 ? 400 : 200, headers: { "Content-Type": "application/json" } });
      }
      if (mode === "login-methods-malformed-401") return new Response("{", { status: 401, headers: { "Content-Type": "application/json" } });
      return json({ error: "unauthorized" }, { status: 401 });
    }
    if (path === "/reauth/email/begin") return new Response(null, { status: 204 });
    if (path === "/reauth/email/finish") {
      session = true;
      // Some NSH transports combine the fields. Expires contains a comma of its own.
      return new Response(null, { status: 204, headers: {
        "Set-Cookie": "better-auth.better-auth-passkey=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/, better-auth.session_token=fixture; Path=/; HttpOnly",
      } });
    }
    if (path === "" && cookie === "better-auth.session_token=fixture" && session) {
      return json(loginSnapshot(loginAccount));
    }
    return json({ error: "unauthorized" }, { status: 401 });
  };
}
async function loginDetails(mode: string) {
  const stored = JSON.stringify({ account: loginAccount, email: "us@example.test", labels: {} });
  const identity = {
    account: loginAccount, deviceId: "dev_" + "abcdefgh".repeat(3) + "ab", roster: () => [], onChange: () => () => {},
    securityCode: () => undefined, checkRecoveryCode: () => false,
  } as unknown as ClientIdentity;
  return accountDetails({
    identity, relay: "wss://relay.example.test/ws",
    storage: { async getSetting() { return stored; }, async setSetting() {} },
    loginMethods: loginMethodsClient("wss://relay.example.test/ws", loginAccount, loginTransport(mode)),
    async removeDevice() { throw new Error("unexpected fixture device removal"); },
    async signOut() {},
  });
}
const testGroup = "9PRA";

// A headless controller probe that does not render the production enrollment or recovery UI.
function LocalRecoveryProbe() {
  const resumes = signal(0);
  const resets = signal(0);
  const flow = onboarding({
    async resume() {
      resumes.update(value => value + 1);
      if (mode === "recovery-locked") {
        if (resumes() === 1) throw new Error("STORE_CREDENTIAL_LOCKED");
        return null;
      }
      throw new EnrollmentFailure("local_recovery_required");
    },
    async signIn() { throw new Error("Unexpected sign-in"); },
    async sendSignInCode() {},
    async resetLocalDevice() {
      resets.update(value => value + 1);
      if (resets() === 1) throw new EnrollmentFailure("local_recovery_pending");
    },
  });
  return <View>
    <Text testID="recovery-counts">{`reads ${resumes()} resets ${resets()}`}</Text>
    <Text testID="recovery-state">
      {`${flow.screen().kind} ${flow.localRecovery()?.confirming ? "confirming" : flow.localRecovery() ? "available" : "none"} ${flow.task.error() ?? "ok"}`}
    </Text>
    <View role="button" testID="recovery-request" onPress={flow.requestLocalDeviceReset}><Text>Request</Text></View>
    <View role="button" testID="recovery-cancel" onPress={flow.cancelLocalDeviceReset}><Text>Cancel</Text></View>
    <View role="button" testID="recovery-confirm" onPress={flow.confirmLocalDeviceReset}><Text>Confirm</Text></View>
    <View role="button" testID="recovery-retry" onPress={flow.retryLocalDevice}><Text>Retry</Text></View>
  </View>;
}

mount(() => {
  if (mode === "recovery-probe" || mode === "recovery-locked") return <LocalRecoveryProbe />;
  const confirmations = signal(0);
  // `staging`: the macOS Staging host's local-service port, on a recording fake (apps/client/LocalService.test.tsx). The 稍后 of the
  // first-use window is kept in memory here, and every port call is shown below.
  const serviceCalls = signal<string[]>([]);
  const stagingUpgrade = mode === "staging-upgrade";
  const staging = mode === "staging" || stagingUpgrade
    ? recordingPort({ state: stagingUpgrade ? "restart_pending" : "not_installed" }, {
      onCall: call => queueMicrotask(() => serviceCalls.update(list => [...list, call])),
      answer: call => stagingUpgrade && call === "update"
        ? { state: "ready", device: `dev_${"a".repeat(26)}`, paired: true } : undefined,
    }) : undefined;
  let listener: ((notice: JoinNotice) => void) | undefined;
  const added = signal<string[]>([]);
  const record = (event: string) => added.set([...added(), event]);
  const pairing: SponsorAdapter = {
    subscribe: (receive) => {
      listener = receive;
      return () => { listener = undefined; };
    },
    async compare(notice) {
      return {
        sas: "012345", expiresAt: notice.expiresAt, close() {},
        async confirm(matches) {
          if (!matches) return;
          if (notice.role === "machine") return {
            device: "fixture-notice-machine", name: "Joining Server", platform: "Linux",
            close() {}, async confirm() { record("added:joining-server"); },
          };
          return { device: "fixture-client", name: "Joining Mac", platform: "macOS", close() {}, async confirm() {} };
        },
      };
    },
    async decline() {},
    async prepareMachine(input) {
      if (input.transport === "remote") {
        if (input.code === "expired") throw new EnrollmentFailure("expired");
        return {
          name: "dev-vm", platform: "linux", role: "machine", device: "fixture-linux", transport: "remote",
          ...(input.code !== "old-version" && { idCode: ["K7Q2", "M4XD", "9PRA"] }),
          close() {}, async confirm() { record("added:dev-vm"); }, async decline() { record("declined:dev-vm"); },
        };
      }
      if (input.transport === "local" && mode === "transport") {
        return { name: "Test Mac", platform: "macOS", role: "machine", device: "fixture-machine", transport: "remote", close() {}, async confirm() {} };
      }
      if (input.transport === "local" && (mode === "first" || mode === "first-replace")) throw new EnrollmentFailure("local_unavailable");
      if (mode === "slow-local") await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      return {
        name: "Test Mac", platform: "macOS", role: "machine", device: "fixture-machine", transport: input.transport,
        close() {}, async confirm() {
          confirmations.set(confirmations() + 1);
          record("added:this-mac");
          if (mode === "ready-retry" && confirmations() === 1) throw new EnrollmentFailure("local_unavailable");
        },
      };
    },
    ...(mode === "sponsor" && {
      async inviteMachine() {
        const expiresAt = Date.now() + 60_000;
        return {
          command: "bosun join --invite TESTLOCATOR --relay wss://bosun.test",
          expiresAt,
          close() {},
          async compare() {
            await new Promise<void>((resolve) => setTimeout(resolve, 300));
            return {
              sas: "012345", expiresAt, close() {},
              async confirm(matches: boolean) {
                if (!matches) return;
                return {
                  name: "dev-vm", platform: "linux", role: "machine" as const, device: "fixture-linux", transport: "remote" as const,
                  close() {}, async confirm() { record("added:dev-vm"); }, async decline() { record("declined:dev-vm"); },
                };
              },
            };
          },
        };
      },
    }),
  };
  const account = (loginHost?: Awaited<ReturnType<typeof loginDetails>>): VerifiedEnrollment => {
    const signOutFixture = mode === "sign-out" || mode === "staging";
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (signOutFixture) record("relay-closed");
    };
    return {
      kind: "verified",
      accountLabel: "Test Account",
      deviceLabel: "Test Client",
      // The screenshot fixture shows a new account: an empty workspace behind the dialogs.
      source: new FakeDataSource({ empty: host.params.empty === "1" }),
      pairing, close,
      ...(loginHost && { details: loginHost }),
      ...(staging && { stagingLocalService: staging.port }),
      ...(signOutFixture && { details: {
        relayHost: "relay.example.test",
        relayEndpoint: "wss://relay.example.test/ws",
        profile: () => ({ account: "fixture-account", labels: {} }),
        roster: () => [], subscribe: () => () => {}, securityCode: () => undefined,
        async testRecovery() { return false; }, async rename() {}, async remember() {},
        async removeDevice() { throw new Error("unexpected fixture device removal"); },
        async signOut() {
          if (closed) throw new Error("session closed before queuing selector release");
          record("release-queued");
          close();
          await new Promise<void>(resolve => setTimeout(resolve, 1_000));
          record("release-finished");
        },
      } }),
    };
  };
  let limited = 0;
  const cachedMode = mode === "cached-reconnect" || mode === "cached-revoked";
  const adapter: EnrollmentAdapter = {
    async resume(_signal, showCached) {
      if (mode === "locked") throw new Error("STORE_CREDENTIAL_LOCKED");
      if (mode === "splash") await new Promise(() => {});
      if (cachedMode) {
        const cached = Object.assign(new FakeDataSource(), { readOnly: true as const, connection: () => "offline" as const });
        showCached?.(cached);
        await new Promise<void>(resolve => setTimeout(resolve, 400));
        if (mode === "cached-revoked") throw new EnrollmentFailure("revoked_device");
        return account();
      }
      if (typeof mode === "string" && /^login-methods(?:-|$)/.test(mode)) {
        return account(await loginDetails(mode));
      }
      return mode === "sponsor" || mode === "transport" || mode === "slow-local" || mode === "sign-out" || staging ? account() : null;
    },
    ...(cachedMode && {
      async openLocalSession() {
        record("local-session-started");
        return null;
      },
    }),
    ...((mode === "otp" || mode === "otp-replace") && {
      async sendSignInCode(email: string) {
        // The native network layer's denial of a host this build may not contact (capabilities.network.hosts).
        if (email === "blocked@example.test") throw Object.assign(new Error("network request is not granted"), { code: "ERR_ACCESS_DENIED" });
        // Three attempts for one address: throttled with a wait, then unreachable, then accepted.
        if (email === "limit@example.test") {
          limited += 1;
          if (limited === 1) throw new EnrollmentFailure("rate_limited", { afterMs: 30_000 });
          if (limited === 2) throw new EnrollmentFailure("network");
          return;
        }
        if (email !== "first@example.test") throw new EnrollmentFailure("failed");
      },
    }),
    async signIn(_signal, credentials) {
      if ((mode === "otp" || mode === "otp-replace") && (credentials?.email !== "first@example.test" || credentials.otp !== "123456")) {
        throw new EnrollmentFailure("invalid_code");
      }
      if (mode === "first" || mode === "otp") {
        return {
          kind: "first", close() {},
          async completeAutomatically() { return account(); },
          async prepare() { throw new Error("No prior owner"); },
        };
      }
      if (mode === "first-replace" || mode === "otp-replace" || mode === "ready-success" || mode === "ready-retry") {
        return {
          kind: "first", close() {},
          async prepare() {
            let revealed = false;
            return {
              revealRecoveryCode() {
                if (revealed) throw new Error("Already revealed");
                revealed = true;
                return ["7QK4", "M2XD", testGroup, "H3VN", "B8ZE", "T6WC", "J1YF", "5GLS"];
              },
              replacesLocalData: true, challengeGroup: 3,
              close() {},
              async confirm(group) {
                if (group !== testGroup) throw new EnrollmentFailure("recovery_group");
                return account();
              },
            };
          },
        };
      }
      // Use prototype methods to catch UI code that clones or spreads the adapter handle.
      return new class implements ExistingAccount {
        kind = "existing" as const;
        sponsorOnline = mode !== "offline";
        async resetByEmail() { return account(); }
        close() {}
        async requestApproval() {
          if (mode === "sponsor-disappeared") throw new EnrollmentFailure("no_sponsor");
          if (mode === "late") await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
          return {
            sas: "012345", expiresAt: Date.now() + 5_000, close() {},
            async confirm(matches: boolean) {
              if (!matches) throw new EnrollmentFailure("mismatch");
              await new Promise<void>((resolve) => setTimeout(resolve, 300));
              return account();
            },
          };
        }
        async recover(code: string) {
          if (code !== "test recovery fixture") throw new Error(code);
          return account();
        }
      };
    },
  };

  return (
    <View class="flex-1">
      <EnrollmentDesktop adapter={mode === "unavailable" ? unavailableEnrollment : adapter}
        {...(typeof host.params.install === "string" && { linuxInstall: { url: host.params.install } })} />
      <If when={mode === "ready-success" || mode === "ready-retry"}>
        <Text testID="fixture-confirmations">{confirmations()}</Text>
      </If>
      <Text testID="fixture-added" class="absolute bottom-0 left-0 text-xs">{added().join(",")}</Text>
      <If when={staging}>{service => <View class="absolute bottom-4 left-0 gap-1">
        <Text testID="fixture-service-calls" class="text-xs">{`calls:${serviceCalls().join("|")}`}</Text>
        <Text testID="fixture-service-subscribers" class="text-xs">{(serviceCalls(), `subscribers:${service().subscribers()}`)}</Text>
        <View testID="fixture-service-restart" role="button" accessibilityLabel="restart" onPress={() => service().port.emit({ state: "restart_pending" })}><Text class="text-xs">emit restart</Text></View>
      </View>}</If>
      <If when={mode === "sponsor"}>
        <View role="button" testID="fixture-machine-notice"
          onPress={() => listener?.({ id: "machine-request", role: "machine", expiresAt: Date.now() + 5_000 })}>
          <Text>Machine notice</Text>
        </View>
        <View role="button" testID="fixture-notice" onPress={() => listener?.({ id: "request", expiresAt: Date.now() + 5_000 })}>
          <Text>Test join notice</Text>
        </View>
      </If>
    </View>
  );
});
