// The production `LoginMethodsPort` (apps/client/src/enrollment/login-methods-port.ts) against scripted clients: how every real error maps
// to the page's failure kinds, the capability probe, cancellation, passkeys only where a platform supplies them, and the recovery
// rotation's handling of an uncertain confirmation. The same port against a REAL account service is tests/integration/client-login-methods-wiring.test.ts.
import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { EnrollmentFailure } from "../../apps/client/src/enrollment/adapter";
import { LoginMethodsFailure, type LoginMethodsFailureKind } from "../../apps/client/src/enrollment/login-methods";
import {
  accountLoginMethodsPort, buildLoginMethodsPort, methodsOf, type LoginMethodsHost, type PasskeyPlatform,
} from "../../apps/client/src/enrollment/login-methods-port";
import { LoginMethodsError, type LoginMethods, type LoginMethodsErrorCode } from "../../apps/client/src/enrollment/native-login-methods";

const snapshot: LoginMethods = {
  account: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa",
  email: { address: "us@example.test", verified: true, canSignIn: true, canChange: true },
  passkeys: [{ id: "pk1", name: "iCloud", createdAt: 1_700_000_000_000 }, { id: "pk2", name: null, createdAt: null }],
  github: [{ id: "gh1", linkedAt: null, canSignIn: true }],
};

type Calls = string[];
function host(over: Partial<LoginMethodsHost["client"]> = {}, extra: Partial<LoginMethodsHost> = {}) {
  const calls: Calls = [];
  const signals: AbortSignal[] = [];
  const client = {
    async list(signal: AbortSignal) { calls.push("list"); signals.push(signal); return snapshot; },
    async probe(signal: AbortSignal) { calls.push("probe"); signals.push(signal); return "supported" as const; },
    async beginEmailReauth(email: string, signal: AbortSignal) { calls.push(`reauth-begin:${email}`); signals.push(signal); },
    async finishEmailReauth(email: string, otp: string, signal: AbortSignal) { calls.push(`reauth-finish:${email}:${otp}`); signals.push(signal); return snapshot; },
    async beginPasskeyReauth() { throw new Error("no passkey reauth expected"); },
    async beginPasskeyRegistration() { throw new Error("no passkey registration expected"); },
    async deletePasskey(id: string, signal: AbortSignal) { calls.push(`delete:${id}`); signals.push(signal); return snapshot; },
    async unlinkGithub(id: string, signal: AbortSignal) { calls.push(`unlink:${id}`); signals.push(signal); return snapshot; },
    async beginEmailChange(email: string, signal: AbortSignal) { calls.push(`change-begin:${email}`); signals.push(signal); },
    async finishEmailChange(email: string, otp: string, signal: AbortSignal) { calls.push(`change-finish:${email}:${otp}`); signals.push(signal); return snapshot; },
    clearSession() { calls.push("clear"); },
    ...over,
  } as unknown as LoginMethodsHost["client"];
  return { calls, signals, host: { client, email: () => "us@example.test", ...extra } as LoginMethodsHost };
}

const kindOf = async (work: Promise<unknown>): Promise<LoginMethodsFailureKind> => {
  try { await work; } catch (error) { if (error instanceof LoginMethodsFailure) return error.kind; throw error; }
  throw new Error("expected a failure");
};
const failing = (code: LoginMethodsErrorCode, status?: number) => ({
  async deletePasskey() { throw new LoginMethodsError(code, undefined, status); },
});

describe("the account service's refusals become the page's failure kinds", () => {
  const table: [LoginMethodsErrorCode, LoginMethodsFailureKind][] = [
    ["unauthorized", "reauth_required"], ["reauth_required", "reauth_required"], ["forbidden", "forbidden"], ["disabled", "forbidden"],
    ["wrong_account", "forbidden"], ["last_method", "last_method"], ["not_found", "gone"], ["invalid_code", "invalid_code"],
    ["expired_code", "expired_code"], ["invalid_passkey", "invalid_passkey"], ["email_in_use", "email_in_use"],
    ["method_limit", "method_limit"], ["rate_limit", "rate_limited"], ["network", "offline"], ["unexpected", "unknown"], ["invalid", "unknown"],
  ];
  for (const [code, kind] of table) {
    test(`${code} -> ${kind}`, async () => {
      const { host: h } = host(failing(code));
      expect(await kindOf(buildLoginMethodsPort(h).removePasskey("pk1"))).toBe(kind);
    });
  }
  test("unavailable is a server without the endpoint only when it was a 404", async () => {
    expect(await kindOf(buildLoginMethodsPort(host(failing("unavailable", 404)).host).removePasskey("pk1"))).toBe("unsupported");
    expect(await kindOf(buildLoginMethodsPort(host(failing("unavailable", 503)).host).removePasskey("pk1"))).toBe("unknown");
    expect(await kindOf(buildLoginMethodsPort(host(failing("unavailable")).host).removePasskey("pk1"))).toBe("unknown");
  });
  test("invalid means a bad address when sending the change and a spent code when confirming it", async () => {
    const { host: h } = host({
      async beginEmailChange() { throw new LoginMethodsError("invalid", undefined, 400); },
      async finishEmailChange() { throw new LoginMethodsError("invalid", undefined, 400); },
    });
    const port = buildLoginMethodsPort(h);
    expect(await kindOf(port.startChangeEmail("x@example.test"))).toBe("invalid_email");
    expect(await kindOf(port.confirmChangeEmail("x@example.test", "123456"))).toBe("expired_code");
  });
  test("a failure that is not the client's own is kept honest: unknown, never a guess that it was applied", async () => {
    const { host: h } = host({ async deletePasskey() { throw new Error("secret address us@example.test"); } });
    const failure = await buildLoginMethodsPort(h).removePasskey("pk1").catch(error => error);
    expect(failure).toBeInstanceOf(LoginMethodsFailure);
    expect(failure.kind).toBe("unknown");
    expect(JSON.stringify(failure)).not.toContain("us@example.test");
    expect(String(failure.message)).not.toContain("us@example.test");
  });
  test("sign-in and rotation failures map by their codes", async () => {
    const cases: [unknown, LoginMethodsFailureKind][] = [
      [new ProtocolError("bad_recovery_code", "x"), "invalid_recovery_code"], [new ProtocolError("recovery_pending", "x"), "recovery_pending"],
      [new ProtocolError("recovery_upgrade_required", "x"), "unsupported"], [new ProtocolError("seq_conflict", "x"), "conflict"],
      [new ProtocolError("reauth_required", "x"), "reauth_required"], [new ProtocolError("network", "x"), "offline"],
      [new EnrollmentFailure("network"), "offline"], [new EnrollmentFailure("rate_limited"), "rate_limited"],
      [new EnrollmentFailure("invalid_code"), "invalid_code"], [new EnrollmentFailure("failed"), "unknown"],
    ];
    for (const [error, kind] of cases) {
      const { host: h } = host({}, { rotation: rotation({ async beginAuthorization() { throw error; } }) });
      const port = buildLoginMethodsPort(h);
      expect(await kindOf(port.recoveryStepUp!.sendCode("us@example.test"))).toBe(kind);
    }
  });
});

describe("the list", () => {
  test("rows carry only what the service reported", () => {
    expect(methodsOf(snapshot)).toEqual([
      { kind: "email", id: "email", address: "us@example.test", canChange: true, canSignIn: true },
      { kind: "passkey", id: "pk1", name: "iCloud", createdAt: 1_700_000_000_000 },
      { kind: "passkey", id: "pk2" },
      { kind: "github", id: "gh1" },
    ]);
  });
  test("a list read goes through the client with the joined signal", async () => {
    const { host: h, calls } = host();
    expect((await buildLoginMethodsPort(h).listMethods()).map(method => method.id)).toEqual(["email", "pk1", "pk2", "gh1"]);
    expect(calls).toEqual(["list"]);
  });
});

describe("cancellation really cancels", () => {
  const hanging = (calls: Calls) => ({
    list: (signal: AbortSignal) => new Promise<LoginMethods>((_, reject) => {
      calls.push("list");
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  test("the caller's signal aborts the request in flight and the failure is `cancelled`", async () => {
    const calls: Calls = [];
    const { host: h, signals } = host(hanging(calls));
    const port = buildLoginMethodsPort(h);
    const controller = new AbortController();
    const pending = port.listMethods(controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(await kindOf(pending)).toBe("cancelled");
    expect(signals.length).toBe(0);
  });
  test("an already aborted signal never reaches the client", async () => {
    const { host: h, calls } = host();
    const controller = new AbortController();
    controller.abort();
    expect(await kindOf(buildLoginMethodsPort(h).removePasskey("pk1", controller.signal))).toBe("cancelled");
    expect(calls).toEqual([]);
  });
  test("close() aborts what is in flight, forgets the session and leaves the port usable", async () => {
    const calls: Calls = [];
    const { host: h, calls: seen } = host(hanging(calls));
    const port = buildLoginMethodsPort(h);
    const pending = port.listMethods();
    await Promise.resolve();
    port.close();
    expect(await kindOf(pending)).toBe("cancelled");
    expect(seen).toContain("clear");
    const again = host();
    const reopened = buildLoginMethodsPort(again.host);
    reopened.close();
    expect((await reopened.listMethods()).length).toBe(4);
  });
  test("every mutating call hands the client a signal that follows the caller's", async () => {
    const { host: h, signals } = host();
    const port = buildLoginMethodsPort(h);
    const controller = new AbortController();
    await port.removePasskey("pk1", controller.signal);
    await port.unlinkGitHub("gh1", controller.signal);
    await port.startChangeEmail("new@example.test", controller.signal);
    await port.confirmChangeEmail("new@example.test", "123456", controller.signal);
    await port.reauth!.sendCode("us@example.test", controller.signal);
    await port.reauth!.verifyCode("us@example.test", "123456", controller.signal);
    expect(signals.length).toBe(6);
    controller.abort();
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });
});

describe("the capability probe", () => {
  test("a definite answer is kept for the session, and concurrent callers share one request", async () => {
    const { host: h, calls } = host();
    const port = buildLoginMethodsPort(h);
    expect(await Promise.all([port.probe!(), port.probe!()])).toEqual(["supported", "supported"]);
    expect(await port.probe!()).toBe("supported");
    expect(calls.filter(call => call === "probe").length).toBe(1);
  });
  test("an unsupported answer is asked again, so updating the server is noticed without restarting", async () => {
    let answer: "supported" | "unsupported" = "unsupported";
    const { host: h, calls } = host({ async probe() { calls.push("probe"); return answer; } });
    const port = buildLoginMethodsPort(h);
    expect(await port.probe!()).toBe("unsupported");
    answer = "supported";
    expect(await port.probe!()).toBe("supported");
    expect(calls.filter(call => call === "probe").length).toBe(2);
  });
  test("a probe that could not ask is a failure, not a verdict", async () => {
    const { host: h } = host({ async probe() { throw new LoginMethodsError("network"); } });
    expect(await kindOf(buildLoginMethodsPort(h).probe!())).toBe("offline");
  });
});

describe("passkeys exist only where the platform supplies WebAuthn", () => {
  test("without a platform: canAddPasskey is false, no passkey verification is offered and adding is refused before any request", async () => {
    const { host: h, calls } = host();
    const port = buildLoginMethodsPort(h);
    expect(port.canAddPasskey).toBe(false);
    expect(port.reauth!.verifyPasskey).toBeUndefined();
    expect(await kindOf(port.addPasskey())).toBe("unsupported");
    expect(calls).toEqual([]);
  });
  test("with a platform: registration and assertion run the client's ceremony, and a dismissed window cancels it", async () => {
    const events: string[] = [];
    const ceremony = (name: string) => ({
      options: { challenge: "c".repeat(20) },
      async finish() { events.push(`${name}-finish`); return snapshot; },
      cancel() { events.push(`${name}-cancel`); },
    });
    const platform: PasskeyPlatform = {
      async create() { events.push("create"); return { id: "x" } as never; },
      async get() { events.push("get"); return { id: "x" } as never; },
    };
    const { host: h } = host({
      beginPasskeyRegistration: async () => ceremony("add"), beginPasskeyReauth: async () => ceremony("reauth"),
    } as never, { passkeys: platform });
    const port = buildLoginMethodsPort(h);
    expect(port.canAddPasskey).toBe(true);
    await port.addPasskey();
    await port.reauth!.verifyPasskey!();
    expect(events).toEqual(["create", "add-finish", "get", "reauth-finish"]);
    events.length = 0;
    const dismissed = host({ beginPasskeyRegistration: async () => ceremony("add") } as never, {
      passkeys: { ...platform, async create() { throw Object.assign(new Error("x"), { name: "NotAllowedError" }); } },
    });
    expect(await kindOf(buildLoginMethodsPort(dismissed.host).addPasskey())).toBe("cancelled");
    expect(events).toEqual(["add-cancel"]);
  });
});

describe("what a host supplies", () => {
  test("no native client means no port: the button is not drawn", () => {
    expect(accountLoginMethodsPort({ profile: () => ({ account: "a", labels: {} }) })).toBeUndefined();
  });
  test("without a rotation the recovery code is not offered", () => {
    const { host: h } = host();
    const port = accountLoginMethodsPort({ loginMethods: h.client as never, profile: () => ({ account: "a", email: "us@example.test", labels: {} }) })!;
    expect(port.canRegenerateRecovery).toBe(false);
    expect(port.recoveryStepUp).toBeUndefined();
    expect(port.canAddPasskey).toBe(false);
    expect(port.reauth!.email).toBe("us@example.test");
  });
  test("the address typed to verify is remembered for the recovery step when the profile has none", async () => {
    const { host: h } = host({}, { email: () => undefined, rotation: rotation({}) });
    const port = buildLoginMethodsPort(h);
    expect(port.reauth!.email).toBeUndefined();
    expect(port.recoveryStepUp!.email).toBeUndefined();
    await port.reauth!.verifyCode("typed@example.test", "123456");
    expect(port.recoveryStepUp!.email).toBe("typed@example.test");
    port.close();
    expect(port.recoveryStepUp!.email).toBeUndefined();
  });
});

// ---- the recovery rotation ----

type Status = "none" | "pending" | "committed" | "superseded" | "conflict";
function rotation(over: Record<string, unknown> = {}) {
  const log: string[] = [];
  const session = { account: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa", signedInAt: Date.now(), supported: true, async commit() { throw new Error("unused"); } };
  const port = {
    log,
    async beginAuthorization(email: string) { log.push(`begin:${email}`); },
    async finishAuthorization(email: string, otp: string) { log.push(`finish:${email}:${otp}`); return session; },
    clearAuthorization() { log.push("clear-auth"); },
    async prepare(current: string) {
      log.push(`prepare:${current}`);
      let closed = false;
      return {
        code: "B1-ABCDEFGHJKMNPQRSTVWXYZ2345-ABCD-EFGH-JKMN-PQRS-TVWX-YZ23-4567-89AB",
        async confirm(reentered: string): Promise<"committed" | "superseded" | "conflict"> { log.push(`confirm:${reentered.length}`); return "committed"; },
        close() { closed = true; log.push("prep-close"); void closed; },
      };
    },
    async pending(): Promise<Status> { log.push("pending"); return "none"; },
    async resume(input: { replacementCode: string; currentCode?: string }): Promise<"committed" | "superseded" | "conflict"> {
      log.push(`resume:${input.replacementCode.length}:${input.currentCode}`); return "committed";
    },
    ...over,
  };
  return port as typeof port & NonNullable<LoginMethodsHost["rotation"]>;
}
const credentials = { currentCode: "OLD-CODE", email: "us@example.test", otp: "123456" };

describe("regenerating the recovery code", () => {
  test("needs the credentials the page collected: without them it is refused before anything is sent", async () => {
    const rot = rotation();
    const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
    expect(await kindOf(port.regenerateRecoveryCode())).toBe("unsupported");
    expect(rot.log).toEqual([]);
  });
  test("signs in again, prepares with the current code and hands the page the whole code as its parts", async () => {
    const rot = rotation();
    const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
    const issued = await port.regenerateRecoveryCode(credentials);
    expect(rot.log).toEqual(["finish:us@example.test:123456", "prepare:OLD-CODE"]);
    expect(issued.requiresReentry).toBe(true);
    expect(issued.groups.length).toBe(10);
    expect(issued.groups.join("-")).toBe("B1-ABCDEFGHJKMNPQRSTVWXYZ2345-ABCD-EFGH-JKMN-PQRS-TVWX-YZ23-4567-89AB");
    await issued.confirmSaved(issued.groups.join("-"));
    expect(rot.log).toContain("confirm:69");
  });
  test("a wrong current code fails as such and nothing stays prepared", async () => {
    const rot = rotation({ async prepare() { throw new ProtocolError("bad_recovery_code", "x"); } });
    const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
    expect(await kindOf(port.regenerateRecoveryCode(credentials))).toBe("invalid_recovery_code");
  });
  test("a typed code that differs is refused and the same preparation can be confirmed again", async () => {
    let attempts = 0;
    const rot = rotation({
      async prepare() {
        return {
          code: "B1-X-A", close() {},
          async confirm(): Promise<"committed"> { attempts++; if (attempts === 1) throw new ProtocolError("bad_recovery_code", "x"); return "committed"; },
        };
      },
    });
    const issued = await buildLoginMethodsPort(host({}, { rotation: rot }).host).regenerateRecoveryCode(credentials);
    expect(await kindOf(issued.confirmSaved("wrong"))).toBe("invalid_recovery_code");
    await issued.confirmSaved("right");
    expect(attempts).toBe(2);
  });
  test("a lost reply after the entry was journalled retries by resuming with the same two codes, not by confirming again", async () => {
    let status: Status = "none";
    let resumed = 0;
    const rot = rotation({
      async prepare() {
        return {
          code: "B1-X-A", close() {},
          async confirm(): Promise<"committed"> { status = "pending"; throw new ProtocolError("network", "lost"); },
        };
      },
      async pending() { return status; },
      async resume(input: { replacementCode: string; currentCode?: string; authorization?: unknown }) {
        resumed++;
        expect(input.replacementCode).toBe("typed");
        expect(input.currentCode).toBe("OLD-CODE");
        expect(input.authorization).toBeDefined();
        return "committed" as const;
      },
    });
    const issued = await buildLoginMethodsPort(host({}, { rotation: rot }).host).regenerateRecoveryCode(credentials);
    expect(await kindOf(issued.confirmSaved("typed"))).toBe("offline");
    await issued.confirmSaved("typed");
    expect(resumed).toBe(1);
  });
  test("a lost reply before anything was journalled confirms the same preparation again", async () => {
    let confirms = 0;
    const rot = rotation({
      async prepare() {
        return { code: "B1-X-A", close() {}, async confirm(): Promise<"committed"> { confirms++; if (confirms === 1) throw new ProtocolError("network", "x"); return "committed"; } };
      },
      async resume() { throw new Error("must not resume"); },
    });
    const issued = await buildLoginMethodsPort(host({}, { rotation: rot }).host).regenerateRecoveryCode(credentials);
    expect(await kindOf(issued.confirmSaved("typed"))).toBe("offline");
    await issued.confirmSaved("typed");
    expect(confirms).toBe(2);
  });
  test("a rotation that was superseded or conflicted did not take effect", async () => {
    for (const outcome of ["superseded", "conflict"] as const) {
      const rot = rotation({ async prepare() { return { code: "B1-X-A", close() {}, async confirm() { return outcome; } }; } });
      const issued = await buildLoginMethodsPort(host({}, { rotation: rot }).host).regenerateRecoveryCode(credentials);
      expect(await kindOf(issued.confirmSaved("typed"))).toBe("conflict");
    }
  });
  test("discard forgets an unconfirmed preparation, and close() clears the sign-in", async () => {
    const rot = rotation();
    const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
    const issued = await port.regenerateRecoveryCode(credentials);
    issued.discard!();
    expect(rot.log).toContain("prep-close");
    port.close();
    expect(rot.log).toContain("clear-auth");
  });
});

describe("a staged rotation", () => {
  test("status maps the journal: committed is active, a rotation the list moved past is cleared without codes", async () => {
    for (const [status, expected] of [["none", "none"], ["pending", "pending"], ["committed", "active"], ["superseded", "ended"], ["conflict", "ended"]] as const) {
      const rot = rotation({ async pending() { return status; } });
      const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
      expect(await port.stagedRecovery!.status()).toBe(expected);
      expect(rot.log.filter(line => line.startsWith("resume")).length).toBe(expected === "ended" ? 1 : 0);
    }
  });
  test("finishing a pending one needs both codes and a fresh sign-in; an active one needs only the new code", async () => {
    const rot = rotation();
    const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
    expect(await kindOf(port.stagedRecovery!.finish({ newCode: "NEW", currentCode: "OLD" }))).toBe("reauth_required");
    expect(rot.log).toEqual([]);
    await port.stagedRecovery!.finish({ newCode: "NEW", currentCode: "OLD", email: "us@example.test", otp: "123456" });
    expect(rot.log).toEqual(["finish:us@example.test:123456", "resume:3:OLD"]);
    rot.log.length = 0;
    await port.stagedRecovery!.finish({ newCode: "NEW" });
    expect(rot.log).toEqual(["resume:3:undefined"]);
  });
  test("a rotation that ended differently than asked is reported, never as success", async () => {
    const rot = rotation({ async resume() { return "conflict" as const; } });
    const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
    expect(await kindOf(port.stagedRecovery!.finish({ newCode: "NEW" }))).toBe("conflict");
  });
  test("abandon never drops a pending one: it reports what the signed list says, and 'unresolved' stays pending", async () => {
    for (const [result, expected] of [["unresolved", "pending"], ["none", "none"], ["committed", "active"], ["conflict", "ended"], ["superseded", "ended"]] as const) {
      const rot = rotation({ async abandon() { return result; } });
      const port = buildLoginMethodsPort(host({}, { rotation: rot }).host);
      expect(await port.stagedRecovery!.abandon()).toBe(expected);
    }
  });
  test("any failure after the entry was journalled keeps it findable: a spent preparation is never confirmed again", async () => {
    for (const code of ["reauth_required", "rate_limited", "network"]) {
      let confirms = 0;
      let resumes = 0;
      const rot = rotation({
        async prepare() { return { code: "B1-X-A", close() {}, async confirm(): Promise<"committed"> { confirms++; throw new ProtocolError(code, "x"); } }; },
        async pending() { return "pending" as const; },
        async resume() { resumes++; return "committed" as const; },
      });
      const issued = await buildLoginMethodsPort(host({}, { rotation: rot }).host).regenerateRecoveryCode(credentials);
      await kindOf(issued.confirmSaved("typed"));
      await issued.confirmSaved("typed");
      expect([confirms, resumes]).toEqual([1, 1]);
    }
  });
  test("a probe that finds a 403 is forbidden, and is asked again", async () => {
    const { host: h, calls } = host({ async probe() { calls.push("probe"); return "forbidden" as const; } });
    const port = buildLoginMethodsPort(h);
    expect(await port.probe!()).toBe("forbidden");
    expect(await port.probe!()).toBe("forbidden");
    expect(calls.filter(call => call === "probe").length).toBe(2);
  });
});
