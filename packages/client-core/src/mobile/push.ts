import type { NativePushOutcome, WebLiveSession } from "../live-session.ts";
import type { MobileShell } from "./shell.ts";

export type MobilePushPermission = "default" | "granted" | "denied";
export type MobilePushSession = Pick<WebLiveSession,
  "accountId" | "connection" | "subscribe" | "nativePushSupported" | "registerNativePush">;

const APNS_TOKEN = /^(?:[a-f0-9]{2}){1,256}$/;
const SIGN_OUT_LIMIT_MS = 3_000;
const RETRY_MS = 30_000;
const ASKED_KEY = "bosun.mobile.push.asked.v1";
const preferenceKey = (account: string) => `bosun.mobile.push.v1:${account}`;

type Preferences = Pick<Storage, "getItem" | "setItem">;

/**
 * Registers this phone for the server's fixed notices. The server gets a device token, and never a title or a
 * message. What this reports as enabled is what the system allows and the server has confirmed.
 */
export class MobilePush {
  private permissionState: MobilePushPermission = "default";
  /** The last token the server confirmed on this connection. Undefined while nothing is confirmed. */
  private confirmed: string | null | undefined;
  private lastOutcome: NativePushOutcome | null = null;
  private closed = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions: (() => void)[];

  constructor(
    private readonly shell: MobileShell,
    private readonly session: MobilePushSession,
    private readonly preferences: Preferences = localStorage,
  ) {
    const refresh = () => void this.refresh();
    this.subscriptions = [
      session.subscribe(event => {
        if (event.type !== "connection") return;
        // Another session of this device may have registered in between.
        this.confirmed = undefined;
        this.changed();
        refresh();
      }),
      // The permission can change in the system settings while the app is away.
      shell.on("app.foreground", refresh),
      shell.on("push.changed", refresh),
    ];
    refresh();
  }

  get permission(): MobilePushPermission {
    return this.permissionState;
  }

  /** On unless the person turned it off. */
  private get wanted(): boolean {
    return this.preferences.getItem(preferenceKey(this.session.accountId)) !== "off";
  }

  get enabled(): boolean {
    return this.wanted && this.permissionState === "granted" && typeof this.confirmed === "string";
  }

  get supported(): boolean {
    return this.session.nativePushSupported();
  }

  /** Why the last attempt did not register this phone. */
  get outcome(): NativePushOutcome | null {
    return this.lastOutcome;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Asks for the system's permission once after the first sign-in. Later it is up to the switch in Settings. */
  async askOnce(): Promise<void> {
    if (this.preferences.getItem(ASKED_KEY)) return;
    const { permission } = await this.shell.call<{ permission: MobilePushPermission }>("push.state");
    if (this.closed || permission !== "default") return;
    this.preferences.setItem(ASKED_KEY, "1");
    await this.requestPermission();
  }

  async requestPermission(): Promise<MobilePushPermission> {
    this.setPermission(await this.shell.call<{ permission: MobilePushPermission }>("push.request"));
    void this.refresh();
    return this.permissionState;
  }

  /** Turns notices on or off, and answers whether the server confirmed it. */
  async setEnabled(on: boolean): Promise<boolean> {
    if (on && this.permissionState !== "granted" && await this.requestPermission() !== "granted") return false;
    const key = preferenceKey(this.session.accountId);
    this.preferences.setItem(key, on ? "on" : "off");
    const confirmed = await this.refresh();
    // The server may still send notices then, so the switch stays on.
    if (!confirmed && !on) this.preferences.setItem(key, "on");
    this.changed();
    return confirmed;
  }

  /** Brings the server's registration in line with the switch and the system's permission. */
  refresh(): Promise<boolean> {
    const result = this.queue.then(() => (this.closed ? false : this.register())).catch(() => false);
    this.queue = result.then(done => {
      clearTimeout(this.retry);
      if (done || this.closed || !this.supported || this.session.connection() !== "connected") return;
      this.retry = setTimeout(() => void this.refresh(), RETRY_MS);
    });
    return result;
  }

  /** Takes this phone off the server's list. The device's keys are deleted right after, so this cannot wait for long. */
  async signOut(): Promise<void> {
    this.close();
    let limit: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.queue.then(() => (this.session.connection() === "connected" ? this.session.registerNativePush(null) : null)).catch(() => {}),
      new Promise(resolve => (limit = setTimeout(resolve, SIGN_OUT_LIMIT_MS))),
    ]);
    clearTimeout(limit);
    await this.shell.call("push.clear").catch(() => {});
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private setPermission({ permission }: { permission: MobilePushPermission }): void {
    if (permission === this.permissionState) return;
    this.permissionState = permission;
    this.changed();
  }

  private async register(): Promise<boolean> {
    this.setPermission(await this.shell.call<{ permission: MobilePushPermission }>("push.state"));
    if (this.session.connection() !== "connected" || !this.supported) return false;
    let token: string | null = null;
    if (this.wanted && this.permissionState === "granted") {
      const value = await this.shell.call<string | null>("push.token");
      // Apple has not answered yet, or this build may not receive notices. The server is not told a lie about it.
      if (typeof value !== "string" || !APNS_TOKEN.test(value)) return false;
      token = value;
    }
    if (this.closed) return false;
    if (token === this.confirmed) return true;
    this.lastOutcome = await this.session.registerNativePush(token);
    if (this.lastOutcome === "registered") this.confirmed = token;
    this.changed();
    return this.lastOutcome === "registered";
  }
}
