import type { DirectQueueBudget } from "@bosun/identity";
import { b64u, type DirectLanInventory } from "@bosun/protocol";
import { DirectCertificates, type DirectCertificate } from "./direct-certificate.ts";
import { privateListenerState, relayVerificationKeys, startPrivateListener, type PrivateRoute } from "./direct-listener.ts";
import { addressStillAssigned, directAddresses, type DirectAddress, watchDirectAddresses } from "./direct-network.ts";
import type { IdentityProvider } from "./identity.ts";
import type { RelayMessage } from "./relay-client.ts";

const INTERVAL_MS = 30_000;
const KEY_STALENESS_MS = 60_000;
const CERTIFICATE_RENEWAL_MS = 30 * 24 * 60 * 60_000;

type Listener = Awaited<ReturnType<typeof startPrivateListener>>;

export type DirectIngress = {
  path: string | PrivateRoute;
  select(device: string): void;
  isSelected(device: string): boolean;
  send(text: string, expiresAt?: number): boolean;
};

export class DirectLan {
  private readonly state = privateListenerState();
  private readonly certificates: DirectCertificates;
  private readonly listeners = new Map<string, { address: DirectAddress; listener: Listener }>();
  private current: DirectCertificate | undefined;
  private next: { certificate: DirectCertificate; advertised?: number } | undefined;
  private keys: ReadonlyMap<string, Uint8Array> | undefined;
  private requestedAt = -Infinity;
  private receivedAt = -Infinity;
  private keyRequest = false;
  private enabled: boolean;
  private session = 0;
  private nextScanAt = -Infinity;
  private monitor: (() => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private scanning = false;
  private scanAgain = false;

  constructor(private readonly opts: {
    enabled: boolean;
    home: string;
    identity: IdentityProvider;
    budget: DirectQueueBudget;
    now(): number;
    authority(): { issuer: string; audience: string } | undefined;
    requestKeys(): boolean;
    publish(force?: boolean): void;
    onFrame(raw: RelayMessage, route: PrivateRoute): Promise<void>;
    onClose(route: PrivateRoute): void;
    onFailure(id: string): void;
  }) {
    this.enabled = opts.enabled;
    this.certificates = new DirectCertificates(opts.home);
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) this.start();
    else this.stop();
    this.opts.publish();
  }

  start(): void {
    if (!this.enabled || !this.opts.authority() || this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.session++;
    this.keyRequest = false;
    this.requestedAt = -Infinity;
    this.receivedAt = -Infinity;
    this.keys = undefined;
    this.nextScanAt = -Infinity;
    this.monitor?.();
    this.monitor = undefined;
    this.withdraw();
  }

  recheck(): void {
    if (!this.opts.authority()) { this.stop(); return; }
    const { list } = this.opts.identity;
    for (const { route, close } of this.state.routes.values()) {
      if (!list.isActive(route.device) || list.get(route.device)?.role !== "client") close(4401, "revoked");
    }
  }

  receiveKeys(message: RelayMessage): void {
    if (!this.keyRequest || !this.opts.authority() || !this.enabled) return;
    this.keyRequest = false;
    const keys = relayVerificationKeys(message);
    if (!keys) return;
    for (const [id, key] of this.keys ?? []) {
      const replacement = keys.get(id);
      if (replacement && b64u(replacement) !== b64u(key)) return;
    }
    this.keys = keys;
    this.receivedAt = this.opts.now();
    for (const { claims, close } of this.state.routes.values()) {
      if (!keys.has(claims.kid)) close(4401, "signing key removed");
    }
    this.scan();
  }

  inventory(): DirectLanInventory {
    const pin = (this.next?.certificate ?? this.current)?.pin;
    return { v: 1, enabled: this.enabled, endpoints: !pin || !this.ready() ? []
      : [...this.listeners.values()].map(({ listener }) => ({ origin: listener.origin, spkiSha256: pin })) };
  }

  advertised(seq: number, lan: DirectLanInventory | undefined): void {
    if (this.next && lan?.endpoints.some(endpoint => endpoint.spkiSha256 === this.next?.certificate.pin)) {
      this.next.advertised = seq;
    }
  }

  stored(seq: unknown): void {
    const next = this.next;
    if (!next || next.advertised !== seq || !this.ready()) return;
    try {
      this.certificates.promote();
      for (const { listener } of this.listeners.values()) listener.rotate(next.certificate);
      this.current = next.certificate;
      this.next = undefined;
      this.opts.publish(true);
    } catch {
      this.current = undefined;
      this.next = undefined;
      this.withdraw();
    }
  }

  private ready() {
    const authority = this.opts.authority();
    if (!this.enabled || !authority || !this.keys?.size || this.opts.now() - this.receivedAt >= KEY_STALENESS_MS) return;
    return { ...authority, keys: this.keys };
  }

  private tick(): void {
    if (!this.opts.authority()) { this.stop(); return; }
    const now = this.opts.now();
    if (now - this.requestedAt >= INTERVAL_MS) {
      this.keyRequest = this.opts.requestKeys();
      if (this.keyRequest) this.requestedAt = now;
    }
    if (!this.ready()) { this.withdraw(); return; }
    this.monitor ??= watchDirectAddresses(() => {
      if (this.withdrawUnassigned()) this.opts.publish();
      this.scan();
    }, () => {
      this.monitor = undefined;
      this.nextScanAt = -Infinity;
      this.session++;
      this.withdraw();
    });
    if (!this.monitor) { this.withdraw(); return; }
    if (now >= this.nextScanAt) this.scan();
  }

  private withdrawUnassigned(): boolean {
    let changed = false;
    for (const [host, { address, listener }] of this.listeners) {
      if (addressStillAssigned(address)) continue;
      this.listeners.delete(host);
      listener.close();
      changed = true;
    }
    return changed;
  }

  private withdraw(): void {
    if (!this.listeners.size) return;
    for (const { listener } of this.listeners.values()) listener.close();
    this.listeners.clear();
    this.opts.publish();
  }

  private scan(): void {
    if (!this.monitor || !this.ready()) return;
    if (this.scanning) { this.scanAgain = true; return; }
    this.scanning = true;
    this.nextScanAt = this.opts.now() + INTERVAL_MS;
    const session = this.session;
    void this.reconcile(session).catch(() => { if (session === this.session) this.withdraw(); }).finally(() => {
      this.scanning = false;
      if (this.scanAgain) { this.scanAgain = false; this.scan(); }
    });
  }

  private async reconcile(session: number): Promise<void> {
    const live = () => this.session === session && !!this.monitor && !!this.ready();
    const addresses = await directAddresses();
    if (!live()) return;
    let changed = false;
    for (const [host, row] of this.listeners) {
      if (addresses.some(address => address.host === host && address.index === row.address.index)) continue;
      this.listeners.delete(host);
      row.listener.close();
      changed = true;
    }
    if (changed) this.opts.publish();
    if (!addresses.length) return;

    this.current ??= this.certificates.read();
    if (!this.current) {
      const staged = this.certificates.read(true);
      const issued = staged && staged.expiresAt > this.opts.now() ? staged : await this.certificates.stage();
      this.certificates.promote();
      this.current = issued;
    } else if (!this.next && this.current.expiresAt - this.opts.now() < CERTIFICATE_RENEWAL_MS) {
      const staged = this.certificates.read(true);
      const certificate = staged && staged.expiresAt > this.opts.now() ? staged : await this.certificates.stage();
      if (live()) { this.next = { certificate }; changed = true; }
    }
    if (!live()) return;
    const certificate = this.current;
    for (const address of addresses) {
      if (this.listeners.has(address.host)) continue;
      const listener = await startPrivateListener({ ...this.opts, address, certificate,
        ready: () => live() && this.current && this.current.expiresAt > this.opts.now() ? this.ready() : undefined,
        state: this.state }).catch(() => undefined);
      if (!listener) continue;
      if (!live() || !addressStillAssigned(address)) { listener.close(); continue; }
      this.listeners.set(address.host, { address, listener });
      changed = true;
    }
    if (changed && live()) this.opts.publish();
  }
}
