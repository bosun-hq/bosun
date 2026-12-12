import { RUNTIME_IDS } from "@bosun/identity";
import { ProtocolError, type UsageSourceReport } from "@bosun/protocol";
import type { DaemonStore } from "../store.ts";

type Config = { url: string; header: string; fields: Record<string, string>; keyed: boolean; privateUrl?: boolean; generation?: string };
type Source = { id: string; runtime: string; config: string; report: string };
const invalid = () => new ProtocolError("invalid", "Invalid usage source configuration");
const metrics = ["used", "limit", "reset", "tokens", "balance"] as const;

function configure(body: Record<string, unknown>) {
  if (typeof body.url !== "string" || body.url.length > 2048 || typeof body.runtime !== "string" ||
      !(body.runtime === "all" || RUNTIME_IDS.some(id => id === body.runtime))) throw invalid();
  let url: URL;
  try { url = new URL(body.url); } catch { throw invalid(); }
  if (!(url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) ||
      url.username || url.password || url.hash) throw invalid();
  const header = body.header || "Authorization";
  if (typeof header !== "string" || !/^[a-z][a-z0-9-]{0,63}$/i.test(header) ||
      /^(?:host|connection|content-length|transfer-encoding|proxy-.*|upgrade|te|trailer|cookie)$/i.test(header) ||
      typeof body.key !== "string" || body.key.length > 8192 || /[^\x20-\x7e]/.test(body.key)) throw invalid();
  if (!body.fields || typeof body.fields !== "object" || Array.isArray(body.fields)) throw invalid();
  const fields: Record<string, string> = {};
  for (const [name, path] of Object.entries(body.fields)) {
    if (!metrics.some(m => m === name) || typeof path !== "string" || !/^[\w-]+(?:\.[\w-]+){0,9}$/.test(path) || path.length > 128) throw invalid();
    fields[name] = path;
  }
  if (!Object.keys(fields).length) throw invalid();
  return { runtime: body.runtime, host: url.host, url: url.href, key: body.key, config: {
    url: url.search ? url.origin : url.href, header, fields, keyed: !!body.key, privateUrl: !!url.search, generation: crypto.randomUUID(),
  } };
}

export class HttpUsage {
  private readonly active = new Map<string, AbortController>();
  private readonly busyCredentials = new Set<string>();
  private get db() { return this.store.log.db; }

  constructor(private store: DaemonStore, private scope: string, private interval: number, private secrets = Bun.secrets) {
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_sources (
      scope TEXT NOT NULL, id TEXT NOT NULL, runtime TEXT NOT NULL, config TEXT NOT NULL, report TEXT NOT NULL,
      next INTEGER NOT NULL, PRIMARY KEY(scope,id)) STRICT`);
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_credential_cleanup (
      scope TEXT NOT NULL, id TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(scope,id,generation)) STRICT`);
  }

  private credential(id: string, generation?: string) {
    // Existing rows used scope/id. Never reuse those names or a queued deletion could erase a replacement.
    return { service: "bosun-usage", name: this.scope + "/" + id + (generation ? "/" + generation : "") };
  }

  private enqueueCleanup(id: string, generation: string) {
    this.db.query("INSERT INTO usage_credential_cleanup VALUES (?,?,?)").run(this.scope, id, generation);
  }

  private clearCleanup(id: string, generation: string) {
    this.db.query("DELETE FROM usage_credential_cleanup WHERE scope=? AND id=? AND generation=?")
      .run(this.scope, id, generation);
  }

  async add(id: string, body: Record<string, unknown>, persist: () => void = () => {}) {
    if (this.db.inTransaction) throw new Error("Usage source addition requires its own transaction");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw invalid();
    const { runtime, host, url, key, config } = configure(body);
    if (this.db.query("SELECT 1 FROM usage_sources WHERE scope=? AND id=?").get(this.scope, id)) {
      return this.store.durable(persist);
    }
    if (this.reports().length >= 16) throw new ProtocolError("too_large", "Usage source limit reached");
    const credential = key || config.privateUrl ? this.credential(id, config.generation) : undefined;
    try {
      if (credential) {
        // A crash during set must leave the unique credential discoverable until the source owns it.
        this.store.durable(() => this.enqueueCleanup(id, config.generation));
        this.busyCredentials.add(credential.name);
        await this.secrets.set({ ...credential, value: config.privateUrl ? JSON.stringify({url, key}) : key });
      }
      this.store.durable(() => {
        this.db.query("INSERT INTO usage_sources VALUES (?,?,?,?,?,0)").run(this.scope, id, runtime, JSON.stringify(config),
          JSON.stringify({ id, runtime, host, values: {} }));
        if (credential) this.clearCleanup(id, config.generation);
        persist();
      });
    } finally {
      if (credential) this.busyCredentials.delete(credential.name);
    }
  }

  reports(): UsageSourceReport[] {
    return this.db.query<{report: string}, [string]>("SELECT report FROM usage_sources WHERE scope=? ORDER BY id").all(this.scope)
      .map(row => JSON.parse(row.report));
  }

  private find(id: string) {
    const row = this.db.query<Source, [string, string]>("SELECT * FROM usage_sources WHERE scope=? AND id=?").get(this.scope, id);
    if (!row) throw invalid();
    return row;
  }

  /** A manual refresh uses the same schedule and network checks as a background read. */
  requestRefresh(id: string, disabled: string[]) {
    if (disabled.includes(this.find(id).runtime)) throw new ProtocolError("unavailable", "Runtime disabled");
    if (!this.active.has(id)) {
      this.db.query("UPDATE usage_sources SET next=0 WHERE scope=? AND id=?").run(this.scope, id);
    }
  }

  /** Record the disposition with the removal. Cancel the old read only after the transaction commits. */
  remove(id: string, persist: () => void) {
    if (this.db.inTransaction) throw new Error("Usage source removal requires its own transaction");
    this.store.durable(() => {
      const config: Config = JSON.parse(this.find(id).config);
      if (config.keyed || config.privateUrl) this.enqueueCleanup(id, config.generation ?? "");
      this.db.query("DELETE FROM usage_sources WHERE scope=? AND id=?").run(this.scope, id);
      persist();
    });
    const active = this.active.get(id);
    this.active.delete(id);
    active?.abort();
  }

  /** Retry on startup and during maintenance. The queue contains handles only, never keys or URLs. */
  async cleanupCredentials() {
    if (this.db.inTransaction) throw new Error("Usage credential cleanup requires committed removals");
    const pending = this.db.query<{ id: string; generation: string }, [string]>(
      "SELECT id, generation FROM usage_credential_cleanup WHERE scope=?").all(this.scope);
    await Promise.all(pending.map(async ({ id, generation }) => {
      const credential = this.credential(id, generation);
      if (this.busyCredentials.has(credential.name)) return;
      this.busyCredentials.add(credential.name);
      try {
        // A crash between these operations leaves an already absent credential, which is also success.
        await this.secrets.delete(credential);
        this.clearCleanup(id, generation);
      } finally {
        this.busyCredentials.delete(credential.name);
      }
    }));
  }

  async refresh(now: number, disabled: string[], sourceId?: string) {
    const rows = this.db.query<Source, [string, number]>("SELECT * FROM usage_sources WHERE scope=? AND next<=?").all(this.scope, now);
    await Promise.all(rows.filter(row => (!sourceId || sourceId === row.id) &&
      !this.active.has(row.id) && !disabled.includes(row.runtime)).map(async row => {
      if (!this.db.query("UPDATE usage_sources SET next=? WHERE scope=? AND id=? AND next<=?")
        .run(now + this.interval, this.scope, row.id, now).changes) return;
      const config: Config = JSON.parse(row.config);
      const report: UsageSourceReport = JSON.parse(row.report);
      const abort = new AbortController();
      this.active.set(row.id, abort);
      const timer = setTimeout(() => abort.abort(), 7000);
      try {
        const headers = new Headers({ Accept: "application/json" });
        let endpoint = config.url;
        if (config.keyed || config.privateUrl) {
          const key = await this.secrets.get(this.credential(row.id, config.generation));
          if (!key) throw new Error("安全存储中没有密钥");
          if (config.privateUrl) {
            const stored = JSON.parse(key) as {url: string; key: string};
            endpoint = stored.url;
            if (config.keyed) headers.set(config.header, stored.key);
          } else headers.set(config.header, key);
        }
        const response = await fetch(endpoint, {headers, redirect: "manual", signal: abort.signal, credentials: "omit"});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const reader = response.body?.getReader();
        if (!reader) throw new Error("响应为空");
        const decoder = new TextDecoder();
        let text = "", bytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 65536) throw new Error("响应过大");
          text += decoder.decode(chunk.value, {stream: true});
        }
        let json: unknown;
        try { json = JSON.parse(text + decoder.decode()); } catch { throw new Error("响应不是 JSON"); }
        const values: Record<string, number> = {};
        for (const [name, path] of Object.entries(config.fields)) {
          let value = json;
          for (const part of path.split(".")) value = value && typeof value === "object" && Object.hasOwn(value, part)
            ? (value as Record<string, unknown>)[part] : undefined;
          if (name === "reset" && typeof value === "string") value = Date.parse(value);
          if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("映射字段缺失或不是数字");
          values[name] = value;
        }
        report.values = values;
        report.at = now;
        delete report.error;
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        report.error = /^(HTTP \d{3}|安全存储中没有密钥|响应为空|响应过大|响应不是 JSON|映射字段缺失或不是数字)$/.test(message)
          ? message : abort.signal.aborted ? "请求超时" : "无法读取用量来源";
      } finally {
        clearTimeout(timer);
        abort.abort();
        if (this.active.get(row.id) === abort) this.active.delete(row.id);
      }
      this.db.query("UPDATE usage_sources SET report=? WHERE scope=? AND id=? AND config=?")
        .run(JSON.stringify(report), this.scope, row.id, row.config);
    }));
  }
}
