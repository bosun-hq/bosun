import { b64u, fromB64u, isRelayLoopback, ProtocolError } from "@bosun/protocol";
import { PAIR_TTL_MS, pairRelayUrl } from "./pair-code.ts";
import { PAIR_MAX_BYTES, PAIR_MAX_MESSAGES, PairMailbox, type Rendezvous, type RendezvousLink, type RendezvousOptions } from "./rendezvous.ts";

export type PairRelayMessage = Record<string, unknown>;

export class PairSocket {
  private readonly receiveQueue = new PairMailbox<PairRelayMessage>(512);
  private readonly ws: WebSocket;

  constructor(url: string, start: readonly object[], openSocket?: (url: string) => WebSocket) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== "wss:" && !(endpoint.protocol === "ws:" && isRelayLoopback(endpoint.hostname))) {
      throw new ProtocolError("invalid", "Pairing relay requires TLS");
    }
    if (endpoint.pathname === "/") endpoint.pathname = "/ws";
    this.ws = openSocket ? openSocket(endpoint.toString()) : new WebSocket(endpoint.toString());
    this.ws.onopen = () => { for (const message of start) this.send(message); };
    this.ws.onmessage = ({ data }) => {
      try {
        if (typeof data !== "string" || data.length > 1024 * 1024) throw new Error();
        const message: unknown = JSON.parse(data);
        if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error();
        this.receiveQueue.push(message as PairRelayMessage);
      } catch {
        this.receiveQueue.close(new ProtocolError("invalid", "invalid pairing relay response"));
        this.close();
      }
    };
    this.ws.onerror = () => this.close();
    this.ws.onclose = ({ code }) => this.receiveQueue.close(new ProtocolError(
      code === 4401 ? "unauthorized" : code === 4403 ? "revoked_device" : "pair_closed",
      "relay connection closed during pairing",
    ));
  }

  requireLive(): void {
    if (this.ws.readyState !== WebSocket.OPEN) throw new ProtocolError("pair_closed", "relay connection closed during pairing");
  }

  send(message: object): void {
    this.requireLive();
    this.ws.send(JSON.stringify(message));
  }

  async receive(signal: AbortSignal): Promise<PairRelayMessage> {
    const msg = await this.receiveQueue.read(signal);
    if (msg.t === "error" || msg.t === "rejected") {
      const code = typeof msg.code === "string" && /^[a-z_]{1,64}$/.test(msg.code) ? msg.code : "rejected";
      throw new ProtocolError(code, `relay rejected pairing operation (${code})`);
    }
    return msg;
  }

  close(): void {
    this.receiveQueue.close();
    if (this.ws.readyState < WebSocket.CLOSING) this.ws.close();
  }
}

export class WebSocketRendezvous implements Rendezvous {
  constructor(
    private readonly relay: string,
    private readonly openSocket?: (url: string) => WebSocket,
  ) {}

  open(rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink> {
    return this.connect("pair_open", rv, signal, options);
  }
  join(rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink> {
    return this.connect("pair_join", rv, signal, options);
  }

  private async connect(t: "pair_open" | "pair_join", rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink> {
    const requestedProto = options?.proto === 1 ? 1 : 0;
    const frame = requestedProto === 1 ? { v: 0, t, rv, proto: 1 } : { v: 0, t, rv };
    const socket = new PairSocket(
      pairRelayUrl(this.relay),
      [{ v: 0, t: "hello", mode: "pair" }, frame],
      this.openSocket,
    );
    const expected = async (type: string, deadline: AbortSignal): Promise<PairRelayMessage> => {
      for (;;) {
        const msg = await socket.receive(deadline);
        if (msg.t === "welcome") continue;
        if (msg.t !== type || msg.rv !== rv) throw new ProtocolError("invalid", "unexpected rendezvous response");
        return msg;
      }
    };
    try {
      let expiresAt = Date.now() + PAIR_TTL_MS;
      let linked = t === "pair_join";
      let negotiated = 0;
      if (linked) {
        const peer = await expected("pair_peer", signal);
        negotiated = requestedProto === 1 && peer.proto === 1 ? 1 : 0;
      } else {
        const reply = await expected("pair_opened", signal);
        if (typeof reply.expiresAt !== "number" || !Number.isSafeInteger(reply.expiresAt)) {
          throw new ProtocolError("invalid", "rendezvous expiry is missing");
        }
        expiresAt = Math.min(expiresAt, reply.expiresAt);
      }
      let sent = 0, received = 0;
      return {
        get proto() { return negotiated; },
        expiresAt,
        waitForPeer: async (deadline) => {
          if (!linked) {
            const peer = await expected("pair_peer", deadline);
            negotiated = requestedProto === 1 && peer.proto === 1 ? 1 : 0;
            linked = true;
          }
        },
        send: (data) => {
          if (!linked || data.length > PAIR_MAX_BYTES || ++sent > PAIR_MAX_MESSAGES) {
            throw new ProtocolError("pair_limit", "pairing message limit exceeded");
          }
          socket.send({ v: 0, t: "pair_msg", rv, data: b64u(data) });
        },
        receive: async (deadline) => {
          const msg = await expected("pair_msg", deadline);
          if (typeof msg.data !== "string" || msg.data.length > Math.ceil(PAIR_MAX_BYTES * 4 / 3) || ++received > PAIR_MAX_MESSAGES) {
            throw new ProtocolError("pair_limit", "pairing message limit exceeded");
          }
          return fromB64u(msg.data);
        },
        requireLive: () => socket.requireLive(),
        close: () => {
          try { socket.send({ v: 0, t: "pair_close", rv }); }
          catch { /* Socket already closed by the relay. */ }
          socket.close();
        },
      };
    } catch (error) {
      socket.close();
      // Backward compatibility: older servers reject unknown `proto: 1` fields with `invalid` before burning `rv`.
      if (requestedProto === 1 && !signal.aborted && error instanceof ProtocolError && error.code === "invalid") {
        return this.connect(t, rv, signal, { proto: 0 });
      }
      throw error;
    }
  }
}
