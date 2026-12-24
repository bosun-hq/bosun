import { expect, test } from "bun:test";
import { authorizeCommand, buildCommand, openCommand } from "./commands.ts";
import { DeviceList } from "./device-list.ts";
import { buildDiscovery, openDiscovery } from "./discovery.ts";
import { account, ACCOUNT_KEY, ACTIVE, fixtureEntries, mac, mini } from "./fixture.ts";
import { Keyring } from "./keys.ts";

const list = () => DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
const thread = "thr_new";
const create = { op: "thread_create", thread, nonce: "bm9uY2U", project: "prj_repo", runtime: "codex" };

test("only a client may move a thread or carry one on, and only with an agreed device list", () => {
  for (const [body, guarded] of [
    [{ op: "thread_move", thread: "thr_old", to: thread, phase: "commit", hlc: { wall: 1, n: 0, dev: mac.device } }, true],
    [{ ...create, continues: { thread: "thr_old", history: "" } }, true],
    [create, false],
  ] as const) {
    const devices = list();
    const opened = openCommand(buildCommand({ list: devices, from: mac, to: mini.device, id: "cmd_1", body }), { list: devices, me: mini });
    const { ckpt: _, ...bare } = opened.body;
    const unproven = () => authorizeCommand({ ...opened, body: bare }, devices);
    const byMachine = () => authorizeCommand({ ...opened, sender: devices.requireActive(mini.device) }, devices);
    if (guarded) {
      expect(unproven).toThrow(expect.objectContaining({ code: "missing_checkpoint" }));
      expect(byMachine).toThrow(expect.objectContaining({ code: "not_client" }));
    } else {
      expect(unproven).not.toThrow();
    }
  }
});

test("a machine advertises that it can move threads only with exactly true", () => {
  const devices = list();
  const accountKeys = new Keyring(account.account);
  accountKeys.add(ACCOUNT_KEY);
  const read = (threadMove: unknown) => openDiscovery(buildDiscovery({
    account: account.account, author: mini, seq: 1, accountKey: ACCOUNT_KEY,
    inventory: { name: "m", at: 1, threadMove } as { name: string; at: number },
  }), { list: devices, accountKeys }).inventory.threadMove;
  expect(read(true)).toBe(true);
  expect(read("yes")).toBeUndefined();
});
