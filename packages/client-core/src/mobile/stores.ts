import { IndexedDbLocalStore } from "../indexeddb-local-store.ts";
import {
  ENCRYPTION_KEY_SLOT,
  SIGNING_KEY_SLOT,
  type DeviceKeyStore,
  type KeySlot,
  type RecoverySyncKeyStore,
} from "../web-device-keys.ts";
import { WEB_AUTH_SESSION_KEY } from "../web-session-auth.ts";
import type { MobileShell } from "./shell.ts";

/** The device's two private keys, in the Keychain. */
export class MobileDeviceKeys implements DeviceKeyStore {
  constructor(private readonly shell: MobileShell) {}

  get(slot: KeySlot): Promise<string | null> {
    return this.shell.call("secret.get", { store: "device", name: slot });
  }

  async set(slot: KeySlot, value: string): Promise<void> {
    await this.shell.call("secret.set", { store: "device", name: slot, value });
  }

  async delete(slot: KeySlot): Promise<void> {
    await this.shell.call("secret.delete", { store: "device", name: slot });
  }

  async clear(): Promise<void> {
    await this.delete(SIGNING_KEY_SLOT);
    await this.delete(ENCRYPTION_KEY_SLOT);
  }
}

/** The recovery entries. The Keychain syncs the account's own entry between the person's Apple devices. */
export class MobileRecoverySyncStore implements RecoverySyncKeyStore {
  constructor(private readonly shell: MobileShell) {}

  get(slot: string): Promise<string | null> {
    return this.shell.call("secret.get", { store: "recovery", name: slot });
  }

  async set(slot: string, value: string): Promise<void> {
    await this.shell.call("secret.set", { store: "recovery", name: slot, value });
  }

  async delete(slot: string): Promise<void> {
    await this.shell.call("secret.delete", { store: "recovery", name: slot });
  }
}

const SESSION_SECRET = "web-session";

/** Keeps the pointer to the signed-in account next to the keys, because the system may clear a web view's own storage. */
export class MobileAuthStore extends IndexedDbLocalStore {
  constructor(private readonly shell: MobileShell) {
    super();
  }

  override async getSetting(account: string | null, key: string): Promise<unknown> {
    if (account !== null || key !== WEB_AUTH_SESSION_KEY) return super.getSetting(account, key);
    const saved = await this.shell.call<string | null>("secret.get", { store: "session", name: SESSION_SECRET });
    if (saved === null) return null;
    try {
      return JSON.parse(saved) as unknown;
    } catch {
      return saved;
    }
  }

  override async setSetting(account: string | null, key: string, value: unknown): Promise<void> {
    if (account !== null || key !== WEB_AUTH_SESSION_KEY) return super.setSetting(account, key, value);
    if (value === null || value === undefined) {
      await this.shell.call("secret.delete", { store: "session", name: SESSION_SECRET });
    } else {
      await this.shell.call("secret.set", { store: "session", name: SESSION_SECRET, value: JSON.stringify(value) });
    }
  }
}
