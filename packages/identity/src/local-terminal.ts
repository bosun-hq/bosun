import { b64u } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import { parseCheckpoint, type Checkpoint, type DeviceList } from "./device-list.ts";
import { isProjectId } from "./discovery.ts";
import { isDeviceId } from "./ids.ts";
import { bin, closed, fail, int, randomBytes, sign, str, verify, without } from "./wire.ts";

const CHALLENGE_MS = 5_000;
type Challenge = {
  v: 0; t: "terminal_access_challenge"; machine: string; ckpt: Checkpoint; nonce: string; expiresAt: number; sig: string;
};
type Selection = { action: "identify" | "forget" } | { action: "allow"; project: string };

export function localTerminalChallenge(list: DeviceList, machine: DeviceIdentity, now: number): Challenge {
  if (list.frozen) fail("device list is frozen");
  list.requireActive(machine.device, "machine");
  const header = {
    v: 0, t: "terminal_access_challenge", machine: machine.device, ckpt: list.checkpoint(),
    nonce: b64u(randomBytes(32)), expiresAt: now + CHALLENGE_MS,
  } as const;
  return { ...header, sig: b64u(sign(machine.sign.seed, header)) };
}

function requireFresh(list: DeviceList, challenge: Challenge, now: number): void {
  if (list.frozen || challenge.ckpt.account !== list.account ||
      challenge.expiresAt <= now || challenge.expiresAt > now + CHALLENGE_MS) fail("stale local terminal challenge");
  list.checkTrusted(challenge.ckpt);
}

export function localTerminalProof(list: DeviceList, client: DeviceIdentity, raw: unknown, selection: Selection,
  machine: string | undefined, now: number) {
  const o = closed(raw, "terminal_access_challenge", ["v", "t", "machine", "ckpt", "nonce", "expiresAt", "sig"]);
  const challenge: Challenge = {
    v: 0, t: "terminal_access_challenge", machine: str(o, "machine", isDeviceId), ckpt: parseCheckpoint(o.ckpt),
    nonce: bin(o, "nonce", { exact: 32 }), expiresAt: int(o, "expiresAt"), sig: bin(o, "sig", { exact: 64 }),
  };
  requireFresh(list, challenge, now);
  if (machine !== undefined && challenge.machine !== machine) fail("wrong local terminal machine");
  if (!verify(list.requireActive(challenge.machine, "machine").sign, without(challenge, "sig"), challenge.sig)) {
    fail("invalid local terminal challenge signature");
  }
  list.requireActive(client.device, "client");
  const header = { v: 0, t: "terminal_access_proof", client: client.device, ...selection } as const;
  return { machine: challenge.machine, proof: { ...header, sig: b64u(sign(client.sign.seed, { ...header, challenge })) } };
}

/** Verify against the single challenge sent on this same private socket. */
export function openLocalTerminalProof(list: DeviceList, raw: unknown, challenge: Challenge, now: number): Selection & { client: string } {
  const fields = ["v", "t", "client", "action", "sig"];
  const allow = raw !== null && typeof raw === "object" && "action" in raw && raw.action === "allow";
  const o = closed(raw, "terminal_access_proof", allow ? [...fields, "project"] : fields);
  const selection: Selection = o.action === "identify" || o.action === "forget" ? { action: o.action }
    : o.action === "allow" ? { action: "allow", project: str(o, "project", isProjectId) }
    : fail("invalid local terminal action");
  const client = str(o, "client", isDeviceId);
  requireFresh(list, challenge, now);
  list.requireActive(challenge.machine, "machine");
  const proof = { ...without(o, "sig"), challenge };
  if (!verify(list.requireActive(client, "client").sign, proof, bin(o, "sig", { exact: 64 }))) {
    fail("invalid local terminal proof signature");
  }
  return { ...selection, client };
}
