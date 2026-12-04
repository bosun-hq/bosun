import { createDevice, deviceFromSecrets, type DeviceIdentity } from "@bosun/identity";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";

const SIGNING_KEY = "device-signing-key";
const ENCRYPTION_KEY = "device-encryption-key";
export type KeySlot = typeof SIGNING_KEY | typeof ENCRYPTION_KEY;

export interface DeviceKeyStore {
  get(slot: KeySlot): Promise<string | null>;
  set(slot: KeySlot, value: string): Promise<void>;
}

function decode(value: string): Uint8Array {
  try {
    const bytes = fromB64u(value);
    if (bytes.length === 32) return bytes;
  } catch {
    // Keep credential values out of errors.
  }
  throw new ProtocolError("invalid_device_key", "A stored device key is invalid");
}

/** Check credentials left by a partial enrollment without creating or replacing any key. */
export async function checkStoredDeviceKeys(store: Pick<DeviceKeyStore, "get">): Promise<void> {
  for (const slot of [SIGNING_KEY, ENCRYPTION_KEY] as const) {
    const value = await store.get(slot);
    if (value !== null) decode(value).fill(0);
  }
}

export async function loadDeviceKeys(store: DeviceKeyStore, existing: boolean): Promise<DeviceIdentity> {
  const [sign, box] = await Promise.all([store.get(SIGNING_KEY), store.get(ENCRYPTION_KEY)]);
  if (sign !== null && box !== null) return deviceFromSecrets("client", decode(sign), decode(box));
  if (existing || sign !== null) {
    throw new ProtocolError("missing_device_key", "The client credential needs both device keys");
  }

  // Write the encryption key first. If initialization stops before the signing key
  // is stored, retrying can finish creation with the same encryption key.
  const fresh = createDevice("client");
  const device = box === null ? fresh : deviceFromSecrets("client", fresh.sign.seed, decode(box));
  if (box === null) await store.set(ENCRYPTION_KEY, b64u(device.box.secretKey));
  await store.set(SIGNING_KEY, b64u(device.sign.seed));
  return device;
}

/** A staged enrollment can finish a partial promotion, but must never replace another identity. */
export async function saveDeviceKeys(store: DeviceKeyStore, device: DeviceIdentity): Promise<void> {
  const sign = b64u(device.sign.seed), box = b64u(device.box.secretKey);
  const [existingSign, existingBox] = await Promise.all([store.get(SIGNING_KEY), store.get(ENCRYPTION_KEY)]);
  if ((existingSign !== null && existingSign !== sign) || (existingBox !== null && existingBox !== box)) {
    throw new ProtocolError("wrong_device_key", "Existing client credentials belong to another device");
  }
  if (existingBox === null) await store.set(ENCRYPTION_KEY, box);
  if (existingSign === null) await store.set(SIGNING_KEY, sign);
}
