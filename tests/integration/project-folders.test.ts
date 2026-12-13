import { expect, test } from "bun:test";
import { buildCommand, committedAccountKey, Keyring, openCommand, openDiscovery } from "@bosun/identity";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileProjectRegistry } from "../../apps/bosund/src/projects/registry.ts";
import { fixture, until } from "../../apps/bosund/src/testing/e2e.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";

test("signed folder navigation and registration stay on the selected machine", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const root = mkdtempSync(join(tmpdir(), "bosun-folder-test-"));
  const { list, keys } = f.client;
  const socket = f.client.ws!;
  const commands = new CommandClient({
    account: f.account,
    signCommand: (to, id, body) => buildCommand({ list, from: keys, to, id, body }),
    openCommand: async raw => openCommand(raw, { list, me: keys }),
    recordContext: () => ({ list }),
  }, { send(envelope) {
    const body = openCommand(envelope, { list, me: envelope.to === f.peer.device ? f.peer : f.machine }).body;
    expect(body.ckpt).toEqual(list.checkpoint());
    expect(JSON.stringify(body)).not.toContain("work");
    socket.send(JSON.stringify(envelope));
    return true;
  } }, 3_000);
  try {
    socket.addEventListener("message", event => {
      const envelope = JSON.parse(String(event.data));
      if (envelope.t === "cmd") void commands.receiveResult(envelope);
    });
    const ring = new Keyring(f.account);
    const material = committedAccountKey(f.account, f.accountMaterial);
    ring.add(material);
    const directory = new MachineDirectory(undefined, undefined, undefined, {
      list: (target, navigation) => commands.listProjectFolders(target, navigation),
      add: (target, folder) => commands.addProjectFolder(target, folder),
    });
    const ids = [f.machine.device, f.peer.device];
    directory.sync({ key: material.key, machines: ids });
    directory.welcome(ids);
    socket.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    const registries = [];
    for (const machine of [f.machine, f.peer]) {
      const home = join(root, machine.device);
      mkdirSync(join(home, "work", "新项目"), { recursive: true });
      mkdirSync(join(home, ".ssh"));
      mkdirSync(join(home, "key.pem"));
      symlinkSync(root, join(home, "link"));
      await Bun.write(join(home, "regular-file"), "private");
      const projects = new FileProjectRegistry(join(home, "registry.json"),
        { env: { HOME: home, BOSUN_HOME: f.dir } });
      registries.push(projects);
      await f.bosund({ machine, projects, discovery: {
        name: machine === f.machine ? "MacBook" : "Mac mini", homeDirectory: home,
        inventory: { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
          quotaSink: () => () => {}, accountFor: () => "unknown" },
      } });
    }
    const sync = () => {
      for (const msg of f.client.inbox) if (msg.t === "disc") directory.apply(openDiscovery(msg, { list, accountKeys: ring }));
      return directory.machines().every(m => m.projectFolders);
    };
    await until(sync, 3000, "signed folder capabilities");
    const port = directory.folders!;
    const mini = f.peer.device;
    const home = await port.list(mini);
    expect(home).toMatchObject({ names: ["work"], canAdd: false, more: false });
    await expect(port.add(mini, home.folder, "home")).rejects.toMatchObject({ code: "not_readable" });
    await expect(port.list(f.machine.device, { folder: home.folder, child: 0 })).rejects.toMatchObject({ code: "unknown_candidate" });
    const work = await port.list(mini, { folder: home.folder, child: 0 });
    expect(work.names).toEqual(["新项目"]);
    const empty = await port.list(mini, { folder: work.folder, child: 0 });
    expect(empty).toMatchObject({ names: [], canAdd: true });
    expect(registries[1]!.list()).toHaveLength(0);
    const project = await port.add(mini, empty.folder, "新项目");
    expect(project.machineId).toBe(mini);
    expect((await port.add(mini, empty.folder, "新项目")).id).toBe(project.id);
    await until(() => sync() && directory.isRegisteredProject(mini, project.id), 3000, "inventory after addition");
    expect(registries[0]!.list()).toHaveLength(0);
    expect(registries[1]!.list()).toHaveLength(1);
    expect(registries[1]!.get(project.id)?.path.endsWith(join(mini, "work", "新项目"))).toBe(true);
    const path = join(root, mini, "work");
    renameSync(path, path + "-old");
    mkdirSync(path);
    await expect(port.add(mini, work.folder, "work")).rejects.toMatchObject({ code: "unknown_candidate" });
    directory.presence(mini, false);
    await expect(port.list(mini)).rejects.toMatchObject({ code: "machine_offline" });
    expect(f.logs.join(" ")).not.toContain("新项目");
  } finally {
    commands.close();
    await f.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
