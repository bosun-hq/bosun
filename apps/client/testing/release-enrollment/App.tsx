import { cleanup, host, mount, platform, signal, Text, View } from "nsh";
import { testFrameReplayStore } from "../../../../packages/identity/src/frame-replay.fixture";
import type { DataSource } from "../../src/data/source";
import { desktopEnrollment } from "../../src/enrollment/desktop";
import { readNativeAccountCookie, requestNativeAccount } from "../../src/enrollment/native-account-http";
import { nativeAccountFetch } from "../../src/enrollment/native-account-transport";
import { provisioningRelay } from "../../src/enrollment/provisioning-relay";

function accountAdapter(relay: ReturnType<typeof provisioningRelay>, mounts: boolean[] = []) {
  const credentials = new Map<string, string>();
  const settings = new Map<string, unknown>();
  let cachedThread = false;
  const acceptFrame = testFrameReplayStore();
  return desktopEnrollment({
    relay,
    stores: {
      secureStore: {
        async get(slot) { return credentials.get(slot) ?? null; },
        async set(slot, value) { credentials.set(slot, value); },
        async delete(slot) { credentials.delete(slot); },
      },
      localStore: {
        async bindAccount(account) {
          const owner = settings.get("projection-account-v0");
          if (owner && owner !== account) return false;
          settings.set("projection-account-v0", account);
          return true;
        },
        async getSetting(_scope, key) { return settings.get(key) ?? null; },
        async setSetting(_scope, key, value) { settings.set(key, value); },
        async purgeAccount(_account, _discardDrafts, replacement) {
          settings.clear();
          cachedThread = false;
          if (replacement) settings.set("projection-account-v0", replacement);
        },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    },
    async mount() {
      mounts.push(cachedThread);
      cachedThread = true;
      // Credential stores and the presentation are fixtures. Account and device
      // authentication, signed device lists, and key grants use the real relay.
      const source = { connection: () => "offline", subscribe: () => () => {} } as unknown as DataSource;
      return { source, close() {} };
    },
  });
}

mount(() => {
  const { endpoint, control, email, cookieProbe, cookiePhase } = host.params as Record<string, string>;
  const result = signal("");
  const lifetime = new AbortController();
  const abort = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
  cleanup(() => lifetime.abort());
  const output = () => <View>{result() ? <Text testID="release-enrollment-result">{result()}</Text> : null}</View>;
  if (cookieProbe) {
    void verifyCookies(cookieProbe, cookiePhase === "seed", abort).then(
      () => result.set("Passed"), error => result.set("Failed: " + error.message),
    );
    return output();
  }
  const relay = provisioningRelay(endpoint!, nativeAccountFetch);
  let stage = "first device verification";
  async function signIn(adapter: ReturnType<typeof accountAdapter>, address = email!) {
    await adapter.sendSignInCode!(address, abort);
    const response = await fetch(control + "/otp?" + new URLSearchParams({ email: address }), { signal: abort });
    if (!response.ok) throw new Error("Fixture OTP unavailable");
    return adapter.signIn(abort, { email: address, otp: await response.text() });
  }
  void (async () => {
    const mounts: boolean[] = [];
    const originalDevice = accountAdapter(relay, mounts);
    const first = await signIn(originalDevice);
    if (first.kind !== "first") throw new Error("Expected unbound account");
    stage = "first device binding";
    const draft = await first.prepare(abort);
    const groups = draft.revealRecoveryCode();
    const recovery = groups.join("-");
    const bound = await draft.confirm(groups[draft.challengeGroup - 1]!, abort);
    first.close();
    bound.close();

    stage = "added device verification";
    const existing = await signIn(accountAdapter(relay));
    if (existing.kind !== "existing") throw new Error("Expected bound account");
    stage = "added device recovery";
    const added = await existing.recover(recovery, abort);
    existing.close();
    added.close();
    if (added.accountLabel !== bound.accountLabel || added.deviceLabel === bound.deviceLabel) {
      throw new Error("Expected a different device on the same account");
    }

    stage = "login methods";
    const methods = relay.loginMethods(bound.accountLabel);
    try {
      if (await methods.probe(abort) !== "supported") throw new Error("Expected login methods support");
      await methods.beginEmailReauth(email!, abort);
      const response = await fetch(control + "/otp?" + new URLSearchParams({ email: email! }), { signal: abort });
      if (!response.ok) throw new Error("Fixture reauthentication OTP unavailable");
      await methods.finishEmailReauth(email!, await response.text(), abort);
      if ((await methods.list(abort)).account !== bound.accountLabel) throw new Error("Wrong account");
    } finally { methods.dispose(); }

    stage = "new account on the first device";
    const replacement = await signIn(originalDevice, `new-${email!}`);
    if (replacement.kind !== "first") throw new Error("Expected another new account");
    const pending = await replacement.prepare(abort);
    if (!pending.replacesLocalData) throw new Error("Expected replacement disclosure");
    const switched = await pending.confirm(pending.revealRecoveryCode()[pending.challengeGroup - 1]!, abort);
    replacement.close();
    switched.close();
    if (switched.accountLabel === bound.accountLabel || mounts.length !== 2 || mounts[1]) {
      throw new Error("Replacement opened the old account's local history");
    }
    result.set("Passed");
  })().catch(() => result.set("Failed during " + stage));
  return output();
});

async function verifyCookies(origin: string, seed: boolean, signal: AbortSignal) {
  if (seed && (await fetch(origin + "/seed", { signal })).status !== 204) {
    throw new Error("Ambient-cookie seed did not answer 204");
  }
  const observe = () => fetch(origin + "/observe", { signal }).then(response => response.json());
  const account = (headers?: HeadersInit) => requestNativeAccount(nativeAccountFetch, origin + "/account", {
    signal, ...(headers && { headers }),
  });

  const before = await observe();
  if (!before.ambient || before.response || before.explicit) {
    throw new Error(seed ? "Default cookie jar was not seeded" : "Wrong persistent cookies after restart");
  }
  const anonymous = await account();
  if (readNativeAccountCookie(anonymous, "fixture_response") !== "fixture_response=local" ||
      readNativeAccountCookie(anonymous, "fixture_other") !== "fixture_other=local") {
    throw new Error("Account response did not expose both Set-Cookie values");
  }
  const inbound = await anonymous.json();
  if (inbound.ambient || inbound.response || inbound.explicit) {
    throw new Error("Anonymous account request sent a cookie");
  }
  const explicit = await (await account({ Cookie: "fixture_explicit=provided" })).json();
  if (explicit.ambient || explicit.response || !explicit.explicit) {
    throw new Error("Explicit cookie did not arrive on its own");
  }
  const after = await observe();
  if (!after.ambient || after.response || after.explicit) {
    throw new Error("Account response changed the default cookie jar");
  }
  if (seed && platform.os === "ios") {
    // NSH terminates the host when this test returns. Give the simulator's default
    // cookie jar time to write the control cookie before the cold-relaunch check.
    await new Promise<void>(resolve => setTimeout(resolve, 5_000));
  }
}
