// The iPhone account flow on fake enrollment adapters: no native modules, so it runs headless at 390x844 (`platform: "ios"`).
// `mode` picks the account (first / first-replace / existing / verified, with the failures the desktop fixtures have); `events` lists what the fake relay
// and sponsor were asked to do, so a test can tell a press had its effect. The recovery code of the first account is `7KQ2 M9XD 3HF8 R5WB
// 0NTY C6VE G4ZJ 2PSA`; the confirmation asks group 3.
import { host, mount, signal, Text, View } from "nsh";
import type { DataSource } from "../src/data/source";
import { createStore } from "../src/store";
import {
  EnrollmentFailure,
  type EnrollmentAdapter, type ExistingAccount, type JoinNotice, type SponsorAdapter, type VerifiedEnrollment,
} from "../src/enrollment/adapter";
import { MobileAccountGate } from "../src/ui/mobile/MobileAccountGate";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { MobileVerified } from "../src/ui/mobile/account/MobileVerified";
import type { SettingsAccount } from "../src/ui/settings/AccountPage";
import { FakeDataSource } from "./fixtures/fake";
import { frameOf } from "../src/ui/measure";
import { TouchProbe } from "./touchProbe";

const mode = host.params.mode ?? "first";
const fixtureCode = ["7KQ2", "M9XD", "3HF8", "R5WB", "0NTY", "C6VE", "G4ZJ", "2PSA"];

function Shell(props: { source: DataSource; settingsAccount?: SettingsAccount }) {
  const store = createStore(props.source);
  void store.load();
  return <MobileShell store={store} settingsAccount={props.settingsAccount} />;
}

mount(() => {
  const events = signal<string[]>([]);
  const codeFrame = signal("");
  const record = (event: string) => events.set([...events(), event]);
  let listener: ((notice: JoinNotice) => void) | undefined;
  // The request this phone is asked to approve: the machine one has an identification code, the client one a name and a platform.
  const pairing: SponsorAdapter = {
    subscribe: (receive) => { listener = receive; return () => { listener = undefined; }; },
    async compare(notice) {
      if (mode === "compare-fails") throw new EnrollmentFailure("failed");
      return {
        sas: "482913", expiresAt: notice.expiresAt, close() {},
        async confirm(matches) {
          if (!matches) { record("sas:rejected"); return; }
          record("sas:matched");
          if (notice.role === "machine") return {
            device: "fixture-machine", name: "dev-vm", platform: "linux", detail: "Ubuntu 24.04 · x64", idCode: ["K7Q2", "M4XD", "9PRA"],
            close() {}, async confirm() { record("approved:machine"); }, async decline() { record("declined:machine"); },
          };
          return {
            device: "fixture-client", name: "MacBook Pro", platform: "macOS 16.1", close() {},
            async confirm() { record("approved:MacBook Pro"); if (mode === "commit-fails") throw new EnrollmentFailure("failed"); },
            async decline() { record("declined:MacBook Pro"); },
          };
        },
      };
    },
    async decline(notice) { record(`declined:${notice.id}`); },
    async prepareMachine() { throw new EnrollmentFailure("local_unavailable"); },
  };
  const account = (): VerifiedEnrollment => ({
    kind: "verified", accountLabel: "Test Account", deviceLabel: "Test iPhone",
    source: new FakeDataSource({ empty: host.params.empty === "1" }), pairing, close() {},
  });
  const adapter: EnrollmentAdapter = {
    async resume(_signal, showCached) {
      if (mode === "splash") await new Promise(() => {});
      if (mode === "unreadable") throw new EnrollmentFailure("local_unreadable");
      if (mode === "cached") {
        showCached?.(account().source);
        await new Promise(() => {});
      }
      if (mode === "signed-in") return {
        ...account(),
        details: {
          relayHost: "relay.example.test", relayEndpoint: "wss://relay.example.test/ws",
          profile: () => ({ account: "test", email: "user@example.test", labels: {} }),
          roster: () => [], subscribe: () => () => {}, securityCode: () => undefined,
          async testRecovery() { return false; }, async rename() {}, async remember() {},
          async removeDevice() { throw new Error("unexpected removal"); },
          async signOut() { record("signout"); },
        },
      };
      return mode === "verified" || mode === "compare-fails" || mode === "commit-fails" ? account() : null;
    },
    async discardLocal() { record("discard"); },
    ...(mode !== "welcome" && {
      async sendSignInCode(email: string) {
        record(`code:${email}`);
        // What the native network layer throws for a host this build may not contact, an unreachable
        // service and a throttled one: the classifier, not the fixture, decides what the screen says.
        if (email === "fail@example.test") throw Object.assign(new Error("network request is not granted"), { code: "ERR_ACCESS_DENIED" });
        if (email === "offline@example.test") throw new TypeError("fetch failed");
        if (email === "limit@example.test") throw new EnrollmentFailure("rate_limited", { afterMs: 30_000 });
        if (email === "unknown@example.test") throw new EnrollmentFailure("failed");
      },
    }),
    async signIn(_signal, credentials) {
      if (credentials && credentials.otp !== "123456") throw new EnrollmentFailure("failed");
      if (mode === "first") {
        return {
          kind: "first", close() {},
          async completeAutomatically() { record("auto"); return account(); },
          async prepare() { throw new Error("No prior owner"); },
        };
      }
      if (mode === "first-replace" || mode === "welcome") {
        return {
          kind: "first", close() {},
          async prepare() {
            let revealed = false;
            return {
              revealRecoveryCode() {
                if (revealed) throw new Error("Already revealed");
                revealed = true;
                return [...fixtureCode];
              },
              replacesLocalData: true, challengeGroup: 3, close() {},
              async confirm(group) {
                if (group !== "3HF8") throw new EnrollmentFailure("recovery_group");
                return account();
              },
            };
          },
        };
      }
      return new class implements ExistingAccount {
        kind = "existing" as const;
        sponsorOnline = mode !== "offline";
        close() {}
        async requestApproval() {
          if (mode === "sponsor-gone") throw new EnrollmentFailure("no_sponsor");
          return {
            sas: "482913", expiresAt: Date.now() + 5 * 60_000, close() {},
            async confirm(matches: boolean) {
              if (!matches) throw new EnrollmentFailure("mismatch");
              await new Promise<void>((resolve) => setTimeout(resolve, 200));
              return account();
            },
          };
        }
        async recover(code: string) {
          record("recover");
          if (code !== "MY-RECOVERY-CODE") throw new EnrollmentFailure("invalid_recovery");
          return account();
        }
      };
    },
  };
  const methods = host.params.methods === "1"
    ? { github: () => record("github"), passkey: () => record("passkey") }
    : undefined;
  const relay = host.params.relay === "0" ? undefined : {
    host: "relay.example.test",
    async change(entered: string) {
      record(`relay:${entered}`);
      if (entered === "bad") throw new EnrollmentFailure("failed");
    },
  };
  return (
    <View class="flex-1 bg-background">
      <MobileAccountGate adapter={adapter} relay={relay} methods={methods}
        renderCached={() => <Text testID="fixture-cached">离线工作区</Text>}
        render={(verified, _local, signOut) => <MobileVerified account={verified} signOut={signOut} shell={Shell} />} />
      <If when={host.params.events !== "0"}>
        <Text testID="fixture-events" class="absolute bottom-0 left-0 text-[10px] text-description">{events().join(",")}</Text>
      </If>
      <If when={host.params.notice !== "0"}>
        <View role="button" testID="fixture-notice" accessibilityLabel="fixture notice" class="absolute left-0 top-0 h-5 w-5"
          onPress={() => listener?.({ id: "request", expiresAt: Date.now() + 5 * 60_000 })} />
        <View role="button" testID="fixture-machine-notice" accessibilityLabel="fixture machine notice" class="absolute left-6 top-0 h-5 w-5"
          onPress={() => listener?.({ id: "machine-request", role: "machine", expiresAt: Date.now() + 5 * 60_000 })} />
        <View role="button" testID="fixture-short-notice" accessibilityLabel="fixture short notice" class="absolute left-12 top-0 h-5 w-5"
          onPress={() => listener?.({ id: "short", expiresAt: Date.now() + 3_000 })} />
      </If>
      <TouchProbe />
      <If when={host.params.measureCode === "1"}>
        <View class="absolute right-0 top-0" style={{ width: 1, height: 1 }} testID="probe-code-digits"
          onPress={() => void frameOf("account-code:digits").then((frame) => codeFrame.set(`code-frame:${JSON.stringify(frame)}`))}>
          <Text class="absolute opacity-0">{codeFrame()}</Text>
        </View>
      </If>
    </View>
  );
});
