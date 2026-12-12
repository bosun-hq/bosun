import type { Database } from "bun:sqlite";
import { RUNTIME_IDS } from "@bosun/identity";
import { ProtocolError, type UsageSourceReport } from "@bosun/protocol";

type Config = { url: string; header: string; fields: Record<string, string>; keyed: boolean; privateUrl?: boolean };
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
    url: url.search ? url.origin : url.href, header, fields, keyed: !!body.key, privateUrl: !!url.search,
  } };
}

export class HttpUsage {
  private readonly active = new Map<string, AbortController>();

  constructor(private db: Database, private scope: string, private interval: number) {
    db.run(`CREATE TABLE IF NOT EXISTS usage_sources (
      scope TEXT NOT NULL, id TEXT NOT NULL, runtime TEXT NOT NULL, config TEXT NOT NULL, report TEXT NOT NULL,
      next INTEGER NOT NULL, PRIMARY KEY(scope,id)) STRICT`);
  }

  async add(id: string, body: Record<string, unknown>) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw invalid();
    const { runtime, host, url, key, config } = configure(body);
    if (this.db.query("SELECT 1 FROM usage_sources WHERE scope=? AND id=?").get(this.scope, id)) return;
    if (this.reports().length >= 16) throw new ProtocolError("too_large", "Usage source limit reached");
    if (key || config.privateUrl) await Bun.secrets.set({ service: "bosun-usage", name: this.scope + "/" + id,
      value: config.privateUrl ? JSON.stringify({url, key}) : key });
    this.db.query("INSERT INTO usage_sources VALUES (?,?,?,?,?,0)").run(this.scope, id, runtime, JSON.stringify(config),
      JSON.stringify({ id, runtime, host, values: {} }));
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

  /** Await the system keychain outside SQLite, then commit the row with the command disposition. */
  async prepareRemoval(id: string) {
    const config: Config = JSON.parse(this.find(id).config);
    // Never lose the handle for removing a stored key or private URL on a keychain failure.
    if (config.keyed || config.privateUrl) {
      await Bun.secrets.delete({ service: "bosun-usage", name: this.scope + "/" + id });
    }
    return () => {
      this.active.get(id)?.abort();
      this.db.query("DELETE FROM usage_sources WHERE scope=? AND id=?").run(this.scope, id);
    };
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
          const key = await Bun.secrets.get({ service: "bosun-usage", name: this.scope + "/" + row.id });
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
        this.active.delete(row.id);
      }
      this.db.query("UPDATE usage_sources SET report=? WHERE scope=? AND id=?").run(JSON.stringify(report), this.scope, row.id);
    }));
  }
}
