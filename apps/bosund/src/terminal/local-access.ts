import { join } from "node:path";
import { localTerminalChallenge, openLocalTerminalProof } from "@bosun/identity";
import type { Database } from "bun:sqlite";
import type { BosunPaths } from "../config.ts";
import { slotLock, wipePending } from "../enrollment.ts";
import type { MachineIdentity } from "../identity.ts";
import { serveLocalPairSocket } from "../local-pair.ts";
import type { ProjectRegistry } from "../projects.ts";
import { probeTerminalDirectory, sameTerminalDirectory, verifyDirectoryName, verifyTerminalDirectory } from "./cwd.ts";
import { changeTerminalAccess } from "./policy.ts";

export function localTerminalClient(db: Database): string | undefined {
  // An empty value requires a new explicit grant after a different local client identifies itself.
  return db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'terminal_local_client'").get()?.v;
}

export function requireTerminalProject(projects: ProjectRegistry, project: string): void {
  const directory = projects.terminalDirectory?.(project);
  if (!directory || !verifyTerminalDirectory(directory)) {
    throw new Error("请先用 bosun project add 在本机登记项目目录");
  }
}

/** The socket supplies local OS-user authority; the proof limits a grant to that client's own device. */
export function serveTerminalAccess(dir: string, paths: BosunPaths, db: Database, identity: MachineIdentity,
  projects: ProjectRegistry, onError: (error: unknown) => void,
) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return serveLocalPairSocket(dir, {
    onError,
    async handle(link, lifetime) {
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5_000)]);
      const challenge = localTerminalChallenge(identity.list, identity.machine, Date.now());
      link.send(encoder.encode(JSON.stringify(challenge)));
      const raw: unknown = JSON.parse(decoder.decode(await link.receive(signal)));
      const initial = openLocalTerminalProof(identity.list, raw, challenge, Date.now());
      const pin = initial.action === "allow" ? projects.terminalDirectory?.(initial.project) : undefined;
      if (initial.action === "allow") {
        if (!pin) throw new Error("请先用 bosun project add 在本机登记项目目录");
        const probe = await (projects.folderAccess?.(pin.path) ?? probeTerminalDirectory(pin.path));
        if (probe.status === "busy") throw new Error("项目文件夹检查正忙，请稍后重试");
        if (probe.status !== "ready" || !sameTerminalDirectory(probe.directory, pin)) {
          throw new Error("无法访问或验证项目文件夹");
        }
      }
      signal.throwIfAborted();
      link.requireLive?.();
      const release = slotLock(paths, "operator");
      if (!release) throw new Error("enrollment is busy");
      try {
        if (wipePending(paths)) throw new Error("sign-out is pending");
        const proof = openLocalTerminalProof(identity.list, raw, challenge, Date.now());
        const previous = localTerminalClient(db);
        if (proof.action === "allow") {
          const grant = () => changeTerminalAccess(join(paths.home, "terminal-access.json"), proof.project, proof.client, true);
          if (projects.withTerminalProject) {
            if (!projects.withTerminalProject(proof.project, directory => {
              if (!pin || !sameTerminalDirectory(directory, pin) || !verifyDirectoryName(pin)) throw new Error("登记的项目目录已更改");
              grant();
            })) throw new Error("请先用 bosun project add 在本机登记项目目录");
          } else {
            const current = projects.terminalDirectory?.(proof.project);
            if (!pin || !current || !sameTerminalDirectory(current, pin) || !verifyDirectoryName(pin)) {
              throw new Error("登记的项目目录已更改");
            }
            grant();
          }
        }
        if (proof.action === "forget") {
          if (previous === proof.client) db.query("DELETE FROM identity_state WHERE k = 'terminal_local_client'").run();
        } else {
          const device = proof.action === "allow" || previous === undefined || previous === proof.client ? proof.client : "";
          if (device !== previous) {
            db.query("INSERT INTO identity_state (k, v) VALUES ('terminal_local_client', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
              .run(device);
          }
        }
      } finally { release(); }
      link.send(encoder.encode('{"v":0,"t":"terminal_access_ready"}'));
    },
  });
}
