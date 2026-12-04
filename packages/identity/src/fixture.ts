// Deterministic fixture shared by the tests and scripts/vectors.ts. Not exported from the package.
import { accountFromEntropy, deviceFromSecrets, type Role } from "./account.ts";
import { addEntry, deviceSigner, DeviceList, genesisEntry, joinRequest, keyEntry, revokeEntry, type DeviceEntry } from "./device-list.ts";
import { keyCommit, type KeyMaterial } from "./keys.ts";

export const fill = (n: number, len = 32) => new Uint8Array(len).fill(n);
export const ENTROPY = Uint8Array.from({ length: 16 }, (_, i) => i * 17 + 1);
export const account = accountFromEntropy(ENTROPY);
export const device = (role: Role, n: number) => deviceFromSecrets(role, fill(n), fill(n + 100));

export const phone = device("client", 1);
export const mac = device("client", 2);
export const mini = device("machine", 3);
export const vm = device("machine", 4);
export const AT = 1_795_574_000_000;

/** The account key k1 the phone commits right after genesis. */
export const ACCOUNT_KEY: KeyMaterial = { scope: account.account, key: "k1", secret: fill(0x42), fromEpoch: 0 };

/** Entries before the phone's revocation: genesis(phone), phone commits account k1, adds mini, adds mac, mac adds vm. */
export const ACTIVE = 5;

/** genesis(phone) → phone commits account k1 → phone adds mini → phone adds mac → mac adds vm → mac revokes phone. */
export function fixtureEntries() {
  const list = new DeviceList(account.account);
  const out: DeviceEntry[] = [];
  const push = (e: DeviceEntry) => { list.append(e); out.push(e); return e; };
  push(genesisEntry(account, joinRequest(phone, account.account), AT));
  push(keyEntry(list, deviceSigner(phone), "k1", keyCommit(ACCOUNT_KEY.secret), AT + 1));
  push(addEntry(list, deviceSigner(phone), joinRequest(mini, account.account), AT + 2));
  push(addEntry(list, deviceSigner(phone), joinRequest(mac, account.account), AT + 3));
  push(addEntry(list, deviceSigner(mac), joinRequest(vm, account.account), AT + 4));
  push(revokeEntry(list, deviceSigner(mac), phone.device, AT + 5));
  return { list, entries: out };
}

/** Small seeded PRNG (mulberry32) so property tests are reproducible. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

/** One random structural mutation of a JSON object's field: change, delete, or add a field. */
export function mutate(obj: Record<string, unknown>, r: ReturnType<typeof rng>): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(obj);
  const keys = Object.keys(copy);
  const k = r.pick(keys);
  switch (r.int(4)) {
    case 0: delete copy[k]; break;
    case 1: copy.extra = 1; break;
    default: {
      const v = copy[k];
      if (typeof v === "number") copy[k] = v + 1 + r.int(3);
      else if (typeof v === "string") {
        const i = r.int(v.length);
        const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
        let c = r.pick([...alphabet]);
        while (c === v[i]) c = r.pick([...alphabet]);
        copy[k] = v.slice(0, i) + c + v.slice(i + 1);
      } else copy[k] = "x";
    }
  }
  return copy;
}
