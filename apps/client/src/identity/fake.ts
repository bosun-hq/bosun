import { addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest } from "@bosun/identity";
import { testFrameReplayStore } from "../../../../packages/identity/src/frame-replay.fixture";
import { ClientIdentity, type FetchDeviceList, type IdentitySettings } from "./index";
import type { DeviceKeyStore } from "./device-keys";

export function fakeIdentityStores() {
  const credentials = new Map<string, string>();
  const settings = new Map<string, string>();
  const secureStore: DeviceKeyStore = {
    async get(key) { return credentials.get(key) ?? null; },
    async set(key, value) { credentials.set(key, value); },
  };
  const acceptFrame = testFrameReplayStore();
  const localStore: IdentitySettings = {
    async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
    async getSetting(_account, key) { return settings.get(key) ?? null; },
    async setSetting(_account, key, value) { if (value === null) settings.delete(key); else settings.set(key, value); },
  };
  return { secureStore, localStore };
}

/** Native-free fixture with a joined client and a synthetic machine for command and relay tests. */
export async function createFakeClientIdentity() {
  const { keys } = createAccount();
  const inviter = createDevice("client");
  const machine = createDevice("machine");
  const stores = fakeIdentityStores();
  const client = await ClientIdentity.load({ ...stores, devJoin: { enabled: true, account: keys.account } });
  const genesis = genesisEntry(keys, joinRequest(inviter, keys.account), 1);
  const list = DeviceList.verify([genesis], { account: keys.account });
  const signer = deviceSigner(inviter);
  list.append(addEntry(list, signer, joinRequest(machine, keys.account), 2));
  list.append(addEntry(list, signer, client.devJoinRequest(), 3));
  const fetch: FetchDeviceList = async (_account, after) => ({
    entries: list.entriesAfter(after),
    head: list.checkpoint(),
  });
  await client.syncDeviceList(fetch);
  return { client, inviter, machine, list, fetch, stores };
}
