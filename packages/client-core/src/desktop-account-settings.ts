import type { AccountSettingsStore } from "./indexeddb-local-store.ts";

const MAX_TRIES = 20;

/**
 * Account settings in the desktop app's encrypted store. Browser storage cannot keep them there,
 * because every launch serves the page from another port. The host takes only the keys it knows.
 */
export class DesktopAccountSettings implements AccountSettingsStore {
  /** One call after the other, as in IndexedDB: a later write never overtakes an earlier one. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly dispatch: (action: Record<string, unknown>) => Promise<Record<string, unknown>>) {}

  getSetting(account: string | null, key: string): Promise<unknown> {
    return this.inTurn(() => this.read(account, key));
  }

  setSetting(account: string | null, key: string, value: unknown): Promise<void> {
    return this.updateSetting(account, key, () => value);
  }

  updateSetting(account: string | null, key: string, update: (prev: unknown) => unknown): Promise<void> {
    return this.inTurn(async () => {
      for (let i = 0; i < MAX_TRIES; i++) {
        const previous = await this.read(account, key);
        const value = update(previous) ?? null;
        const { replaced } = await this.dispatch({ kind: "replaceAccountSetting", accountId: account, key, previous, value });
        if (replaced === true) return;
        // Another window wrote in between.
      }
      throw new Error("Account setting kept changing");
    });
  }

  private async read(account: string | null, key: string): Promise<unknown> {
    return (await this.dispatch({ kind: "accountSetting", accountId: account, key })).value ?? null;
  }

  private inTurn<T>(action: () => Promise<T>): Promise<T> {
    const result = this.last.then(action);
    this.last = result.catch(() => {});
    return result;
  }
}
