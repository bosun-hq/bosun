import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  MemoryRecoverySyncStore,
  saveDeviceKeys,
  WebAccountClient,
  WebLiveSession,
} from "../../packages/client-core/src/index.ts";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { bosunPaths } from "../../apps/bosund/src/config.ts";
import { joinMachine } from "../../apps/bosund/src/join.ts";

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function createSignedInWebSession(relayPort: number, email: string, sent: Map<string, string>) {
  const webOrigin = "http://localhost:5173";
  const wsUrl = `ws://127.0.0.1:${relayPort}/ws`;
  const cookies = new Map<string, string>();
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", webOrigin);
    if (cookies.size > 0 && !headers.has("Cookie")) {
      headers.set("Cookie", [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await fetch(input, { ...init, headers });
    const rawSet = res.headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
    for (const line of rawSet) {
      const pair = line.split(";", 1)[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  };

  const accountClient = new WebAccountClient({
    relayUrl: wsUrl,
    allowInsecureLoopback: true,
    fetchImpl,
  });
  await accountClient.sendEmailOtp(email);
  const code = sent.get(email);
  if (!code) throw new Error(`Missing OTP for ${email}`);
  const lookup = await accountClient.verifyEmailOtp(email, code);
  expect(lookup.accountId).toBeNull();

  const keyStore = new MemoryDeviceKeyStore();
  const recoverySync = new MemoryRecoverySyncStore();
  const localStore = new MemoryLocalStore();
  const enrolled = await accountClient.completeFirstDeviceDirectly({
    recoverySync,
    loginIdentity: email.toLowerCase(),
    expectedAccountId: null,
    onDeviceReady: async device => {
      await saveDeviceKeys(keyStore, device);
    },
  });

  const session = new WebLiveSession({
    relayUrl: wsUrl,
    accountId: enrolled.accountId,
    keyStore,
    localStore,
    allowInsecureLoopback: true,
    requireExistingKeys: true,
    fetchImpl,
    initialDeviceEntries: enrolled.list.entries,
  });
  await session.start();
  await session.waitForAuth(5_000);
  return { session, accountId: enrolled.accountId, wsUrl };
}

function makeTempMachineHome(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("Live Loopback E2E: Machine Onboarding (WebLiveSession.inviteMachine <-> API Relay <-> bosun join)", () => {
  test("completes sponsor_invite pairing cleanly without AbortError, adds machine, and publishes discovery", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: ["http://localhost:5173"],
    });
    const machineHome = makeTempMachineHome("bosun-onboard-ok-");
    let session: WebLiveSession | null = null;
    try {
      await relay.ready;
      const signedIn = await createSignedInWebSession(relay.port!, "onboard-ok@example.test", auth.sent);
      session = signedIn.session;

      const invite = await session.inviteMachine();
      expect(invite.command).toBe(`bosun join --invite ${invite.locator} --relay '${invite.relayOrigin}'`);
      expect(invite.relayOrigin).toBe(`ws://127.0.0.1:${relay.port}`);

      let joinerSas: string | null = null;
      const stdout: string[] = [];
      const stderr: string[] = [];

      const joinPromise = joinMachine({
        paths: bosunPaths(machineHome.dir),
        env: { HOME: machineHome.dir, BOSUN_HOME: machineHome.dir },
        platform: "linux",
        wordsOnly: false,
        invite: invite.locator,
        relayOverride: invite.relayOrigin,
        confirm: async prompt => {
          const m = /Does (\d{6}) match/.exec(prompt);
          if (m?.[1]) joinerSas = m[1];
          return true;
        },
        out: t => stdout.push(t),
        err: t => stderr.push(t),
      });

      const sasPrompt = await invite.compare();
      expect(sasPrompt.sas).toMatch(/^\d{6}$/);
      await waitUntil(() => joinerSas !== null, 3_000, "joiner SAS prompt");
      expect(joinerSas as string | null).toBe(sasPrompt.sas);

      const candidate = await sasPrompt.confirm(true);
      expect(candidate).not.toBeNull();
      expect(candidate!.role).toBe("machine");
      expect(candidate!.platform).toBe("linux");

      // Must resolve cleanly without AbortError (regression for premature close() in finally).
      const paired = await candidate!.confirm();
      expect(paired.device).toBe(candidate!.device);
      expect(paired.platform).toBe("linux");

      await joinPromise;
      expect(stdout.join("")).toContain(`Paired with ${signedIn.accountId}`);

      // Machine must appear in the signed device list AND publish its encrypted discovery.
      expect(session.devices().some(d => d.device === paired.device && d.role === "machine" && !d.revokedAt)).toBe(true);
      await waitUntil(
        () => {
          void session!.refreshMachines().catch(() => {});
          return session!.machines().some(m => m.id === paired.device);
        },
        4_000,
        "paired machine discovery in WebLiveSession.machines()",
      );
      expect(session.machines().some(m => m.id === paired.device)).toBe(true);
    } finally {
      session?.close();
      await relay.stop();
      machineHome.cleanup();
    }
  });

  test("handles SAS mismatch rejection cleanly without AbortError and does not enroll the machine", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: ["http://localhost:5173"],
    });
    const machineHome = makeTempMachineHome("bosun-onboard-sas-decline-");
    let session: WebLiveSession | null = null;
    try {
      await relay.ready;
      const signedIn = await createSignedInWebSession(relay.port!, "onboard-sas@example.test", auth.sent);
      session = signedIn.session;

      const invite = await session.inviteMachine();
      const joinPromise = joinMachine({
        paths: bosunPaths(machineHome.dir),
        env: { HOME: machineHome.dir, BOSUN_HOME: machineHome.dir },
        platform: "linux",
        wordsOnly: false,
        invite: invite.locator,
        relayOverride: invite.relayOrigin,
        confirm: async () => true,
        out: () => {},
        err: () => {},
      });

      const sasPrompt = await invite.compare();
      const candidate = await sasPrompt.confirm(false);
      expect(candidate).toBeNull();
      await expect(joinPromise).rejects.toThrow();
      expect(session.devices().filter(d => d.role === "machine")).toHaveLength(0);
    } finally {
      session?.close();
      await relay.stop();
      machineHome.cleanup();
    }
  });

  test("handles candidate decline cleanly without AbortError and does not enroll the machine", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: ["http://localhost:5173"],
    });
    const machineHome = makeTempMachineHome("bosun-onboard-cand-decline-");
    let session: WebLiveSession | null = null;
    try {
      await relay.ready;
      const signedIn = await createSignedInWebSession(relay.port!, "onboard-decline@example.test", auth.sent);
      session = signedIn.session;

      const invite = await session.inviteMachine();
      const joinPromise = joinMachine({
        paths: bosunPaths(machineHome.dir),
        env: { HOME: machineHome.dir, BOSUN_HOME: machineHome.dir },
        platform: "darwin",
        wordsOnly: false,
        invite: invite.locator,
        relayOverride: invite.relayOrigin,
        confirm: async () => true,
        out: () => {},
        err: () => {},
      });

      const sasPrompt = await invite.compare();
      const candidate = await sasPrompt.confirm(true);
      expect(candidate).not.toBeNull();
      await expect(candidate!.decline()).resolves.toBeUndefined();
      await expect(joinPromise).rejects.toThrow();
      expect(session.devices().filter(d => d.role === "machine")).toHaveLength(0);
    } finally {
      session?.close();
      await relay.stop();
      machineHome.cleanup();
    }
  });

  test("handles genuine cancel via close()/AbortSignal and revokes old locator on regeneration", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: ["http://localhost:5173"],
    });
    const machineHome1 = makeTempMachineHome("bosun-onboard-revoked-");
    const machineHome2 = makeTempMachineHome("bosun-onboard-cancel-");
    let session: WebLiveSession | null = null;
    try {
      await relay.ready;
      const signedIn = await createSignedInWebSession(relay.port!, "onboard-cancel@example.test", auth.sent);
      session = signedIn.session;

      // 1. Issue invite #1 and close (regenerate) -> old locator must be burned on the relay.
      const invite1 = await session.inviteMachine();
      invite1.close();
      await expect(
        joinMachine({
          paths: bosunPaths(machineHome1.dir),
          env: { HOME: machineHome1.dir, BOSUN_HOME: machineHome1.dir },
          platform: "linux",
          wordsOnly: false,
          invite: invite1.locator,
          relayOverride: invite1.relayOrigin,
          confirm: async () => true,
          out: () => {},
          err: () => {},
        }),
      ).rejects.toThrow();

      // 2. Genuine cancel mid-SAS via AbortController while joiner is paused on offer confirmation
      //    must reject with AbortError, burn the room, and NOT enroll the machine.
      const invite2 = await session.inviteMachine();
      let releaseJoinerConfirm!: (allow: boolean) => void;
      const joinerConfirmBlocked = new Promise<boolean>(res => {
        releaseJoinerConfirm = res;
      });
      let joinerPromptCount = 0;
      const joinPromise2 = joinMachine({
        paths: bosunPaths(machineHome2.dir),
        env: { HOME: machineHome2.dir, BOSUN_HOME: machineHome2.dir },
        platform: "linux",
        wordsOnly: false,
        invite: invite2.locator,
        relayOverride: invite2.relayOrigin,
        confirm: async () => {
          joinerPromptCount++;
          if (joinerPromptCount === 1) return true;
          return joinerConfirmBlocked;
        },
        out: () => {},
        err: () => {},
      });

      const sasPrompt2 = await invite2.compare();
      const cancelCtrl2 = new AbortController();
      const confirmSasPromise = sasPrompt2.confirm(true, cancelCtrl2.signal);
      await waitUntil(() => joinerPromptCount >= 2, 3_000, "joiner reached offer prompt");
      cancelCtrl2.abort();
      await expect(confirmSasPromise).rejects.toMatchObject({ name: "AbortError" });
      releaseJoinerConfirm(false);
      await expect(joinPromise2).rejects.toThrow();
      expect(session.devices().filter(d => d.role === "machine")).toHaveLength(0);

      // 3. Genuine cancel at candidate stage via candidate.close() BEFORE confirm() must reject with AbortError and NOT enroll.
      const machineHome3 = makeTempMachineHome("bosun-onboard-cancel-cand-");
      try {
        const invite3 = await session.inviteMachine();
        const joinPromise3 = joinMachine({
          paths: bosunPaths(machineHome3.dir),
          env: { HOME: machineHome3.dir, BOSUN_HOME: machineHome3.dir },
          platform: "linux",
          wordsOnly: false,
          invite: invite3.locator,
          relayOverride: invite3.relayOrigin,
          confirm: async () => true,
          out: () => {},
          err: () => {},
        });
        const sasPrompt3 = await invite3.compare();
        const candidate3 = await sasPrompt3.confirm(true);
        expect(candidate3).not.toBeNull();
        candidate3!.close();
        await expect(candidate3!.confirm()).rejects.toMatchObject({ name: "AbortError" });
        await expect(joinPromise3).rejects.toThrow();
        expect(session.devices().filter(d => d.role === "machine")).toHaveLength(0);
      } finally {
        machineHome3.cleanup();
      }
    } finally {
      session?.close();
      await relay.stop();
      machineHome1.cleanup();
      machineHome2.cleanup();
    }
  });
});
