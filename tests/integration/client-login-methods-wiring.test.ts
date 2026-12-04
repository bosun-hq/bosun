// 管理登录方式 through the production wiring against a REAL in-process account service: `buildLoginMethodsPort` over the native login-methods
// client (`provisioningRelay(...).loginMethods`, the factory the app's desktop host uses) and the device-side recovery rotation. The
// service is `startRelay` from apps/account, as in apps/account/src/login-methods.test.ts and client-recovery-rotation.test.ts.
// Also the runtime half of the "no web page for account management" rule: every request the port makes is recorded, and none goes to /admin.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs"; // Bun has no temporary-directory API.
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, keyActiveEntry,
} from "@bosun/identity";
import { b64u, ProtocolError } from "@bosun/protocol";
import { testAccountAuth } from "../../apps/account/src/access-fixture";
import { initializeRecoveryCheckpointLedger } from "../../apps/account/src/recovery-checkpoints";
import { startRelay } from "../../apps/account/src/server";
import { LoginMethodsFailure } from "../../apps/client/src/enrollment/login-methods";
import { buildLoginMethodsPort, type PasskeyPlatform } from "../../apps/client/src/enrollment/login-methods-port";
import { eraseMaterials, recoverJoinedDevice } from "../../apps/client/src/enrollment/joined-device";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";
import { bindRecoveryAuthorization, recoveryRotation } from "../../apps/client/src/enrollment/recovery-rotation";

const text = new TextEncoder();
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const bytes = (...parts: (number | Uint8Array)[]) => Uint8Array.from(parts.flatMap(part => typeof part === "number" ? [part] : [...part]));
const hash = async (value: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", value));

/** A software authenticator: what the platform's WebAuthn would return, signed with a key it keeps (as in apps/account's login-methods test). */
async function authenticator(origin: string) {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey));
  const credential = random(32);
  const id = b64u(credential);
  const rp = await hash(text.encode(new URL(origin).hostname));
  const cose = bytes(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32, point.slice(1, 33), 0x22, 0x58, 32, point.slice(33));
  const authData = bytes(rp, 0x45, 0, 0, 0, 0, new Uint8Array(16), 0, credential.length, credential, cose);
  const attestation = bytes(0xa3, 0x63, text.encode("fmt"), 0x64, text.encode("none"),
    0x68, text.encode("authData"), 0x58, authData.length, authData, 0x67, text.encode("attStmt"), 0xa0);
  const data = (type: string, challenge: string) => text.encode(JSON.stringify({ type, challenge, origin }));
  const fields = { id, rawId: id, type: "public-key" as const, clientExtensionResults: {} };
  let counter = 0;
  const platform: PasskeyPlatform = {
    async create(options) {
      return { ...fields, response: { clientDataJSON: b64u(data("webauthn.create", options.challenge)), attestationObject: b64u(attestation),
        authenticatorData: b64u(authData), publicKeyAlgorithm: -7, transports: ["internal"] } } as RegistrationResponseJSON;
    },
    async get(options) {
      const count = new Uint8Array(4);
      new DataView(count.buffer).setUint32(0, ++counter);
      const authenticatorData = bytes(rp, 5, count);
      const clientDataJSON = data("webauthn.get", options.challenge);
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, bytes(authenticatorData, await hash(clientDataJSON))));
      const integer = (value: Uint8Array) => {
        const start = value.findIndex(byte => byte !== 0);
        const magnitude = start === -1 ? new Uint8Array(1) : value.slice(start);
        const positive = magnitude[0]! & 0x80 ? bytes(0, magnitude) : magnitude;
        return bytes(2, positive.length, positive);
      };
      const elements = bytes(integer(raw.slice(0, 32)), integer(raw.slice(32)));
      return { ...fields, response: { authenticatorData: b64u(authenticatorData), clientDataJSON: b64u(clientDataJSON),
        signature: b64u(bytes(0x30, elements.length, elements)) } } as AuthenticationResponseJSON;
    },
  };
  return platform;
}

const abort = () => AbortSignal.timeout(8_000);
const failureKind = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof LoginMethodsFailure) return error.kind; throw error; }
  throw new Error("expected a failure");
};

/**
 * The app's own transport, untouched: the client sets its own `Origin` (the http form of the relay endpoint it was given, as it does for
 * sign-in and the rotation commit) and this wrapper only records what was requested. The account service is configured with exactly that
 * origin (`accountServer`), so a client that sent no Origin, or a different one, would be refused with 403 and these tests would fail.
 */
function transport(endpoint: string, requested: string[]) {
  return provisioningRelay(endpoint, (url, options) => {
    expect(options?.credentials).toBe("omit");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).has("Cookie")).toBe(true);
    requested.push(`${options?.method ?? "GET"} ${new URL(url).pathname}`);
    return fetch(url, options);
  });
}

/** An in-process account service whose configured origin is the one a client derives from its endpoint (127.0.0.1 and the port). */
function accountServer(extra: Partial<Parameters<typeof startRelay>[0]> = {}, matchOrigin = true) {
  const auth = testAccountAuth("open");
  let port: number | undefined;
  if (matchOrigin) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    port = probe.port!;
    void probe.stop(true);
    auth.options.origin = `http://127.0.0.1:${port}`;
  }
  const server = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1", accountAuth: auth.options, ...(port !== undefined && { port }), ...extra });
  return { auth, server, endpoint: `ws://127.0.0.1:${server.port}/ws` };
}

async function enroll(network: ReturnType<typeof provisioningRelay>, sent: Map<string, string>, email: string) {
  const original = createAccount();
  const client = createDevice("client");
  const signal = abort();
  await network.sendCode(email, signal);
  const enrollment = await network.signIn(email, sent.get(email)!, signal);
  const genesis = genesisEntry(original.keys, joinRequest(client, original.keys.account), Date.now());
  await enrollment.bind(JSON.stringify(genesis), original.keys.account, signal);
  enrollment.close();
  return { original, client, genesis, account: original.keys.account };
}

test("the production port lists, verifies, changes and removes through a real account service, and never asks for a web page", async () => {
  const { auth, server, endpoint } = accountServer();
  const requested: string[] = [];
  try {
    await server.ready;
    const network = transport(endpoint, requested);
    const email = "wiring@example.test";
    const { account } = await enroll(network, auth.sent, email);
    const platform = await authenticator(auth.options.origin);
    const port = buildLoginMethodsPort({ client: network.loginMethods(account), email: () => email, passkeys: platform });

    // The server has the endpoints; the list needs verification first, and a passkey platform exists in this host.
    const empty = await fetch(auth.options.origin + "/v0/account/login-methods", {
      headers: { Origin: auth.options.origin, Cookie: "" },
    });
    expect(empty.status).toBe(401);
    expect(await empty.json()).toEqual({ error: "unauthorized" });
    const unsignedWrite = await fetch(auth.options.origin + "/v0/account/login-methods/github/unlink", {
      method: "POST",
      headers: { Origin: auth.options.origin, Cookie: "", "Content-Type": "application/json" },
      body: JSON.stringify({ id: "fixture-identity" }),
    });
    expect(unsignedWrite.status).toBe(401);
    expect(await unsignedWrite.json()).toEqual({ error: "unauthorized" });
    expect(await port.probe!()).toBe("supported");
    expect(port.canAddPasskey).toBe(true);
    expect(await failureKind(port.listMethods())).toBe("reauth_required");
    // A wrong code is refused as such; the right one opens the list.
    await port.reauth!.sendCode(email);
    expect(await failureKind(port.reauth!.sendCode(email))).toBe("rate_limited");
    expect(await failureKind(port.reauth!.verifyCode(email, "000000"))).toBe("invalid_code");
    await port.reauth!.verifyCode(email, auth.sent.get(email)!);
    const first = await port.listMethods();
    expect(first).toEqual([expect.objectContaining({ kind: "email", id: "email", address: email, canChange: true, canSignIn: true })]);

    // Add a passkey (ceremony run by the platform), see it listed, then leave the page and verify again with the passkey.
    await port.addPasskey();
    const withKey = await port.listMethods();
    const key = withKey.find(method => method.kind === "passkey");
    expect(key).toBeDefined();
    port.close();
    expect(await failureKind(port.listMethods())).toBe("reauth_required");
    await port.reauth!.verifyPasskey!();
    expect((await port.listMethods()).filter(method => method.kind === "passkey").length).toBe(1);

    // Change the address: a code to the NEW address, confirmed with that code only.
    const next = "wiring-new@example.test";
    expect(await failureKind(port.startChangeEmail("not-an-address"))).toBe("invalid_email");
    await port.startChangeEmail(next);
    expect(await failureKind(port.confirmChangeEmail(next, "000000"))).toBe("invalid_code");
    await port.confirmChangeEmail(next, auth.sent.get(next)!);
    expect((await port.listMethods())[0]).toMatchObject({ kind: "email", address: next });

    // Remove the passkey; removing it again is `gone`.
    await port.removePasskey(key!.id);
    expect((await port.listMethods()).filter(method => method.kind === "passkey")).toEqual([]);
    expect(await failureKind(port.removePasskey(key!.id))).toBe("gone");

    // Cancellation reaches the request: an aborted signal never completes, and close() forgets the session.
    const controller = new AbortController();
    const pending = port.listMethods(controller.signal);
    controller.abort();
    expect(await failureKind(pending)).toBe("cancelled");
    port.close();
    expect(await failureKind(port.listMethods())).toBe("reauth_required");

    // Everything the port asked for went to the account service's own API; no web page.
    expect(requested.length).toBeGreaterThan(10);
    for (const request of requested) {
      expect(request).toMatch(/^(GET|POST) \/(v0\/account\/login-methods|api\/auth\/|v0\/accounts)/);
      expect(request).not.toContain("/admin");
    }
  } finally { await server.stop(); }
});

test("a server without the endpoints is detected by the probe and refuses every call as unsupported", async () => {
  // No account auth: the relay has no /v0/account/login-methods at all, as an older or self-hosted server.
  const server = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1" });
  const requested: string[] = [];
  try {
    await server.ready;
    const network = transport(`ws://127.0.0.1:${server.port}/ws`, requested);
    const port = buildLoginMethodsPort({ client: network.loginMethods(createAccount().keys.account), email: () => "x@example.test" });
    expect(await port.probe!()).toBe("unsupported");
    // Asked again next time (not remembered), and the sign-in step says so too.
    expect(await port.probe!()).toBe("unsupported");
    expect(await failureKind(port.reauth!.sendCode("x@example.test"))).toBe("unsupported");
    for (const request of requested) expect(request).not.toContain("/admin");
  } finally { await server.stop(); }
});

test("regenerating the recovery code through the port rotates the account key on the real service, and the new code recovers a device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-login-wiring-"));
  const checkpointPath = join(dir, "independent-checkpoint");
  initializeRecoveryCheckpointLedger(checkpointPath);
  const { auth, server, endpoint } = accountServer({ dbPath: join(dir, "account.sqlite"), recoveryCheckpointPath: checkpointPath });
  const requested: string[] = [];
  const network = transport(endpoint, requested);
  const recovered = createDevice("client");
  const email = "wiring-rotation@example.test";
  let journal: string | null = null;
  let original: ReturnType<typeof createAccount> | undefined;
  try {
    await server.ready;
    const enrolled = await enroll(network, auth.sent, email);
    original = enrolled.original;
    const { client, genesis, account } = enrolled;
    const list = DeviceList.verify([genesis], { account });
    const socket = await network.connect(account, client, abort());
    const initial = accountKey({ list, author: client, at: Date.now() });
    try {
      await socket.append(initial.entry);
      list.append(initial.entry);
      for (const grant of initial.grants) await socket.grant(grant);
      const activate = keyActiveEntry(list, deviceSigner(client), initial.entry.key, Date.now());
      await socket.append(activate);
      list.append(activate);
    } finally { initial.material.secret.fill(0); socket.close(); }
    const rotation = recoveryRotation({
      account, device: client, relay: endpoint, trustedList: () => list,
      connect: signal => network.connect(account, client, signal),
      reauthenticate: {
        begin: (address, signal) => network.sendCode(address, signal),
        finish: (address, otp, signal) => bindRecoveryAuthorization(account, network.signIn(address, otp, signal)),
      },
      journal: { async read() { return journal; }, async save(value) { journal = value; }, async clear() { journal = null; } },
    });
    const port = buildLoginMethodsPort({ client: network.loginMethods(account), rotation, email: () => email });
    let code = "";
    try {
      expect(port.canRegenerateRecovery).toBe(true);
      // The rotation's step-up: a one-time code to the sign-in address, the CURRENT code, and the new code typed again.
      await port.recoveryStepUp!.sendCode(email);
      const otp = auth.sent.get(email)!;
      expect(await failureKind(port.regenerateRecoveryCode({ currentCode: createAccount().recoveryCode, email, otp }))).toBe("invalid_recovery_code");
      await port.recoveryStepUp!.sendCode(email);
      const issued = await port.regenerateRecoveryCode({ currentCode: original.recoveryCode, email, otp: auth.sent.get(email)! });
      code = issued.groups.join("-");
      expect(code.startsWith("B1-")).toBe(true);
      expect(issued.requiresReentry).toBe(true);
      // A code typed differently is refused and nothing changed; the exact code activates it.
      expect(await failureKind(issued.confirmSaved(code.replace(/.$/, code.endsWith("2") ? "3" : "2")))).toBe("invalid_recovery_code");
      expect(journal).toBeNull();
      await issued.confirmSaved(code);
      expect(journal).toBeNull();
    } finally { port.close(); rotation.close(); }
    const result = await recoverJoinedDevice(network, account, recovered, code, abort());
    try {
      expect(result.list.recoveryGeneration).toBe(1);
      expect(result.list.isActive(recovered.device)).toBeTrue();
    } finally { eraseMaterials(result.materials); }
    for (const request of requested) expect(request).not.toContain("/admin");
  } finally {
    original?.keys.root.seed.fill(0);
    original?.keys.rbox.secretKey.fill(0);
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a server whose configured origin is not the client's is told apart from one that is too old: the probe says forbidden", async () => {
  // The default test origin has no port, so it is not the origin this client sends for 127.0.0.1:<port>: every call is refused with 403.
  const { server, endpoint } = accountServer({}, false);
  const requested: string[] = [];
  try {
    await server.ready;
    const network = transport(endpoint, requested);
    const port = buildLoginMethodsPort({ client: network.loginMethods(createAccount().keys.account), email: () => "x@example.test" });
    expect(await port.probe!()).toBe("forbidden");
    expect(await failureKind(port.reauth!.sendCode("x@example.test"))).toBe("forbidden");
  } finally { await server.stop(); }
});

// ---- a rotation that fails AFTER its signed entry was journalled: always finishable or abandonable, never stuck ----

/** The real rotation module over a real service, with hooks to fail the commit and to move the clock after the journal was written. */
async function rotationHarness(email: string) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-login-staged-"));
  const checkpointPath = join(dir, "independent-checkpoint");
  initializeRecoveryCheckpointLedger(checkpointPath);
  const { auth, server, endpoint } = accountServer({ dbPath: join(dir, "account.sqlite"), recoveryCheckpointPath: checkpointPath });
  const network = transport(endpoint, []);
  await server.ready;
  const enrolled = await enroll(network, auth.sent, email);
  const { client, genesis, account, original } = enrolled;
  const list = DeviceList.verify([genesis], { account });
  const socket = await network.connect(account, client, abort());
  const initial = accountKey({ list, author: client, at: Date.now() });
  try {
    await socket.append(initial.entry);
    list.append(initial.entry);
    for (const grant of initial.grants) await socket.grant(grant);
    const activate = keyActiveEntry(list, deviceSigner(client), initial.entry.key, Date.now());
    await socket.append(activate);
    list.append(activate);
  } finally { initial.material.secret.fill(0); socket.close(); }
  let journal: string | null = null;
  const hooks = {
    /** Runs instead of the commit request: it may throw before, or call `send()` and then throw (a reply lost after the service applied it). */
    commit: undefined as undefined | ((send: () => Promise<unknown>) => Promise<unknown>),
    clockOffset: 0,
    jumpAfterSave: 0,
    /** The next this many connections to the service fail (a connection that drops while the outcome is being read back). */
    failConnect: 0,
  };
  const rotation = recoveryRotation({
    account, device: client, relay: endpoint, trustedList: () => list, now: () => Date.now() + hooks.clockOffset,
    connect: async signal => {
      if (hooks.failConnect > 0) { hooks.failConnect--; throw new ProtocolError("network", "offline"); }
      return network.connect(account, client, signal);
    },
    reauthenticate: {
      begin: (address, signal) => network.sendCode(address, signal),
      async finish(address, otp, signal) {
        const binding = await bindRecoveryAuthorization(account, network.signIn(address, otp, signal));
        const session = binding.session;
        return {
          close: binding.close,
          session: { ...session, commit: (entry, support, abortSignal) => hooks.commit ? hooks.commit(() => session.commit(entry, support, abortSignal)) as ReturnType<typeof session.commit>
            : session.commit(entry, support, abortSignal) },
        };
      },
    },
    journal: {
      async read() { return journal; },
      async save(value) { journal = value; hooks.clockOffset += hooks.jumpAfterSave; },
      async clear() { journal = null; },
    },
  });
  const port = buildLoginMethodsPort({ client: network.loginMethods(account), rotation, email: () => email });
  const send = async () => { await port.recoveryStepUp!.sendCode(email); return auth.sent.get(email)!; };
  return {
    port, hooks, original, account, network, client, list, journal: () => journal, send,
    async close() {
      port.close(); rotation.close();
      original.keys.root.seed.fill(0); original.keys.rbox.secretKey.fill(0);
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Failure = { name: string; kind: Awaited<ReturnType<typeof failureKind>>; plan: (h: Awaited<ReturnType<typeof rotationHarness>>["hooks"]) => void };
const failures: Failure[] = [
  { name: "the sign-in ages out after the entry was journalled", kind: "reauth_required", plan: hooks => { hooks.jumpAfterSave = 301_000; } },
  { name: "the service throttles the commit", kind: "rate_limited", plan: hooks => { hooks.commit = async () => { throw new ProtocolError("rate_limited", "throttled"); }; } },
  { name: "the commit is cancelled", kind: "cancelled", plan: hooks => { hooks.commit = async () => { throw new DOMException("cancelled", "AbortError"); }; } },
  { name: "the commit fails for a reason nobody can name", kind: "unknown", plan: hooks => { hooks.commit = async () => { throw new Error("boom"); }; } },
  { name: "the connection drops before the commit", kind: "offline", plan: hooks => { hooks.commit = async () => { throw new ProtocolError("network", "offline"); }; } },
];

for (const failure of failures) {
  test(`${failure.name}: the staged rotation is found again, says the old code works, and can be abandoned or finished`, async () => {
    const email = `staged-${failures.indexOf(failure)}@example.test`;
    const h = await rotationHarness(email);
    const staged = h.port.stagedRecovery!;
    const oldCodeWorks = async () => { (await h.network.connect(h.account, h.original.keys, abort())).close(); };
    const attempt = async () => {
      failure.plan(h.hooks);
      const issued = await h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() });
      const code = issued.groups.join("-");
      // Whatever went wrong, it ends in a kind the page words, never a raw error; the journal keeps the signed entry.
      expect(await failureKind(issued.confirmSaved(code))).toBe(failure.kind);
      expect(h.journal()).not.toBeNull();
      h.hooks.commit = undefined;
      h.hooks.jumpAfterSave = 0;
      h.hooks.clockOffset = 0;
      return { issued, code };
    };
    try {
      // 1. The page finds it (as it does on opening, also after a restart: the journal is the only state) and the old code still works.
      const first = await attempt();
      expect(await staged.status()).toBe("pending");
      await oldCodeWorks();
      // 2. A new rotation is refused while it is staged, in words that point at the recovery section.
      expect(await failureKind(h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() })))
        .toBe("recovery_pending");
      // 3. Giving up does NOT clear it (the service has no fence, so a commit on its way could still land): still pending, the journal and
      //    with it the new code's public keys are kept, the old code still works and a new rotation is still refused.
      const journalled = h.journal();
      expect(await staged.abandon()).toBe("pending");
      expect(h.journal()).toBe(journalled);
      expect(await staged.status()).toBe("pending");
      await oldCodeWorks();
      expect(await failureKind(h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() })))
        .toBe("recovery_pending");
      // 4. Finish from the page: both codes, the new code typed again and a fresh one-time code. The new code is active.
      await staged.finish({ newCode: first.code, currentCode: h.original.recoveryCode, email, otp: await h.send() });
      expect(h.journal()).toBeNull();
      expect(await staged.status()).toBe("none");
      await expect(h.network.connect(h.account, h.original.keys, abort())).rejects.toHaveProperty("code", "recovery_upgrade_required");
      const recovered = await recoverJoinedDevice(h.network, h.account, createDevice("client"), first.code, abort());
      try { expect(recovered.list.recoveryGeneration).toBe(1); } finally { eraseMaterials(recovered.materials); }
    } finally { await h.close(); }
  }, 30_000);
}

test("a rotation the service applied but whose outcome could not be read back is active: the page says the new code works and verifies it", async () => {
  const email = "staged-active@example.test";
  const h = await rotationHarness(email);
  const staged = h.port.stagedRecovery!;
  try {
    // The commit reaches the service, then the reply is lost and the read-back connection drops too: only the journal remembers.
    h.hooks.commit = async send => { await send(); h.hooks.failConnect = 1; throw new ProtocolError("network", "reply lost"); };
    const issued = await h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() });
    const code = issued.groups.join("-");
    expect(await failureKind(issued.confirmSaved(code))).toBe("offline");
    h.hooks.commit = undefined;
    expect(h.journal()).not.toBeNull();
    // The service has it: the NEW code works and the old one does not; the journal says so on the next look (also after a restart).
    expect(await staged.status()).toBe("active");
    await expect(h.network.connect(h.account, h.original.keys, abort())).rejects.toHaveProperty("code", "recovery_upgrade_required");
    // Giving up on one the service already has changes nothing: it reports active, and the journal stays for the new code's check.
    expect(await staged.abandon()).toBe("active");
    expect(h.journal()).not.toBeNull();
    // A wrong new code does not confirm it; the right one does, and the journal is cleared.
    expect(await failureKind(staged.finish({ newCode: createAccount().recoveryCode }))).toBe("invalid_recovery_code");
    await staged.finish({ newCode: code });
    expect(h.journal()).toBeNull();
    expect(await staged.status()).toBe("none");
  } finally { await h.close(); }
}, 30_000);

test("a staged rotation the list moved past is cleared without any code and reported as ended", async () => {
  const email = "staged-ended@example.test";
  const h = await rotationHarness(email);
  try {
    h.hooks.commit = async () => { throw new ProtocolError("network", "offline"); };
    const issued = await h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() });
    expect(await failureKind(issued.confirmSaved(issued.groups.join("-")))).toBe("offline");
    expect(await h.port.stagedRecovery!.status()).toBe("pending");
    // Another change takes the sequence number the staged entry wanted (a machine is added from elsewhere).
    const socket = await h.network.connect(h.account, h.client, abort());
    try { await socket.append(addEntry(h.list, deviceSigner(h.client), joinRequest(createDevice("machine"), h.account), Date.now())); }
    finally { socket.close(); }
    expect(await h.port.stagedRecovery!.status()).toBe("ended");
    expect(h.journal()).toBeNull();
    expect(await h.port.stagedRecovery!.status()).toBe("none");
    // The code the person last confirmed is the one that works, and a new rotation can start again.
    (await h.network.connect(h.account, h.original.keys, abort())).close();
  } finally { await h.close(); }
}, 30_000);

test("a commit that lands AFTER the person gave up is found active by the next check: the journal was kept and the new code works", async () => {
  const email = "staged-race@example.test";
  const h = await rotationHarness(email);
  const staged = h.port.stagedRecovery!;
  try {
    // The commit request is held on its way: the client sees a lost connection, the service has not seen it yet.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let landed: Promise<unknown> | undefined;
    h.hooks.commit = async send => {
      landed = held.then(() => send());
      throw new ProtocolError("network", "the request is still on its way");
    };
    const issued = await h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() });
    const code = issued.groups.join("-");
    expect(await failureKind(issued.confirmSaved(code))).toBe("offline");
    h.hooks.commit = undefined;
    // The service has not got it: pending. The person gives up. Nothing is cleared, and the answer is still "pending".
    expect(await staged.status()).toBe("pending");
    const journalled = h.journal();
    expect(await staged.abandon()).toBe("pending");
    expect(h.journal()).toBe(journalled);
    (await h.network.connect(h.account, h.original.keys, abort())).close();
    // Now the held commit arrives and the service applies it.
    release();
    await landed;
    // The next check reads the service: the NEW code is active, the old one is not, and the journal (with the new code's verifier) is intact.
    expect(await staged.status()).toBe("active");
    expect(h.journal()).toBe(journalled);
    await expect(h.network.connect(h.account, h.original.keys, abort())).rejects.toHaveProperty("code", "recovery_upgrade_required");
    // The new code the person kept is verified against that journal, and only then is it cleared.
    expect(await failureKind(staged.finish({ newCode: createAccount().recoveryCode }))).toBe("invalid_recovery_code");
    expect(h.journal()).toBe(journalled);
    await staged.finish({ newCode: code });
    expect(h.journal()).toBeNull();
    const recovered = await recoverJoinedDevice(h.network, h.account, createDevice("client"), code, abort());
    try { expect(recovered.list.recoveryGeneration).toBe(1); } finally { eraseMaterials(recovered.materials); }
  } finally { await h.close(); }
}, 30_000);

test("giving up when another entry took the staged sequence number is definite: cleared, and the old code is the one that works", async () => {
  const email = "staged-no-race@example.test";
  const h = await rotationHarness(email);
  try {
    h.hooks.commit = async () => { throw new ProtocolError("network", "offline"); };
    const issued = await h.port.regenerateRecoveryCode({ currentCode: h.original.recoveryCode, email, otp: await h.send() });
    expect(await failureKind(issued.confirmSaved(issued.groups.join("-")))).toBe("offline");
    // Another device's entry takes the sequence number the staged entry wanted: it can never apply now.
    const socket = await h.network.connect(h.account, h.client, abort());
    try { await socket.append(addEntry(h.list, deviceSigner(h.client), joinRequest(createDevice("machine"), h.account), Date.now())); }
    finally { socket.close(); }
    expect(await h.port.stagedRecovery!.abandon()).toBe("ended");
    expect(h.journal()).toBeNull();
    (await h.network.connect(h.account, h.original.keys, abort())).close();
  } finally { await h.close(); }
}, 30_000);
