// How live messages (protocol §5.8 and §5.12) travel between this client and a machine: over the account's own socket, or over
// the separate live relay that the account service names (§11.12).
import { ed25519Sign } from "@bosun/crypto";
import { directRelayOffer, LiveRelayConnection, type DeviceIdentity } from "@bosun/identity";
import { b64u } from "@bosun/protocol";

type Message = Record<string, unknown>;

/** The account service signs a new pass at most this often. */
const TOKEN_REQUEST_MS = 10_000;

export interface DirectLinkOptions {
  account: string;
  accountUrl: string;
  allowInsecureLoopback: boolean;
  openSocket: (url: string) => WebSocket;
  device: () => DeviceIdentity | null;
  /** Whether the account's socket is signed in. */
  ready: () => boolean;
  /** Sends on the account's socket. */
  write: (text: string) => boolean;
  onMessage: (message: Message) => void;
  /** A machine may have come within reach, or gone out of it. */
  onChange: () => void;
}

export class DirectLink {
  private mode: "shared" | "separate" | "unavailable" = "shared";
  private refusal: "relay_upgrade_required" | "relay_origin_mismatch" | undefined;
  private relay: LiveRelayConnection | undefined;
  private started = false;
  private requestedAt = -Infinity;
  private readonly peers = new Map<string, boolean>();

  constructor(private readonly options: DirectLinkOptions) {}

  /** Why the account service offers no way that this client can take. */
  get issue(): "relay_upgrade_required" | "relay_origin_mismatch" | undefined {
    return this.refusal;
  }

  /** The account's socket is signed in and `welcome` says which way to take. */
  welcomed(welcome: Message): void {
    this.disconnected();
    const { account, accountUrl, allowInsecureLoopback, openSocket } = this.options;
    const named = typeof welcome.relayOrigin === "string" ? welcome.relayOrigin : undefined;
    const offer = directRelayOffer(welcome, accountUrl, named, allowInsecureLoopback);
    const device = this.options.device();
    if (offer.kind === "legacy" || !device) return;
    if (offer.kind === "unavailable") {
      this.mode = "unavailable";
      this.refusal = offer.code;
      return;
    }
    this.mode = "separate";
    const relay: LiveRelayConnection = new LiveRelayConnection({
      origin: offer.origin,
      account,
      device: device.device,
      sign: digest => b64u(ed25519Sign(device.sign.seed, digest)),
      ready: () => this.relay === relay && this.options.ready(),
      requestToken: () => this.requestToken(),
      onState: () => {
        this.peers.clear();
        this.options.onChange();
      },
      onPeer: (id, online) => {
        this.peers.set(id, online);
        this.options.onChange();
      },
      onMessage: message => { if (this.relay === relay) this.options.onMessage(message); },
      openSocket,
    });
    this.relay = relay;
  }

  /** The account service gives out a pass only once it has delivered every waiting command. */
  drained(): void {
    if (this.started) return;
    this.started = true;
    this.relay?.start();
  }

  receiveToken(message: Message): void {
    this.requestedAt = -Infinity;
    this.relay?.receiveToken(message);
  }

  disconnected(): void {
    const { relay } = this;
    this.relay = undefined;
    relay?.stop();
    this.mode = "shared";
    this.refusal = undefined;
    this.started = false;
    this.requestedAt = -Infinity;
    this.peers.clear();
  }

  /** Whether a message to this machine has a way now. Says nothing about whether the machine is there. */
  reaches(machine: string): boolean {
    if (!this.options.ready() || this.mode === "unavailable") return false;
    return this.mode === "shared" || (this.relay?.connected === true && this.peers.get(machine) !== false);
  }

  /** `admitted` runs once the message is on its way and can no longer be taken back. */
  send(text: string, expiresAt?: number, admitted?: () => void): boolean {
    if (this.mode === "separate") return this.relay?.send(text, expiresAt, admitted) ?? false;
    if (this.mode === "unavailable" || !this.options.ready() || !this.options.write(text)) return false;
    if (admitted) queueMicrotask(admitted);
    return true;
  }

  cancel(ids: ReadonlySet<string>): void {
    this.relay?.cancel(ids);
  }

  private requestToken(): boolean {
    const now = Date.now();
    if (now - this.requestedAt < TOKEN_REQUEST_MS) return true;
    if (!this.options.write(JSON.stringify({ v: 0, t: "relay_token_request" }))) return false;
    this.requestedAt = now;
    return true;
  }
}
