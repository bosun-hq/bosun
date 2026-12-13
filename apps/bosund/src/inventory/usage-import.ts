import type { ScanStats, UsageSources } from "./usage-store.ts";
import type { LocalUsageHistory } from "./usage-summary.ts";

const roots = {
  claude: "claudeProjects", codex: "codexSessions", agy: "agyConversations", grok: "grokSessions", opencode: "opencodeDb",
} as const;

export const supportsUsageImport = (id: string) => Object.hasOwn(roots, id);

/** Pass only explicitly requested source paths to the worker, never a login environment. */
export function selectedUsageSources(enabled: readonly string[], sources: UsageSources) {
  const ids = Object.keys(roots).filter(id => enabled.includes(id)) as (keyof typeof roots)[];
  return { ids, sources: Object.fromEntries(ids.map(id => [roots[id], sources[roots[id]]])) as UsageSources };
}

export interface UsageJob {
  path: string;
  timeZone?: string;
  scan?: ReturnType<typeof selectedUsageSources> & { at: number };
}

export interface UsageResult {
  history: LocalUsageHistory | undefined;
  rateLimits: ScanStats["rateLimits"];
}

export async function runUsageJob(job: UsageJob, signal: AbortSignal): Promise<UsageResult | undefined> {
  if (signal.aborted) return;
  const entry = import.meta.dir.startsWith("/$bunfs/") ? "./inventory/usage-worker.js" : "./usage-worker.ts";
  const worker = new Worker(new URL(entry, import.meta.url), { smol: true, env: {} });
  const result = Promise.withResolvers<UsageResult | undefined>();
  const cancel = () => result.resolve(undefined);
  const fail = () => result.reject(new Error("Local usage import failed"));
  try {
    signal.addEventListener("abort", cancel, { once: true });
    worker.addEventListener("message", ({ data }: MessageEvent<UsageResult | null>) => {
      if (!data) fail();
      else result.resolve(data);
    }, { once: true });
    worker.addEventListener("error", fail, { once: true });
    worker.addEventListener("close", fail, { once: true });
    worker.postMessage(job);
    return await result.promise;
  } finally {
    signal.removeEventListener("abort", cancel);
    worker.terminate();
  }
}
