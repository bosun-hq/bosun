import type { UsageJob, UsageResult } from "./usage-import.ts";
import { UsageStore } from "./usage-store.ts";

async function read({ path, timeZone, scan }: UsageJob): Promise<UsageResult> {
  if (!scan) return { history: UsageStore.cachedHistory(path), rateLimits: [] };
  const store = new UsageStore(path, { importRuntimes: scan.ids, ...(timeZone && { timeZone }) });
  try {
    const { rateLimits } = await store.scan(scan.sources);
    const history = store.history(scan.at);
    if (path !== ":memory:") store.saveHistory(history);
    return { history, rateLimits };
  } finally {
    store.close();
  }
}

self.addEventListener("message", ({ data }: MessageEvent<UsageJob>) => {
  void read(data).then(result => self.postMessage(result), () => self.postMessage(null));
}, { once: true });
