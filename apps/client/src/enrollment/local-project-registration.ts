import { LOCAL_PROJECT_ADD_MS, readLocalProjectAddResult, type LocalProjectAddResult } from "@bosun/identity";
import type { ClientIdentity } from "../identity";
import { connectLocalPair } from "./local-pair";

type Link = Awaited<ReturnType<typeof connectLocalPair>>;
type Folder = { path: string; device: string; inode: string; birthtimeNs: string };
type NativeProjectPort = Parameters<typeof connectLocalPair>[0] & {
  pickProjectDirectory(): Promise<Folder | null>;
};

export type DesktopProjectPicker = {
  identify(machine?: string): Promise<string | undefined>;
  pick(machine: string): Promise<{ ok: true; project: string; name: string } |
    { ok: false; reason: Extract<LocalProjectAddResult, { outcome: "rejected" }>["reason"] } | undefined>;
};

export function localProjectRegistration(
  identity: Pick<ClientIdentity, "verifyLocalProjectMachine" | "signPickedProject">,
  port: NativeProjectPort,
) {
  const lifetime = new AbortController();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let choosing = false;
  let connection = Promise.resolve();

  // The native port owns one registration socket at a time. Close the probe
  // before starting the dialog, and close the fresh proof socket before reuse.
  function exchange<T>(timeout: number, run: (link: Link, challenge: unknown, signal: AbortSignal) => Promise<T> | T): Promise<T> {
    const operation = connection.then(async () => {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]);
      const link = await connectLocalPair(port, signal, false);
      try {
        const challenge: unknown = JSON.parse(decoder.decode(await link.receive(signal)));
        return await run(link, challenge, signal);
      } finally {
        await link.close();
      }
    });
    connection = operation.then(() => {}, () => {});
    return operation;
  }

  const identify = (machine?: string) => exchange(3_000, (link, challenge, signal) =>
    link.check(signal).then(() => identity.verifyLocalProjectMachine(challenge, machine))).catch(() => undefined);

  const picker: DesktopProjectPicker = {
    identify,
    async pick(machine) {
      if (choosing) return { ok: false, reason: "unavailable" };
      choosing = true;
      try {
        if (await identify(machine) !== machine) return { ok: false, reason: "unavailable" };
        lifetime.signal.throwIfAborted();
        const selected = await port.pickProjectDirectory();
        lifetime.signal.throwIfAborted();
        if (!selected) return undefined;

        const { path, ...directory } = selected;
        const result = await exchange(LOCAL_PROJECT_ADD_MS, async (link, challenge, signal) => {
          await link.check(signal);
          signal.throwIfAborted();
          const proof = identity.signPickedProject(challenge, { path, directory }, machine);
          link.send(encoder.encode(JSON.stringify(proof)));
          return readLocalProjectAddResult(JSON.parse(decoder.decode(await link.receive(signal))));
        });
        if (result.outcome === "rejected") return { ok: false, reason: result.reason };
        return { ok: true, project: result.project, name: path.split("/").filter(Boolean).at(-1) ?? result.project };
      } catch {
        return { ok: false, reason: "unavailable" };
      } finally {
        choosing = false;
      }
    },
  };
  return { picker, close: () => lifetime.abort() };
}
