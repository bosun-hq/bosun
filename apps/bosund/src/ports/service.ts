import { buildPortMessage, openPortMessage } from "@bosun/identity";
import {
  directId, MAX_PORT_LISTENERS, portHandle, PORT_REQUEST_MS, PORT_STREAM_MS,
  type PortError, type PortLease, type PortPreviewLease, type PortReply,
} from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import type { DirectIngress } from "../direct-lan.ts";
import { PortStream } from "./stream.ts";
import { discoverPorts, type Listener, type PortLaunch, stopPortGroup, verifyPort } from "./system.ts";

const SCAN_INTERVAL = 3000;
const MAX_STREAMS = 8;
const MAX_CLIENT_STREAMS = 2;
const MAX_RECENT_REQUESTS = 256;
const MAX_OFFERS = 256;
const MAX_PREVIEWS = 8;
const MAX_RETAINED_PREVIEWS = 256;
const PEER_PROOF_MS = 2000;
const PEER_PROOF_RETRY_MS = 100;

type Offer = {
  client: string;
  thread: string;
  route?: DirectIngress["path"];
  expiresAt: number;
  target: Listener;
  generation: string;
};

type Preview = PortLease & {
  offer: Offer;
  streams: Set<PortStream>;
  closed?: true;
  replyId?: string;
};

export class DevPorts {
  private listeners = new Map<string, { generation: string; targets: Listener[] }>();
  private readonly offers = new Map<string, Offer>();
  private readonly previews = new Map<string, Preview>();
  private readonly streams = new Map<string, PortStream>();
  private readonly streamRoutes = new WeakMap<PortStream, DirectIngress["path"]>();
  private readonly seen = new Map<string, number>();
  private readonly stoppingGroups = new Set<number>();
  private scanning = false;
  private epoch = 0;
  private stopping = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly opts: {
    identity: IdentityProvider;
    now: () => number;
    ownsThread: (thread: string) => boolean;
    reserveThread?: (thread: string) => Disposable | undefined;
    scratchThread?: (thread: string) => boolean;
    launches: () => Map<string, PortLaunch>;
    launch: (thread: string) => PortLaunch | undefined;
    send: (text: string, device: string, expiresAt?: number) => boolean;
    auditPreview?: (at: number, client: string, thread: string, outcome: "started" | "denied") => void;
  }) {}

  start(): void {
    this.timer = setInterval(() => void this.refresh(), SCAN_INTERVAL);
    this.timer.unref();
  }

  reset(): void {
    ++this.epoch;
    this.offers.clear();
    for (const preview of this.previews.values()) this.closePreview(preview, false);
    for (const stream of this.streams.values()) stream.close(false);
  }

  stop(): void {
    this.stopping = true;
    clearInterval(this.timer);
    this.reset();
    this.listeners.clear();
    this.seen.clear();
    this.previews.clear();
  }

  peerConnectionChanged(device?: string, route?: DirectIngress["path"]): void {
    const matches = (client: string, path: DirectIngress["path"] | undefined) =>
      (device === undefined || device === client) && (route === undefined || route === path);
    for (const [handle, offer] of this.offers) if (matches(offer.client, offer.route)) this.offers.delete(handle);
    for (const preview of this.previews.values()) if (matches(preview.offer.client, preview.offer.route)) this.closePreview(preview, false);
    for (const stream of this.streams.values()) if (matches(stream.client, this.streamRoutes.get(stream))) stream.close(false);
  }

  directUnavailable(id: string): void {
    for (const preview of this.previews.values()) if (preview.replyId === id) this.closePreview(preview, false);
    for (const stream of this.streams.values()) stream.transportFailed(id);
  }

  recheckPeers(): void {
    for (const preview of this.previews.values()) {
      if (!this.authorized(preview.offer.client, preview.offer.thread)) this.closePreview(preview, false);
    }
    for (const stream of this.streams.values()) {
      if (!this.authorized(stream.client, stream.thread)) stream.close(false);
    }
  }

  private prune(): void {
    const now = this.opts.now();
    for (const [id, expiry] of this.seen) if (expiry <= now) this.seen.delete(id);
    for (const [id, offer] of this.offers) if (offer.expiresAt <= now) this.offers.delete(id);
    for (const [id, preview] of this.previews) {
      if (preview.expiresAt > now) continue;
      this.closePreview(preview);
      this.previews.delete(id);
    }
  }

  async refresh(): Promise<void> {
    if (this.scanning || this.stopping) return;
    this.scanning = true;
    try {
      this.prune();
      try {
        const launches = this.opts.launches();
        const snapshot = await discoverPorts(launches);
        if (this.stopping) return;
        this.listeners.clear();
        const counts = new Map<string, number>();
        for (const rows of snapshot.values()) {
          for (const row of rows) {
            const key = `${row.address}:${row.port}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
        for (const [thread, rows] of snapshot) {
          const generation = launches.get(thread)!.generation;
          if (this.opts.launch(thread)?.generation !== generation) continue;
          const targets = rows.filter(row => counts.get(`${row.address}:${row.port}`) === 1)
            .sort((a, b) => a.port - b.port).slice(0, MAX_PORT_LISTENERS);
          this.listeners.set(thread, { generation, targets });
        }
      } catch {
        this.listeners.clear();
      }
      for (const [handle, offer] of this.offers) if (!this.current(offer)) this.offers.delete(handle);
      for (const preview of this.previews.values()) {
        if (!this.activeLaunch(preview.offer) || !this.inInventory(preview.offer)) this.closePreview(preview);
      }
      this.recheckPeers();
      for (const stream of this.streams.values()) {
        const found = this.listeners.get(stream.thread)?.targets.some(row => sameListener(row, stream.target));
        // Pending opens own their socket proof and can still be waiting for accept.
        if (!found || (stream.started && !await this.verify(stream.target, stream.socket.localPort))) stream.close();
      }
    } finally {
      this.scanning = false;
    }
  }

  async receive(raw: unknown, route?: DirectIngress): Promise<void> {
    if (this.stopping) return;
    const { identity } = this.opts;
    let message: ReturnType<typeof openPortMessage>;
    try {
      message = openPortMessage(raw, identity.list, identity.machine, (client, body) => {
        if (typeof body.stream !== "string" || (route && !route.isSelected(client))) return;
        const stream = this.streams.get(body.stream);
        if (stream?.client === client && stream.thread === body.thread && stream.listener === body.listener &&
            this.streamRoutes.get(stream) === route?.path) stream.close();
      });
    } catch {
      if (identity.list.frozen) {
        identity.persist();
        this.recheckPeers();
      }
      return;
    }
    const { id, sender, body } = message;
    if (!identity.list.isActive(sender) || identity.list.get(sender)?.role !== "client") return;
    if (body.op === "port_reply") return;
    if (body.op === "ports_list") {
      this.prune();
      const key = sender + "/" + id;
      if (this.seen.has(key) || this.seen.size >= MAX_RECENT_REQUESTS) return;
      this.seen.set(key, this.opts.now() + PORT_REQUEST_MS);
    }
    if (body.op === "port_stream") {
      const stream = this.streams.get(body.stream);
      if (stream?.client === sender && stream.thread === body.thread && stream.listener === body.listener &&
          this.streamRoutes.get(stream) === route?.path && (!route || route.isSelected(sender))) {
        stream.receive(body);
      }
      return;
    }
    const { thread } = body;
    const reply = (value: { error: PortError } | { stopped: true } | { preview: PortPreviewLease } | { closed: true }) => {
      if ("error" in value && value.error === "denied" && body.op.startsWith("port_preview_")) {
        this.opts.auditPreview?.(this.opts.now(), sender, thread, "denied");
      }
      return this.reply(sender, { op: "port_reply", thread, replyTo: id, ...value }, route);
    };
    const scratch = body.op === "port_preview_start" && !identity.list.frozen && this.opts.scratchThread?.(thread);
    if (!scratch && !this.authorized(sender, thread)) { reply({ error: "denied" }); return; }
    this.prune();
    if (body.op === "ports_list") { this.list(sender, id, thread, route); return; }
    const key = sender + "/" + id;
    if (this.seen.has(key)) return;
    if (body.expiresAt <= this.opts.now() || body.expiresAt - this.opts.now() > PORT_REQUEST_MS) {
      reply({ error: "stale" });
      return;
    }
    if (this.seen.size >= MAX_RECENT_REQUESTS) { reply({ error: "busy" }); return; }
    this.seen.set(key, body.expiresAt);
    if (scratch) { reply({ error: "unavailable" }); return; }
    let reservation: Disposable | undefined;
    try { reservation = this.opts.reserveThread?.(thread); }
    catch { reply({ error: "unavailable" }); return; }
    using project = reservation;
    if (body.op === "port_preview_connect" || body.op === "port_preview_close") {
      const preview = this.previews.get(body.preview);
      if (!preview) { reply({ error: "stale" }); return; }
      if (preview.offer.thread !== thread || preview.offer.client !== sender || preview.offer.route !== route?.path ||
          (route && !route.isSelected(sender))) { reply({ error: "denied" }); return; }
      if (body.op === "port_preview_close") {
        this.closePreview(preview);
        reply({ closed: true });
      } else if (!this.activePreview(preview)) {
        reply({ error: "stale" });
      } else {
        await this.open(sender, id, thread, preview.listener, body.expiresAt, preview.offer, preview, route);
      }
      return;
    }
    if (!("listener" in body)) return;
    const offer = this.offers.get(body.listener);
    if (offer?.thread !== thread || offer.client !== sender || offer.route !== route?.path || !this.current(offer)) {
      reply({ error: "denied" });
      return;
    }
    // A read-only ports_list has no signed deadline and cannot change the
    // selected path. A fresh signed operation proves receipt of its own lease.
    if (route && !route.isSelected(sender)) route.select(sender);
    if (body.op === "port_preview_start") {
      const address = offer.target.address;
      const hostFamily = address === "127.0.0.1" ? "ipv4" : address === "::1" ? "ipv6" : undefined;
      if (!hostFamily) { reply({ error: "unavailable" }); return; }
      const active = [...this.previews.values()].filter(preview => this.activePreview(preview));
      if (this.previews.size >= MAX_RETAINED_PREVIEWS || active.length >= MAX_PREVIEWS ||
          active.some(preview => preview.offer.client === sender)) { reply({ error: "busy" }); return; }
      const lease = { id: portHandle(), listener: body.listener, expiresAt: this.opts.now() + PORT_STREAM_MS };
      const preview: Preview = { ...lease, offer, streams: new Set() };
      this.previews.set(lease.id, preview);
      const replyId = reply({ preview: { ...lease, hostFamily } });
      if (replyId) {
        preview.replyId = replyId;
        this.opts.auditPreview?.(this.opts.now(), sender, thread, "started");
      } else this.closePreview(preview, false);
    } else if (body.op === "port_open") {
      await this.open(sender, id, thread, body.listener, body.expiresAt, offer, undefined, route);
    } else {
      const group = offer.target.owner.group;
      if (this.stoppingGroups.size >= MAX_STREAMS || this.stoppingGroups.has(group)) { reply({ error: "busy" }); return; }
      this.stoppingGroups.add(group);
      const epoch = this.epoch;
      const stopped = await stopPortGroup(offer.target, () => epoch === this.epoch &&
        this.offers.get(body.listener) === offer && this.opts.now() < body.expiresAt &&
        this.current(offer) && this.authorized(sender, thread))
        .catch(() => false).finally(() => this.stoppingGroups.delete(group));
      if (epoch !== this.epoch || (route && !route.isSelected(sender))) return;
      if (!stopped) { reply({ error: "unavailable" }); return; }
      for (const preview of this.previews.values()) if (sameListener(preview.offer.target, offer.target)) this.closePreview(preview);
      for (const stream of this.streams.values()) if (sameListener(stream.target, offer.target)) stream.close();
      reply({ stopped: true });
    }
  }

  hasTunnel(thread: string): boolean {
    return [...this.streams.values()].some(stream => stream.thread === thread);
  }

  hasPreview(thread: string): boolean {
    const now = this.opts.now();
    return [...this.previews.values()].some(preview =>
      preview.offer.thread === thread && !preview.closed && preview.expiresAt > now);
  }

  private authorized(client: string, thread: string): boolean {
    const { identity } = this.opts;
    try {
      return !this.stopping && !identity.list.frozen && identity.list.isActive(client) &&
        identity.list.get(client)?.role === "client" && identity.list.isActive(identity.machine.device) &&
        this.opts.ownsThread(thread);
    } catch {
      return false;
    }
  }

  private current(offer: Offer): boolean {
    return offer.expiresAt > this.opts.now() && this.activeLaunch(offer) && this.inInventory(offer);
  }

  private activePreview(preview: Preview): boolean {
    return !preview.closed && preview.expiresAt > this.opts.now() &&
      this.activeLaunch(preview.offer) && this.inInventory(preview.offer);
  }

  private closePreview(preview: Preview, notify = true): void {
    if (preview.closed) return;
    for (const stream of preview.streams) stream.close(notify);
    preview.closed = true;
  }

  private inInventory(offer: Offer): boolean {
    const snapshot = this.listeners.get(offer.thread);
    return snapshot?.generation === offer.generation && snapshot.targets.some(target => sameListener(target, offer.target));
  }

  private activeLaunch(offer: Offer): boolean {
    const current = this.opts.launch(offer.thread);
    return current?.pid === offer.target.root.pid && current.start === offer.target.root.start && current.generation === offer.generation;
  }

  private list(client: string, replyTo: string, thread: string, route?: DirectIngress): void {
    const row = this.listeners.get(thread);
    const listeners = [];
    if (row && this.opts.launch(thread)?.generation === row.generation) {
      for (const target of row.targets) {
        let listener: string | undefined;
        let expiresAt: number | undefined;
        for (const [id, offer] of this.offers) {
          if (offer.client !== client || offer.thread !== thread || offer.route !== route?.path || !sameListener(offer.target, target)) continue;
          if (!this.current(offer)) continue;
          listener = id;
          expiresAt = offer.expiresAt;
          break;
        }
        if (!listener || expiresAt === undefined) {
          if (this.offers.size >= MAX_OFFERS) break;
          listener = portHandle();
          expiresAt = this.opts.now() + PORT_REQUEST_MS;
          this.offers.set(listener, { client, thread, expiresAt, target, generation: row.generation, ...(route && { route: route.path }) });
        }
        listeners.push({ listener, port: target.port, expiresAt });
      }
    }
    listeners.sort((a, b) => a.port - b.port || (a.listener < b.listener ? -1 : 1));
    this.reply(client, { op: "port_reply", thread, replyTo, listeners }, route);
  }

  private reply(client: string, body: PortReply, route?: DirectIngress): string | undefined {
    return this.send(client, body, route);
  }

  private send(client: string, body: Parameters<typeof buildPortMessage>[3], route?: DirectIngress): string | undefined {
    const { identity } = this.opts;
    try {
      const id = directId();
      const text = buildPortMessage(identity.list, identity.machine, client, body, id);
      const expiry = "expiresAt" in body ? body.expiresAt : undefined;
      if (route ? route.send(text, expiry) : this.opts.send(text, client, expiry)) return id;
    } catch {
      // Identity changes and transport failures end live operations.
    }
  }

  private verify(target: Listener, peer?: number): Promise<boolean> {
    return verifyPort(target, peer).catch(() => false);
  }

  private async open(client: string, replyTo: string, thread: string, listener: string,
    requestExpiry: number, offer: Offer, preview?: Preview, route?: DirectIngress): Promise<void> {
    const reply = (error: PortError) => {
      if (!route || route.isSelected(client)) return this.reply(client, { op: "port_reply", thread, replyTo, error });
    };
    if (this.streams.size >= MAX_STREAMS || [...this.streams.values()].filter(s => s.client === client).length >= MAX_CLIENT_STREAMS) {
      reply("busy");
      return;
    }
    const id = portHandle();
    const epoch = this.epoch;
    const expiresAt = Math.min(this.opts.now() + PORT_STREAM_MS, preview?.expiresAt ?? Infinity);
    const authorized = () => epoch === this.epoch && (!route || route.isSelected(client)) && this.activeLaunch(offer) && this.inInventory(offer) &&
      this.authorized(client, thread) && (!preview || this.activePreview(preview));
    const stream = new PortStream(offer.target, client, thread, listener, id, expiresAt, this.opts.now, authorized,
      frame => this.send(client, frame, route), () => {
        this.streams.delete(id);
        preview?.streams.delete(stream);
      });
    this.streams.set(id, stream);
    if (route) this.streamRoutes.set(stream, route.path);
    preview?.streams.add(stream);
    const deadline = Math.min(requestExpiry, preview?.expiresAt ?? offer.expiresAt);
    const pending = () => authorized() && (preview || this.offers.get(listener) === offer && this.current(offer)) &&
      this.opts.now() < deadline && this.streams.get(id) === stream;
    let connected = false;
    try {
      if (await this.verify(offer.target) && pending() && await stream.connect(deadline) && pending()) {
        const peer = stream.socket.localPort;
        if (peer && stream.socket.localAddress === offer.target.address) {
          // On Linux a deferred accept may not expose the server-side socket
          // until a TCP retransmission. Never send data to trigger acceptance.
          const proofDeadline = performance.now() + PEER_PROOF_MS;
          while (pending() && performance.now() < proofDeadline) {
            if (await this.verify(offer.target, peer)) {
              connected = performance.now() < proofDeadline;
              break;
            }
            const remaining = Math.min(proofDeadline - performance.now(), deadline - this.opts.now());
            if (remaining > 0 && pending()) await Bun.sleep(Math.min(PEER_PROOF_RETRY_MS, remaining));
          }
        }
      }
      if (!connected || !pending()) {
        if (epoch === this.epoch) reply("stale");
        return;
      }
      const answer = this.reply(client, { op: "port_reply", thread, replyTo, stream: { id, listener, expiresAt } }, route);
      if (answer) { stream.start(answer); return; }
    } finally {
      if (!stream.started) stream.close(false);
    }
  }
}

function sameListener(a: Listener, b: Listener): boolean {
  return a.owner.pid === b.owner.pid && a.owner.start === b.owner.start && a.key === b.key &&
    a.root.pid === b.root.pid && a.root.start === b.root.start && a.address === b.address && a.port === b.port;
}
