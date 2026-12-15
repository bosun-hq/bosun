// Test harness for Usage consent (first visit, partial allow, deny, revisit, restart, and Settings changes).
import { host, mount, platform, signal, Text, View } from "nsh";
import { shiftUsageDay, USAGE_DAYS, type UsageSummary } from "@bosun/identity";
import { AppShell } from "../src/AppShell";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { createStore } from "../src/store";
import type { Machine } from "../src/data/types";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const CLAUDE_ACCOUNT = "use_claude_acct_aaaaaaaaaaaaaa";
const CODEX_ACCOUNT = "use_codex_acct_bbbbbbbbbbbbbb";
const NOW = Date.parse("2026-06-15T12:00:00Z");

function buildUsageSummary(now: number, allowed: readonly string[]): UsageSummary | undefined {
  if (allowed.length === 0) return undefined;
  const day = new Date(now).toISOString().slice(0, 10);
  const keep = (rt: string) => allowed.includes(rt);
  return {
    v: 1,
    accounts: [
      ...(keep("claude") ? [{
        id: CLAUDE_ACCOUNT,
        runtime: "claude" as const,
        windows: [{ window: "five_hour" as const, remaining: 0.72, resetAt: now + 90 * 60_000, observedAt: now, limited: false }],
      }] : []),
      ...(keep("codex") ? [{
        id: CODEX_ACCOUNT,
        runtime: "codex" as const,
        windows: [{ window: "weekly" as const, remaining: 0.44, resetAt: now + 3 * 86_400_000, observedAt: now, limited: false }],
      }] : []),
    ],
    history: {
      at: now,
      from: shiftUsageDay(day, 1 - USAGE_DAYS),
      through: day,
      foldedAccounts: false,
      days: [
        ...(keep("claude") ? [{
          day, runtime: "claude" as const, account: CLAUDE_ACCOUNT,
          input: 120_000, output: 30_000, costUsd: 12.5, requests: 8, unpriced: 0,
        }] : []),
        ...(keep("codex") ? [{
          day, runtime: "codex" as const, account: CODEX_ACCOUNT,
          input: 240_000, output: 60_000, costUsd: 24.0, requests: 14, unpriced: 0,
        }] : []),
      ],
    },
    modelBreakdown: {
      days: [
        ...(keep("claude") ? [{
          day, runtime: "claude" as const, account: CLAUDE_ACCOUNT,
          model: "claude-sonnet-4-6", input: 120_000, output: 30_000, cacheRead: 10_000, cacheWrite: 0,
        }] : []),
        ...(keep("codex") ? [{
          day, runtime: "codex" as const, account: CODEX_ACCOUNT,
          model: "gpt-5.4", input: 240_000, output: 60_000, cacheRead: 20_000, cacheWrite: 0,
        }] : []),
      ],
      hours: [],
    },
  };
}

class UsageConsentSource extends FakeDataSource {
  readonly refreshQuotaCount = signal(0);
  readonly importCount = signal(0);
  readonly consentCalls = signal<string[]>([]);
  private machineConsent: { decided: boolean; allowedRuntimes: string[]; revision: number } | undefined;

  constructor(withMachineConsent: boolean) {
    super({ connectDelayMs: 3_600_000, limits: { start: NOW }, usageConsent: "ask" });
    if (withMachineConsent) {
      this.machineConsent = { decided: false, allowedRuntimes: [], revision: 0 };
    }
    this.limits.snapshot = () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} });
    this.setConnection("connected");

    const self = this;
    Object.assign(this, {
      refreshQuota: async () => {
        self.refreshQuotaCount.update((n) => n + 1);
      },
      commandActions: {
        importUsageHistory: async () => {
          self.importCount.update((n) => n + 1);
        },
        setUsageConsent: async (_machineId: string, allowedRuntimes: string[], ifRevision: number) => {
          self.consentCalls.update((calls) => [...calls, `${ifRevision}:${allowedRuntimes.join(",")}`]);
          if (self.machineConsent) {
            if (ifRevision !== self.machineConsent.revision) {
              throw new Error("stale_revision");
            }
            self.machineConsent = {
              decided: true,
              allowedRuntimes: [...allowedRuntimes],
              revision: self.machineConsent.revision + 1,
            };
          }
        },
      },
    });
  }

  override async machines(): Promise<Machine[]> {
    const allowed = this.machineConsent
      ? (this.machineConsent.decided ? this.machineConsent.allowedRuntimes : [])
      : ["claude", "codex", "agy"];
    const usage = buildUsageSummary(NOW, allowed);
    const keepLimits = (id: string) => allowed.includes(id);
    return [{
      id: "mac-studio",
      name: "Studio Mac",
      online: true,
      lastSeen: "",
      usageImport: allowed.length > 0 ? "idle" : undefined,
      machineSettings: {
        daemonVersion: "0.1.4-test",
        registeredProjects: 1,
        labelRevision: 1,
        ...(this.machineConsent ? { usageConsent: { ...this.machineConsent, allowedRuntimes: [...this.machineConsent.allowedRuntimes] } } : {}),
      },
      runtimes: [
        {
          id: "claude",
          version: "2.1.332",
          login: "logged_in",
          accountCount: 1,
          limits: keepLimits("claude")
            ? [{ window: "five_hour", remaining: 0.72, resetAt: NOW + 90 * 60_000, observedAt: NOW, limited: false }]
            : [],
        },
        {
          id: "codex",
          version: "0.174.0",
          login: "logged_in",
          accountCount: 1,
          limits: keepLimits("codex")
            ? [{ window: "weekly", remaining: 0.44, resetAt: NOW + 3 * 86_400_000, observedAt: NOW, limited: false }]
            : [],
        },
        {
          id: "agy",
          version: "1.5.25",
          login: "logged_in",
          accountCount: 1,
          profiles: ["agy_native_default"],
          limits: [],
          ...(keepLimits("agy")
            ? {
                quotaGroups: [{
                  key: "gemini",
                  label: "Gemini 模型",
                  windows: [{ window: "five_hour", remaining: 0.88, resetAt: NOW + 60 * 60_000, observedAt: NOW, limited: false }],
                }],
              }
            : {}),
        },
      ],
      ...(usage ? { usage } : {}),
    }];
  }
}

mount(() => {
  const withMachineConsent = host.params.machineConsent === "1";
  const source = new UsageConsentSource(withMachineConsent);
  const store = createStore(source, undefined, undefined, source.chatSettings);
  void store.load();
  if (host.params.startUsage === "1" && platform.os !== "ios") {
    store.view.set("usage");
  }
  const telemetry = () => JSON.stringify({
    refreshQuotaCount: source.refreshQuotaCount(),
    importCount: source.importCount(),
    consentCalls: source.consentCalls(),
    decided: store.usageConsent.decided(),
    allowed: store.usageConsent.allowedRuntimes(),
  });
  return (
    <View class="flex-1">
      {platform.os === "ios"
        ? <MobileShell store={store} projectSource={new FakeProjectSource()} now={() => NOW} />
        : <AppShell store={store} projectSource={new FakeProjectSource()} />}
      <View class="absolute left-0 top-0 opacity-0" style={{ width: 1, height: 1, pointerEvents: "none" }}>
        <Text testID="consent-telemetry">{telemetry()}</Text>
      </View>
    </View>
  );
});
