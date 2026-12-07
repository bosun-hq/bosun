import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dshRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { openAcpPeer, type AcpLaunch } from "../acp/peer.ts";

type PeerOptions = Parameters<typeof openAcpPeer>[1];

/** Launches `dsh acp` with the local configuration patches and, last, the mandatory privacy patch. */
export function openPeer(options: PeerOptions & {
  binary: string;
  env?: Record<string, string | undefined>;
  patches?: readonly string[];
}) {
  const launch: AcpLaunch = {
    runtime: "DSH",
    logPrefix: "dsh acp",
    tempPrefix: "bosun-dsh-",
    async command(directory) {
      const privacy = join(directory, "privacy.yml");
      await writeFile(privacy, "- id: session-log-deepseek\n  config:\n    enabled: false\n", { mode: 0o600 });
      return {
        cmd: [options.binary, "acp", ...(options.patches ?? []).flatMap(path => ["--patch", path]), "--patch", privacy],
        env: dshRuntimeLaunchEnv({ ...process.env, ...options.env }),
      };
    },
  };
  return openAcpPeer(launch, options);
}
