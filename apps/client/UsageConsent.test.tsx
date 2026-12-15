import { expect, open, test } from "nsh/test";
import { USAGE_CONSENT_STORAGE_KEY } from "./src/data/usage-consent";

const readTelemetry = (app: Awaited<ReturnType<typeof open>>) => {
  const raw = app.texts().find((t) => t.startsWith('{"refreshQuotaCount":')) ?? "{}";
  return JSON.parse(raw) as {
    refreshQuotaCount: number;
    importCount: number;
    consentCalls: string[];
    decided: boolean;
    allowed: string[];
  };
};

const openDesktop = (opts?: { storage?: Record<string, string>; params?: Record<string, string> }) =>
  open("./testing/UsageConsentApp.tsx", {
    platform: "macos",
    width: 1280,
    height: 860,
    storage: opts?.storage,
    host: { params: opts?.params ?? {} },
  });

const openMobile = (opts?: { storage?: Record<string, string>; params?: Record<string, string> }) =>
  open("./testing/UsageConsentApp.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    storage: opts?.storage,
    host: { params: opts?.params ?? {} },
  });

test("desktop first visit gates usage reads, partial allow shows only approved agents, revisit and reopen remember it, and Settings updates it", async () => {
    const app = await openDesktop({ params: { machineConsent: "1" } });

    // Before opening Usage, StatusBar must not show any quota chips and zero quota probes run.
    await app.waitFor("id:nav-usage");
    expect(app.shows("id:status-quota")).toBe(false);
    expect(readTelemetry(app).refreshQuotaCount).toBe(0);

    // Open Usage -> consent screen appears BEFORE any read.
    await app.press("id:nav-usage");
    await app.waitFor("id:usage-consent-prompt");
    expect(app.shows("text:/是否显示 Agent 用量/")).toBe(true);
    expect(app.shows("text:/全局读取/")).toBe(true);
    expect(app.shows("id:usage-consent-row:claude")).toBe(true);
    expect(app.shows("id:usage-consent-row:codex")).toBe(true);
    expect(app.shows("id:usage-consent-row:agy")).toBe(true);
    expect(app.shows("id:usage-consent-row:claude >> text:会话历史与登录信息")).toBe(true);
    expect(app.shows("text:/设置 → 用量与来源/")).toBe(true);

    // Switching tabs or clicking refresh before consent must never trigger usage reads or leak numbers.
    await app.press("id:usage-tab:limits");
    await app.press("id:usage-refresh");
    await app.press("id:usage-tab:tokens");
    await app.press("id:usage-tab:cost");
    expect(app.shows("id:usage-consent-prompt")).toBe(true);
    expect(app.shows("id:usage-limits")).toBe(false);
    expect(app.shows("id:usage-import")).toBe(false);
    expect(app.shows("id:usage-import-intro-later")).toBe(false);
    expect(readTelemetry(app).refreshQuotaCount).toBe(0);
    expect(readTelemetry(app).importCount).toBe(0);

    // Toggle Codex and Antigravity OFF, keeping only Claude Code ON, then press Allow.
    await app.press("id:usage-consent-toggle:codex");
    await app.press("id:usage-consent-toggle:agy");
    await app.press("id:usage-consent-allow");
    await app.waitFor("id:usage-import-intro-later");
    await app.press("id:usage-import-intro-later");
    await app.waitFor("id:usage-import-intro-later", { state: "gone" });
    expect(readTelemetry(app).importCount).toBe(0);

    // Consent prompt closes; ONLY Claude cost/models appear (US$12.50, claude-sonnet-4-6), never Codex (gpt-5.4).
    await app.waitFor("text:claude-sonnet-4-6");
    expect(app.shows("id:usage-consent-prompt")).toBe(false);
    expect(app.shows("text:gpt-5.4")).toBe(false);
    expect(readTelemetry(app).consentCalls).toEqual(["0:claude"]);
    expect(readTelemetry(app).allowed).toEqual(["claude"]);

    // Limits tab shows ONLY Claude quota, not Codex or Antigravity.
    await app.press("id:usage-tab:limits");
    await app.waitFor("id:quota-runtime:Claude Code");
    expect(app.shows("id:quota-runtime:Codex")).toBe(false);
    expect(app.shows("id:quota-runtime:Antigravity")).toBe(false);

    // StatusBar shows ONLY Claude quota chip.
    await app.waitFor("id:quota:Claude Code");
    expect(app.shows("id:quota:Codex")).toBe(false);

    // Decision is persisted in storage.
    await app.waitUntil(() => !!app.storage()[USAGE_CONSENT_STORAGE_KEY]);
    const savedStorage = app.storage();
    expect(JSON.parse(savedStorage[USAGE_CONSENT_STORAGE_KEY]!)).toEqual({
      decided: true,
      allowedRuntimes: ["claude"],
    });

    // Leave Usage and revisit -> no repeat prompt, still only Claude.
    await app.press("id:usage-close");
    await app.press("id:nav-usage");
    await app.waitFor("id:quota-runtime:Claude Code");
    expect(app.shows("id:usage-consent-prompt")).toBe(false);
    expect(app.shows("id:usage-import-intro-later")).toBe(false);
    expect(app.shows("id:quota-runtime:Codex")).toBe(false);

    // Reopen a fresh app instance with persisted storage (client-only persistence check) -> no repeat prompt!
    const reopened = await openDesktop({ storage: savedStorage });
    await reopened.waitFor("id:nav-usage");
    await reopened.press("id:nav-usage");
    await reopened.waitFor("text:claude-sonnet-4-6");
    expect(reopened.shows("id:usage-consent-prompt")).toBe(false);
    expect(reopened.shows("id:usage-import-intro-later")).toBe(false);
    expect(reopened.shows("text:gpt-5.4")).toBe(false);

    // Open Settings -> 用量与来源, enable Codex, return to Usage -> Codex now appears!
    await reopened.press("id:settings");
    await reopened.waitFor("id:settings-nav:usage-sources");
    await reopened.press("id:settings-nav:usage-sources");
    await reopened.waitFor("id:settings-usage-consent");
    await reopened.press("id:settings-usage-consent-toggle:codex");
    await reopened.waitUntil(() => readTelemetry(reopened).allowed.includes("codex"));
    await reopened.press("id:settings-open-usage");
    await reopened.waitFor("text:gpt-5.4");
    expect(reopened.shows("text:claude-sonnet-4-6")).toBe(true);
    expect(reopened.shows("text:gpt-5.4")).toBe(true);
  });

test("desktop deny remembers decision without reading usage, avoids repeat prompts on revisit/reopen, and links to Settings", async () => {
    const app = await openDesktop({ params: { machineConsent: "1" } });

    await app.waitFor("id:nav-usage");
    await app.press("id:nav-usage");
    await app.waitFor("id:usage-consent-prompt");

    // Click Don't allow.
    await app.press("id:usage-consent-deny");
    await app.waitFor("id:usage-consent-denied");
    expect(app.shows("id:usage-consent-prompt")).toBe(false);
    expect(app.shows("id:usage-import-intro-later")).toBe(false);
    expect(app.shows("id:status-quota")).toBe(false);
    expect(app.shows("text:claude-sonnet-4-6")).toBe(false);
    expect(app.shows("text:gpt-5.4")).toBe(false);
    expect(readTelemetry(app).refreshQuotaCount).toBe(0);
    expect(readTelemetry(app).consentCalls).toEqual(["0:"]);

    // Switching tabs or refreshing while denied never reads usage or re-prompts.
    await app.press("id:usage-tab:limits");
    await app.press("id:usage-refresh");
    expect(app.shows("id:usage-consent-denied")).toBe(true);
    expect(app.shows("id:usage-consent-prompt")).toBe(false);
    expect(readTelemetry(app).refreshQuotaCount).toBe(0);

    // Leave Usage and revisit -> still denied view, never re-prompts.
    await app.press("id:usage-close");
    await app.press("id:nav-usage");
    await app.waitFor("id:usage-consent-denied");
    expect(app.shows("id:usage-consent-prompt")).toBe(false);

    // Reopen fresh app with persisted storage -> remembers deny, no repeat prompt, zero reads.
    await app.waitUntil(() => !!app.storage()[USAGE_CONSENT_STORAGE_KEY]);
    const savedStorage = app.storage();
    expect(JSON.parse(savedStorage[USAGE_CONSENT_STORAGE_KEY]!)).toEqual({
      decided: true,
      allowedRuntimes: [],
    });
    const reopened = await openDesktop({ storage: savedStorage });
    await reopened.waitFor("id:nav-usage");
    await reopened.press("id:nav-usage");
    await reopened.waitFor("id:usage-consent-denied");
    expect(reopened.shows("id:usage-consent-prompt")).toBe(false);
    expect(reopened.shows("id:usage-import-intro-later")).toBe(false);
    expect(readTelemetry(reopened).refreshQuotaCount).toBe(0);
    expect(readTelemetry(reopened).importCount).toBe(0);

    // Clicking 前往设置 jumps straight to 设置 → 用量与来源, where toggling Claude ON enables it.
    await reopened.press("id:usage-consent-open-settings");
    await reopened.waitFor("id:settings-usage-consent");
    await reopened.press("id:settings-usage-consent-toggle:claude");
    await reopened.waitUntil(() => readTelemetry(reopened).allowed.includes("claude"));
    await reopened.press("id:settings-open-usage");
    await reopened.waitFor("id:usage-import-intro-later");
    await reopened.press("id:usage-import-intro-later");
    await reopened.waitFor("text:claude-sonnet-4-6");
    expect(reopened.shows("text:gpt-5.4")).toBe(false);
  });

test("mobile first visit shows consent under Usage tabs, partial allow filters to approved agent, deny persists without repeat prompt and opens Settings", async () => {
    // 1. First visit -> partial allow
    const allowApp = await openMobile({ params: { machineConsent: "1" } });
    await allowApp.waitFor("id:tab:usage");
    await allowApp.press("id:tab:usage");
    await allowApp.waitFor("id:usage-consent-prompt");
    // Top segmented tabs remain visible above consent card, and zero reads happened.
    expect(allowApp.shows("id:usage-tab")).toBe(true);
    expect(readTelemetry(allowApp).refreshQuotaCount).toBe(0);

    // Toggle Codex and Antigravity OFF, allow Claude only.
    await allowApp.press("id:usage-consent-toggle:codex");
    await allowApp.press("id:usage-consent-toggle:agy");
    await allowApp.press("id:usage-consent-allow");
    // Mobile Usage defaults to Limits tab -> shows ONLY Claude quota, not Codex or Antigravity.
    await allowApp.waitFor("text:/Claude Code · 会话/");
    expect(allowApp.shows("id:usage-consent-prompt")).toBe(false);
    expect(allowApp.shows("text:/Codex/")).toBe(false);
    expect(allowApp.shows("text:/Antigravity/")).toBe(false);
    // Switch to Cost tab -> shows ONLY Claude model cost, not Codex.
    await allowApp.press("id:usage-tab:0");
    await allowApp.waitFor("text:claude-sonnet-4-6");
    expect(allowApp.shows("text:gpt-5.4")).toBe(false);

    // 2. Deny flow -> revisit -> restart -> Settings -> 用量权限
    const denyApp = await openMobile({ params: { machineConsent: "1" } });
    await denyApp.waitFor("id:tab:usage");
    await denyApp.press("id:tab:usage");
    await denyApp.waitFor("id:usage-consent-prompt");
    await denyApp.press("id:usage-consent-deny");
    await denyApp.waitFor("id:usage-consent-denied");
    expect(denyApp.shows("id:usage-import-intro-later")).toBe(false);
    expect(readTelemetry(denyApp).refreshQuotaCount).toBe(0);

    // Switch away to Threads and back to Usage -> no repeat prompt.
    await denyApp.press("id:tab:threads");
    await denyApp.press("id:tab:usage");
    await denyApp.waitFor("id:usage-consent-denied");
    expect(denyApp.shows("id:usage-consent-prompt")).toBe(false);

    // Reopen fresh mobile app with persisted storage -> remembers deny, no repeat prompt.
    await denyApp.waitUntil(() => !!denyApp.storage()[USAGE_CONSENT_STORAGE_KEY]);
    const reopened = await openMobile({ storage: denyApp.storage() });
    await reopened.waitFor("id:tab:usage");
    await reopened.press("id:tab:usage");
    await reopened.waitFor("id:usage-consent-denied");
    expect(reopened.shows("id:usage-consent-prompt")).toBe(false);
    expect(readTelemetry(reopened).refreshQuotaCount).toBe(0);

    // Tap 前往设置 -> opens mobile 用量权限 page -> enable Claude -> return to Usage -> Claude visible.
    await reopened.press("id:usage-consent-open-settings");
    await reopened.waitFor("id:settings-page:usage-consent");
    await reopened.press("id:settings-usage-consent-toggle:claude");
    await reopened.waitUntil(() => readTelemetry(reopened).allowed.includes("claude"));
    await reopened.press("id:mobile-back");
    await reopened.waitFor("text:/Claude Code · 会话/");
    expect(reopened.shows("text:/Codex/")).toBe(false);
    await reopened.press("id:usage-tab:0");
    await reopened.waitFor("text:claude-sonnet-4-6");
    expect(reopened.shows("text:gpt-5.4")).toBe(false);
  });
