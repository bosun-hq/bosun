// MachineDirectory.addDiscovered: what a machine's presence and a vanished candidate mean for 添加 (#302).
import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory";
import { runtimeCatalogs } from "../../apps/client/src/models";

const machine = `dev_${"a".repeat(26)}`;
const candidate = `cand_${"b".repeat(26)}`;
const key = "k1";

/** A directory that has read one signed inventory proposing ~/code/fish. */
function directory(register: (machine: string, candidate: string) => Promise<string>) {
  const dir = new MachineDirectory(register);
  dir.sync({ key, machines: [machine] } as never);
  dir.apply({
    envelope: { author: machine, key, seq: 1 },
    inventory: { name: "Mini", runtimes: [], projects: [], at: 1, discovered: [{ candidate, name: "fish", path: "~/code/fish", lastUsedAt: 1, runtimes: ["claude"] }] },
  } as never);
  return dir;
}

test("model catalogs stop loading when discovery finishes without a machine inventory", () => {
  const dir = new MachineDirectory();
  const states: unknown[] = [];
  dir.subscribe(event => {
    if (event.type === "machines") states.push(runtimeCatalogs(event.machines[0], ["Codex"], event.discoveryPending));
  });
  dir.welcome([]);
  dir.finishDiscovery();
  dir.welcome([]);
  dir.disconnect();
  const missing = { runtime: "Codex", models: [], disabled: false };
  const pending = [{ ...missing, loading: true }];
  expect(states).toEqual([pending, [missing], pending, [missing]]);
});

describe("addDiscovered", () => {
  const ok = async () => "prj_fish";

  test("presence not known yet is not offline: the command is sent", async () => {
    const dir = directory(ok);
    expect(dir.machines()[0]).toMatchObject({ online: false, presenceUnknown: true });
    expect(await dir.addDiscovered(machine, "~/code/fish")).toMatchObject({ ok: true, project: { id: "prj_fish" } });
  });

  test("a machine the relay reports offline is refused without sending", async () => {
    let sent = 0;
    const dir = directory(async () => { sent++; return "prj_fish"; });
    dir.welcome([]);
    expect(await dir.addDiscovered(machine, "~/code/fish")).toEqual({ ok: false, reason: "machine_offline" });
    expect(sent).toBe(0);
    dir.presence(machine, true);
    expect(await dir.addDiscovered(machine, "~/code/fish")).toMatchObject({ ok: true });
  });

  test("a machine this account does not list is offline", async () => {
    expect(await directory(ok).addDiscovered(`dev_${"c".repeat(26)}`, "~/code/fish")).toEqual({ ok: false, reason: "machine_offline" });
  });

  test("a directory the machine no longer proposes is 'gone', whether the client or the machine noticed", async () => {
    const dir = directory(async () => { throw new ProtocolError("unknown_candidate", "unknown"); });
    expect(await dir.addDiscovered(machine, "~/code/fish")).toEqual({ ok: false, reason: "gone" });
    expect(await directory(ok).addDiscovered(machine, "~/code/elsewhere")).toEqual({ ok: false, reason: "gone" });
  });

  test("other refusals keep their own reason", async () => {
    const refuse = (code: string) => directory(async () => { throw new ProtocolError(code as never, code); }).addDiscovered(machine, "~/code/fish");
    expect(await refuse("not_readable")).toEqual({ ok: false, reason: "not_readable" });
    expect(await refuse("unsupported_op")).toEqual({ ok: false, reason: "unsupported" });
    expect(await refuse("busy")).toEqual({ ok: false, reason: "busy" });
  });
});
