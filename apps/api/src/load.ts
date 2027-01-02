import type { Cluster } from "@bosun/cluster";

/** How far back the load of each second is known. */
export const LOAD_SECONDS = 300;
const SHARE_EVERY_MS = 2000;
// Another replica's newest seconds may not have arrived yet.
const SHARED_LAG_SECONDS = 3;

/** The requests and messages of each whole second from `from` (in seconds since 1970) on. */
interface Counts { from: number; http: number[]; messages: number[] }
interface Gauges { connections: number; authenticated: number }
export interface Load extends Counts, Gauges { replicas: number }

/** Counts what this process serves, and only while it runs: nothing of this is stored. */
export class LoadMeter {
  private readonly seconds = new Float64Array(LOAD_SECONDS + 1);
  private readonly counts = { http: new Uint32Array(LOAD_SECONDS + 1), messages: new Uint32Array(LOAD_SECONDS + 1) };
  private readonly started: number;
  constructor(private readonly now: () => number = Date.now) { this.started = Math.floor(now() / 1000); }

  count(kind: "http" | "messages"): void {
    const second = Math.floor(this.now() / 1000), slot = second % this.seconds.length;
    if (this.seconds[slot] !== second) {
      this.seconds[slot] = second;
      this.counts.http[slot] = this.counts.messages[slot] = 0;
    }
    this.counts[kind][slot]!++;
  }

  /** The seconds that have ended, at most `LOAD_SECONDS` of them. */
  read(): Counts {
    const end = Math.floor(this.now() / 1000), from = Math.max(this.started, end - LOAD_SECONDS);
    const of = (kind: "http" | "messages") => Array.from({ length: Math.max(0, end - from) }, (_, index) => {
      const slot = (from + index) % this.seconds.length;
      return this.seconds[slot] === from + index ? this.counts[kind][slot]! : 0;
    });
    return { from, http: of("http"), messages: of("messages") };
  }
}

/** Adds up replicas. Each has its own first and last second. */
export function addLoads(loads: (Counts & Gauges)[], end: number): Load {
  const from = Math.min(end, Math.max(end - LOAD_SECONDS, Math.min(...loads.map(load => load.from))));
  const sum = (kind: "http" | "messages") => Array.from({ length: end - from }, (_, index) =>
    loads.reduce((total, load) => total + (load[kind][from + index - load.from] ?? 0), 0));
  return {
    from, http: sum("http"), messages: sum("messages"), replicas: loads.length,
    connections: loads.reduce((total, load) => total + load.connections, 0),
    authenticated: loads.reduce((total, load) => total + load.authenticated, 0),
  };
}

/** The load of this process, or of all replicas: each leaves its own in Redis for the one that is asked. */
export function serverLoad(meter: LoadMeter, gauges: () => Gauges, cluster?: Cluster) {
  const own = () => ({ ...meter.read(), ...gauges() });
  const key = (instance: string) => cluster!.link.key("load", instance);
  const timer = cluster && setInterval(() => {
    void cluster.link.call("SET", key(cluster.instance), JSON.stringify(own()), "PX", SHARE_EVERY_MS * 4).catch(() => {});
  }, SHARE_EVERY_MS);
  return {
    async read(): Promise<Load> {
      const mine = own(), end = mine.from + mine.http.length;
      if (!cluster) return addLoads([mine], end);
      const others = (await cluster.members()).filter(instance => instance !== cluster.instance);
      const shared = others.length ? await cluster.link.call<(string | null)[]>("MGET", ...others.map(key)) : [];
      const loads = shared.flatMap(text => text ? [JSON.parse(text) as Counts & Gauges] : []);
      return addLoads([mine, ...loads], loads.length ? end - SHARED_LAG_SECONDS : end);
    },
    stop() { clearInterval(timer); },
  };
}
