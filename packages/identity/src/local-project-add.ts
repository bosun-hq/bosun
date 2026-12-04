import { b64u } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import { parseCheckpoint, type Checkpoint, type DeviceList } from "./device-list.ts";
import { isProjectId } from "./discovery.ts";
import { isDeviceId } from "./ids.ts";
import { bin, closed, fail, int, isObj, randomBytes, sign, str, verify, without } from "./wire.ts";

export const LOCAL_PROJECT_ADD_BYTES = 16 * 1024;
export const LOCAL_PROJECT_ADD_MS = 30_000;

export type LocalProjectDirectory = { device: string; inode: string; birthtimeNs: string };
export type LocalProjectSelection = { path: string; directory: LocalProjectDirectory };
type Challenge = {
  v: 0; t: "local_project_add_challenge"; machine: string; ckpt: Checkpoint; nonce: string; expiresAt: number; sig: string;
};
const REASONS = ["not_absolute", "not_found", "not_directory", "not_readable", "inside_bosun_home", "too_broad", "unavailable", "busy"] as const;
export type LocalProjectAddResult = { v: 0; t: "local_project_add_result" } & (
  | { outcome: "applied" | "duplicate"; project: string }
  | { outcome: "rejected"; reason: typeof REASONS[number] }
);

const encoder = new TextEncoder();

function requireCheckpoint(list: DeviceList, ckpt: Checkpoint): void {
  list.requireOpen();
  if (ckpt.account !== list.account) fail("wrong local registration account");
  // Reject an ahead or different checkpoint locally. This channel does not
  // reconcile device lists or accept new fork evidence from a proof.
  list.checkTrusted(ckpt);
}

function requireFresh(list: DeviceList, challenge: Challenge, now: number): void {
  requireCheckpoint(list, challenge.ckpt);
  if (challenge.expiresAt <= now || challenge.expiresAt > now + LOCAL_PROJECT_ADD_MS) {
    fail("expired local registration challenge");
  }
}

export function localProjectAddChallenge(list: DeviceList, machine: DeviceIdentity, now: number): Challenge {
  list.requireOpen();
  list.requireActive(machine.device, "machine");
  const header = {
    v: 0, t: "local_project_add_challenge", machine: machine.device, ckpt: list.checkpoint(),
    nonce: b64u(randomBytes(32)), expiresAt: now + LOCAL_PROJECT_ADD_MS,
  } as const;
  return { ...header, sig: b64u(sign(machine.sign.seed, header)) };
}

export function verifyLocalProjectAddChallenge(list: DeviceList, raw: unknown, machine: string | undefined, now: number): Challenge {
  const o = closed(raw, "local_project_add_challenge", ["v", "t", "machine", "ckpt", "nonce", "expiresAt", "sig"]);
  const challenge: Challenge = {
    v: 0, t: "local_project_add_challenge", machine: str(o, "machine", isDeviceId), ckpt: parseCheckpoint(o.ckpt),
    nonce: bin(o, "nonce", { exact: 32 }), expiresAt: int(o, "expiresAt"), sig: bin(o, "sig", { exact: 64 }),
  };
  requireFresh(list, challenge, now);
  if (machine !== undefined && machine !== challenge.machine) fail("wrong local registration machine");
  const issuer = list.requireActive(challenge.machine, "machine");
  if (!verify(issuer.sign, without(challenge, "sig"), challenge.sig)) fail("invalid local registration challenge");
  return challenge;
}

function readSelection(o: Record<string, unknown>): LocalProjectSelection {
  const path = str(o, "path", value => typeof value === "string" && !value.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(value) && encoder.encode(value).length <= 4096);
  const directory = o.directory;
  if (!isObj(directory) || Object.keys(directory).length !== 3) return fail("invalid local registration identity");
  const decimal = (value: unknown) => typeof value === "string" && /^\d{1,20}$/.test(value);
  return { path, directory: {
    device: str(directory, "device", decimal), inode: str(directory, "inode", decimal),
    birthtimeNs: str(directory, "birthtimeNs", value => typeof value === "string" && /^[1-9]\d{0,28}$/.test(value)),
  } };
}

/** Call only from a trusted picker confirmation. Never route this proof through the relay. */
export function localProjectAddProof(list: DeviceList, client: DeviceIdentity, raw: unknown,
  selection: LocalProjectSelection, machine: string, now: number,
) {
  const challenge = verifyLocalProjectAddChallenge(list, raw, machine, now);
  list.requireActive(client.device, "client");
  const header = { v: 0, t: "local_project_add_proof", client: client.device, ckpt: list.checkpoint(),
    ...readSelection(selection) } as const;
  return { ...header, sig: b64u(sign(client.sign.seed, { ...header, challenge })) };
}

export function openLocalProjectAddProof(list: DeviceList, raw: unknown, challenge: Challenge, now: number) {
  const o = closed(raw, "local_project_add_proof", ["v", "t", "client", "ckpt", "path", "directory", "sig"]);
  requireFresh(list, challenge, now);
  list.requireActive(challenge.machine, "machine");
  const client = str(o, "client", isDeviceId);
  const ckpt = parseCheckpoint(o.ckpt);
  const selection = readSelection(o);
  requireCheckpoint(list, ckpt);
  if (!verify(list.requireActive(client, "client").sign, { ...without(o, "sig"), challenge }, bin(o, "sig", { exact: 64 }))) {
    fail("invalid local registration proof");
  }
  return { client, ckpt, ...selection };
}

export function readLocalProjectAddResult(raw: unknown): LocalProjectAddResult {
  const fields = ["v", "t", "outcome"];
  const base = { v: 0, t: "local_project_add_result" } as const;
  if (isObj(raw) && raw.outcome === "rejected") {
    const o = closed(raw, base.t, [...fields, "reason"]);
    const reason = REASONS.find(value => value === o.reason) ?? fail("invalid local registration reason");
    return { ...base, outcome: "rejected", reason };
  }
  const o = closed(raw, base.t, [...fields, "project"]);
  if (o.outcome !== "applied" && o.outcome !== "duplicate") return fail("invalid local registration outcome");
  return { ...base, outcome: o.outcome, project: str(o, "project", isProjectId) };
}
