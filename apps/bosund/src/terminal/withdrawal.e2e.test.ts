import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addEntry, authenticateCommand, buildTerminalMessage, createDevice, deviceSigner,
  joinRequest, Keyring, openDiscovery, revokeEntry,
} from "@bosun/identity";
import { b64u, fromB64u, terminalEnvelopeId, terminalHandle, type TerminalRequest } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { addProject, FileProjectRegistry, projectsPath } from "../projects/index.ts";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import { readLocalTerminalPolicy, setLocalTerminalOverride } from "./policy.ts";

const inventory: DiscoveryInventory = {
  refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
  quotaSink: () => () => {}, accountFor: () => "terminal-withdrawal-fixture",
};

// Interactive dash defers traps while reading its prompt. A foreground script
// in the shell's session can handle HUP while waiting for a background job.
const hupProbe = `trap 'printf "LATE-OUTPUT\\n"; printf caught > hup-marker; exit' HUP
printf 'PTY-ARMED\\n'
while :; do
  /bin/sleep 30 &
  wait
done
`;

test.skipIf(process.platform !== "darwin" && process.platform !== "linux").each(["cli", "device"] as const)(
  "terminal withdrawal starts HUP within five seconds and stops output (%s)",
  async withdrawal => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const { account, client, machine } = f;
    const reader = createDevice("client");
    const remote = new TestClient(reader, () => f.relay.port!, machine, client.list, true);
    try {
      const enrollment = addEntry(client.list, deviceSigner(client.keys), joinRequest(reader, account), Date.now());
      client.list.append(enrollment);
      await client.publish(enrollment);
      await remote.connect();

      const paths = bosunPaths(join(f.dir, "terminal-registry"));
      await addProject(paths, f.project.path, f.project.id);
      const policy = join(f.dir, "terminal-policy.json");
      const { identity } = await f.bosund({
        discovery: { name: "Terminal cleanup fixture", inventory },
        projects: new FileProjectRegistry(projectsPath(paths)),
        terminalAccess: () => readLocalTerminalPolicy(policy),
      });
      const thread = await f.createThread();
      const keys = new Keyring(account);
      keys.add(f.accountMaterial);
      client.ws!.send(JSON.stringify({ v: 0, t: "discs", account }));
      const instance = () => {
        const record = client.inbox.findLast(row => row.t === "disc" && row.author === machine.device);
        return record && openDiscovery(record, { list: client.list, accountKeys: keys }).inventory.terminalInstance;
      };
      await until(() => instance() !== undefined, 3000, "terminal readiness");
      const binding = { thread, machine: machine.device, project: f.project.id, epoch: 0,
        instance: instance()!, terminal: terminalHandle() };
      const send = (body: TerminalRequest, id = terminalEnvelopeId()) => remote.ws!.send(
        buildTerminalMessage(remote.list, reader, machine.device, body, id),
      );
      // Keep observing endpoint ciphertext even after this test reader is revoked.
      const frames = () => remote.inbox.filter(row => row.t === "device_direct")
        .map(row => authenticateCommand(row.cmd, { list: client.list, me: reader }).body);
      const output = () => Buffer.concat(frames().flatMap(body =>
        body.op === "terminal_output" && typeof body.data === "string" ? [fromB64u(body.data)] : [])).toString();
      const openId = terminalEnvelopeId();
      send({ ...binding, op: "terminal_open", cols: 80, rows: 24, expiresAt: Date.now() + 9000 }, openId);
      await until(() => frames().some(body => body.replyTo === openId && typeof body.attachment === "string"),
        3000, "second client opens without a local grant");
      const attachment = frames().find(body => body.replyTo === openId)!.attachment as string;
      await until(() => /[#$] $/.test(output()), 3000, "interactive shell prompt");
      writeFileSync(join(f.project.path, "hup-probe.sh"), hupProbe);
      const command = "exec /bin/sh ./hup-probe.sh\n";
      send({ ...binding, op: "terminal_input", attachment, seq: 0,
        data: b64u(new TextEncoder().encode(command)), expiresAt: Date.now() + 9000 });
      await until(() => output().includes("PTY-ARMED\r\n"), 3000, "HUP trap is armed");

      const started = performance.now();
      if (withdrawal === "cli") {
        setLocalTerminalOverride(policy, "disabled", "account");
        // Restore immediately to exercise the durable withdrawal fence between daemon samples.
        setLocalTerminalOverride(policy, null, "account");
      } else {
        const revocation = revokeEntry(client.list, deviceSigner(client.keys), reader.device, Date.now());
        await client.publish(revocation);
        await until(() => !identity.list.isActive(reader.device), 3000, "writer applies verified revocation");
      }
      await until(() => existsSync(join(f.project.path, "hup-marker")), 8000, "keeper sends HUP");
      expect(performance.now() - started).toBeLessThan(5000);
      expect(output()).not.toContain("LATE-OUTPUT");
      if (withdrawal === "cli") {
        const attachId = terminalEnvelopeId();
        send({ ...binding, op: "terminal_open", after: 0, expiresAt: Date.now() + 9000 }, attachId);
        await until(() => frames().some(body => body.replyTo === attachId), 3000, "withdrawn terminal cannot reattach");
        expect(frames().find(body => body.replyTo === attachId)).toMatchObject({ error: "stale" });
        expect(output()).not.toContain("LATE-OUTPUT");
      }
    } finally {
      remote.disconnect();
      await f.cleanup();
    }
  },
  15_000,
);
