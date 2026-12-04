// Dev entry point: `bun src/inventory/main.ts [--home <dir>] [--json]` (state in `--home`, default ~/.bosun).
// Probes the runtimes, scans the local session logs and prints aggregate numbers only (no paths, project
// names, emails or content). `--json` prints the full snapshot, which does contain project paths: it is
// for local inspection only. The daemon will use `InventoryService` directly.
import { bosunHome, bosunPaths } from "../config.ts";
import { slotLock, wipePending } from "../enrollment.ts";
import { InventoryService, inventoryPaths } from "./index.ts";

const args = process.argv.slice(2);
const homeIndex = args.indexOf("--home");
const slot = bosunPaths((homeIndex >= 0 ? args[homeIndex + 1] : undefined) ?? bosunHome());
if (!slotLock(slot, "operator") || wipePending(slot)) {
  console.error("Bosun enrollment is busy or awaiting sign-out cleanup.");
  process.exit(1);
}
const paths = inventoryPaths(slot.home);

const service = new InventoryService({ paths });
const started = performance.now();
await service.refreshRuntimes();
const probeMs = performance.now() - started;
const stats = await service.scanUsage();
const scanMs = performance.now() - started - probeMs;
const snapshot = service.snapshot();
service.close();

if (args.includes("--json")) {
  console.log(JSON.stringify(snapshot, null, 2));
  process.exit(0);
}

const rows = snapshot.usage?.rows ?? [];
const fmt = (n: number) => n.toLocaleString("en-US");
const usd = (n: number) => `$${n.toFixed(2)}`;
console.log(`probe ${probeMs.toFixed(0)} ms, scan ${scanMs.toFixed(0)} ms`);
for (const r of snapshot.runtimes) {
  const health = r.health.ok ? "ok" : r.health.failure?.class;
  console.log(`runtime ${r.id}: installed=${r.installed} version=${r.version ?? "-"} login=${r.login} accounts=${r.accounts.length} plan=${r.accounts[0]?.plan ?? "-"} health=${health}`);
}
for (const l of snapshot.rateLimits) {
  console.log(`limit ${l.runtime} ${l.window} (${l.native}): utilization=${l.utilization ?? "-"} limited=${l.limited} source=${l.source} resetsIn=${l.resetAt ? `${((l.resetAt - snapshot.updatedAt) / 3_600_000).toFixed(1)}h` : "-"}`);
}
console.log(
  `scan: files=${stats.files} new=${stats.newFiles} truncated=${stats.truncated} replaced=${stats.replaced} MB=${(stats.bytesRead / 1e6).toFixed(0)} events=${stats.events} duplicates=${stats.duplicates}`,
);
const days = new Set(rows.map((r) => r.day));
const projects = new Set(rows.map((r) => r.project));
const accounts = new Set(rows.map((r) => r.account));
console.log(`rows=${rows.length} days=${days.size} (${[...days].sort()[0] ?? "-"}..${[...days].sort().at(-1) ?? "-"}) projects=${projects.size} accounts=${accounts.size} (unknown=${accounts.has("unknown")})`);
const group = (key: (r: (typeof rows)[number]) => string) => {
  const out = new Map<string, { requests: number; input: number; cacheRead: number; cacheWrite: number; output: number; cost: number; unpriced: number }>();
  for (const r of rows) {
    const k = key(r);
    const g = out.get(k) ?? { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, unpriced: 0 };
    g.requests += r.requests;
    g.input += r.input;
    g.cacheRead += r.cacheRead;
    g.cacheWrite += r.cacheWrite;
    g.output += r.output;
    g.cost += r.costUsd;
    g.unpriced += r.unpricedRequests;
    out.set(k, g);
  }
  return [...out.entries()].sort((a, b) => b[1].cost - a[1].cost);
};
for (const [label, g] of [...group((r) => r.runtime), ...group((r) => `${r.runtime}/${r.model}`)]) {
  console.log(
    `${label}: requests=${fmt(g.requests)} input=${fmt(g.input)} cacheRead=${fmt(g.cacheRead)} cacheWrite=${fmt(g.cacheWrite)} output=${fmt(g.output)} cost=${usd(g.cost)} unpriced=${fmt(g.unpriced)}`,
  );
}
