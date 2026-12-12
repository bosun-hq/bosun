import {
  LOCAL_PROJECT_ADD_BYTES, LOCAL_PROJECT_ADD_MS, localProjectAddChallenge, openLocalProjectAddProof,
  type LocalProjectAddResult,
} from "@bosun/identity";
import type { Database } from "bun:sqlite";
import type { BosunPaths } from "../config.ts";
import { slotLock, wipePending } from "../enrollment.ts";
import { pairedRelay, pinnedAccount, type MachineIdentity } from "../identity.ts";
import { serveLocalPairSocket } from "../local-pair.ts";
import type { FileProjectRegistry } from "./registry.ts";

const result = { v: 0, t: "local_project_add_result" } as const;
const unavailable: LocalProjectAddResult = { ...result, outcome: "rejected", reason: "unavailable" };

export function serveLocalProjectAdd(dir: string, paths: BosunPaths, db: Database,
  identity: Pick<MachineIdentity, "account" | "list" | "machine" | "enrollmentFenced">,
  projects: Pick<FileProjectRegistry, "addPickedDirectory">, onRegistered: () => void, now = Date.now,
) {
  const relay = pairedRelay(db);
  const requireEnrollment = () => {
    if (!relay || pairedRelay(db) !== relay || pinnedAccount(db) !== identity.account ||
        identity.enrollmentFenced || wipePending(paths) || identity.list.account !== identity.account) {
      throw Object.assign(new Error("local project registration unavailable"), { code: "enrollment_unavailable" });
    }
    identity.list.requireOpen();
    identity.list.requireActive(identity.machine.device, "machine");
  };
  requireEnrollment();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return serveLocalPairSocket(dir, {
    socketName: "project-add.sock",
    limits: { bytes: LOCAL_PROJECT_ADD_BYTES, inbound: 1, outbound: 2 },
    maxConnections: 8,
    busyReply: null,
    onError() {}, // Local protocol errors may contain values supplied by the peer.
    async handle(link, lifetime) {
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(LOCAL_PROJECT_ADD_MS)]);
      const send = (body: object) => link.send(encoder.encode(JSON.stringify(body)));
      requireEnrollment();
      const challenge = localProjectAddChallenge(identity.list, identity.machine, now());
      send(challenge);
      let response: LocalProjectAddResult;
      try {
        const raw: unknown = JSON.parse(decoder.decode(await link.receive(signal)));
        const authorize = () => {
          signal.throwIfAborted();
          link.requireLive?.();
          requireEnrollment();
          return openLocalProjectAddProof(identity.list, raw, challenge, now());
        };
        const { path, directory } = authorize();
        // The persistence guard runs under the registry lock. Take the operator
        // lock there, so a slow Git probe cannot delay sign-out or another pick.
        const lock: { release?: () => void } = {};
        const release = () => {
          lock.release?.();
          delete lock.release;
        };
        const guard = (writing: boolean) => {
          if (writing && !lock.release) {
            const release = slotLock(paths, "operator");
            if (!release) throw new Error("local enrollment is busy");
            lock.release = release;
          }
          authorize();
        };
        try {
          const registration = await projects.addPickedDirectory(path, directory, guard, release);
          response = registration.ok
            ? { ...result, outcome: registration.duplicate ? "duplicate" : "applied", project: registration.project }
            : { ...result, outcome: "rejected", reason: registration.reason };
        } finally {
          release();
        }
      } catch {
        response = unavailable;
      }
      try { send(response); }
      finally { if (response.outcome === "applied") onRegistered(); }
    },
  });
}
