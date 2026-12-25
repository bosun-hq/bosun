// The numbers an agent reports about its plan and its context must reach the web app unchanged,
// through a real Rust daemon and a real relay. Build the daemon first, or name it in BOSUND_RUST_BIN.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import {
  buildPopoverQuotaView, quotaFailures, runtimeCatalogs, statusReadings, threadContext, threadUsage, usageConsentRequests,
  type RuntimeId, type RuntimeLabel, type WebLiveSession,
} from "../../packages/client-core/src/index.ts";
import type { Numbers } from "./rust-daemon-quota.fixture.ts";
import { createSignedInWebSession, waitUntil } from "./web-session.ts";

const BOSUND = process.env.BOSUND_RUST_BIN ?? join(import.meta.dir, "../../crates/bosund/target/debug/bosund");
const HOUR = 3_600;
const ALL = { range: "30d", machineId: null, runtime: null } as const;

async function until<T>(label: string, read: () => T | undefined | null | false, ms = 15_000): Promise<T> {
  let value: T | undefined | null | false;
  await waitUntil(() => Boolean((value = read())), ms, label);
  return value as T;
}

describe.skipIf(!existsSync(BOSUND))("quota and context in the web app with a Rust daemon", () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-rust-quota-"));
  const env = {
    HOME: root, BOSUN_HOME: join(root, ".bosun"), CODEX_HOME: join(root, ".codex"), XDG_RUNTIME_DIR: join(root, "run"),
    PATH: `${join(root, "bin")}:${process.env.PATH}`, RUST_LOG: process.env.RUST_LOG ?? "warn",
  };
  const auth = testAccountAuth("open");
  const relay = startRelay({
    hostname: "127.0.0.1", port: 0, dbPath: ":memory:", accountAuth: auth.options, webOrigins: ["http://localhost:5173"],
  });
  const now = Math.floor(Date.now() / 1000);
  const numbers: Numbers = { codex: { asked: null }, claude: { asked: null }, agy: { asked: null } };
  let session: WebLiveSession;
  let daemon: Bun.Subprocess | undefined;

  const install = (agent: string) => {
    const file = join(root, "bin", agent);
    writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "rust-daemon-quota.fixture.ts")}' ${agent} "$@"\n`);
    chmodSync(file, 0o755);
  };
  const set = (agent: keyof Numbers, value: Partial<Numbers["codex"]>) => {
    Object.assign(numbers[agent], value);
    writeFileSync(join(root, "quota.json"), JSON.stringify(numbers));
  };
  const machine = () => session.machines()[0]!;
  /** What the status bar's popover shows, as `group window percent`, with the reset in seconds. */
  const popover = (runtime: RuntimeLabel) =>
    buildPopoverQuotaView(session.machines(), "connected", Date.now()).sections
      .filter(section => section.runtime === runtime)
      .flatMap(section => section.groups)
      .flatMap(group => group.windows.map(w => [
        `${group.label ?? ""} ${w.window} ${w.limited ? "limited" : w.percentText}`.trim(), w.resetAt && Math.round(w.resetAt / 1000),
      ] as const));
  const shown = (runtime: RuntimeLabel) => popover(runtime).map(([text]) => text).join(", ");
  const limitsTab = (runtime: RuntimeLabel) =>
    session.usage({ ...ALL, runtime }).limits.map(l => `${l.windowLabel} ${l.remainingPct}%`).sort().join(", ");
  const strip = (runtime: RuntimeLabel) => statusReadings(session.machines(), [], Date.now()).rows.find(row => row.runtime === runtime)?.value;
  const modelMenu = (id: RuntimeId) => runtimeCatalogs(machine()).find(catalog => catalog.runtimeId === id)?.remainingPct;
  const waiting = () => usageConsentRequests(session.machines(), ALL).flatMap(request => request.runtimes);
  const agy = () => machine().runtimes.find(rt => rt.id === "agy")!;
  const failures = () => quotaFailures(session.machines(), Date.now()).filter(failure => failure.text.includes("Antigravity"));
  const cached = () => session.usage({ ...ALL, runtime: "Antigravity" }).limits.map(limit => Boolean(limit.cached));
  const start = async () => {
    daemon = Bun.spawn([BOSUND, "daemon"], { env, stdout: "ignore", stderr: process.env.BOSUND_LOG ? Bun.file(process.env.BOSUND_LOG) : "ignore" });
    await until("the machine with its agents", () => {
      void session.refreshMachines().catch(() => {});
      return machine()?.online && ["codex", "claude"].every(id => machine().runtimes.some(rt => rt.id === id && rt.login === "logged_in"));
    });
  };
  const turn = async (runtimeId: RuntimeId, thread?: string) => {
    const id = thread ?? await session.createThread({
      machineId: machine().id, runtimeId, permissionMode: "approval_required", workspaceMode: "scratch", title: "额度", text: "你好",
    });
    if (thread) await session.sendMessage(thread, "再来", []);
    const answers = thread ? 2 : 1;
    await until("the turn to end", () =>
      session.thread(id)?.summary.running === false && session.thread(id)!.items.filter(item => item.kind === "assistant").length >= answers);
    return id;
  };

  beforeAll(async () => {
    await relay.ready;
    for (const dir of ["bin", ".codex", "run"]) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, ".codex/auth.json"), "{}");
    writeFileSync(join(root, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "11111111-1111-4111-8111-111111111111", emailAddress: "fake@example.test" } }));
    install("codex");
    install("claude");
    set("codex", {});
    ({ session } = await createSignedInWebSession(relay.port!, "quota@example.test", auth.sent));
    const invite = await session.inviteMachine();
    let screen = "";
    const answers: [RegExp, string][] = [[/match the approving device\?/, "y"], [/Join account acc_\w+ through/, "y"]];
    const joining = Bun.spawn([BOSUND, ...invite.command.replaceAll("'", "").split(" ").slice(1)], {
      env,
      terminal: {
        cols: 120, rows: 60,
        data(term, bytes) {
          screen += new TextDecoder().decode(bytes);
          while (answers[0]?.[0].test(screen)) term.write(`${answers.shift()![1]}\r`);
        },
      },
    });
    await (await (await invite.compare()).confirm(true))!.confirm();
    expect(await joining.exited).toBe(0);
    await start();
  }, 60_000);

  afterAll(async () => {
    session?.close();
    daemon?.kill();
    await daemon?.exited;
    await relay.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const codexWindow = (usedPercent: number, windowDurationMins: number, resetsAt: number) => ({ usedPercent, windowDurationMins, resetsAt });

  test("Codex: needs no permission first, and follows every turn", async () => {
    const [five, week] = [now + 2 * HOUR, now + 90 * HOUR];
    const bucket = { limitId: "codex", primary: codexWindow(37, 300, five), secondary: codexWindow(58, 10_080, week) };
    set("codex", {
      asked: { rateLimits: bucket, rateLimitsByLimitId: { codex_other: { limitId: "codex_other", primary: codexWindow(99, 300, five) }, codex: bucket } },
      // Codex can leave out what did not change, and reports the limits of single models too.
      turn: [
        { limitId: "codex", primary: { usedPercent: 71, windowDurationMins: null, resetsAt: null }, secondary: null },
        { limitId: "codex_other", primary: codexWindow(99, 300, five), secondary: null },
      ],
    });
    expect(waiting()).toEqual([]);
    await session.refreshUsage();
    // The models and the numbers can come in two inventories.
    await until("the first numbers", () => shown("Codex") === "five_hour 63%, weekly 42%" && modelMenu("codex") !== null);
    expect(popover("Codex").map(([, reset]) => reset)).toEqual([five, week]);
    expect([limitsTab("Codex"), modelMenu("codex"), waiting().includes("codex")]).toEqual(["5 小时窗口 63%, 周额度 42%", 42, false]);

    const thread = await turn("codex");
    await until("the numbers of the turn", () => shown("Codex") === "five_hour 29%, weekly 42%");
    expect(popover("Codex").map(([, reset]) => reset)).toEqual([five, week]);
    expect([limitsTab("Codex"), modelMenu("codex"), strip("Codex")]).toEqual(["5 小时窗口 29%, 周额度 42%", 29, expect.any(String)]);
    const context = await until("the context", () => threadContext(session.thread(thread)!, machine()));
    expect(context).toMatchObject({ used: 47_000, size: 258_400 });
    const used = await until("what the thread used", () => threadUsage(session.thread(thread)!.runUsage));
    expect(used.last).toMatchObject(used.total);

    set("codex", { turn: [{ limitId: "codex", primary: codexWindow(100, 300, five), secondary: codexWindow(60, 10_080, week) }] });
    await turn("codex", thread);
    await until("the limit", () => shown("Codex") === "five_hour limited, weekly 40%");
  }, 90_000);

  test("Codex: a refresh answers with the new numbers, and says when Codex gave none", async () => {
    const soon = Math.floor(Date.now() / 1000) + 6;
    const windows = (used: number, reset: number) => ({ rateLimits: { limitId: "codex", primary: codexWindow(used, 300, reset), secondary: null } });
    set("codex", { asked: windows(20, soon) });
    await session.refreshUsage();
    await until("the refreshed number", () => shown("Codex") === "five_hour 80%", 2_000);

    // The window ends while Codex cannot answer: its number is not today's number.
    set("codex", { asked: null });
    await expect(session.refreshUsage()).rejects.toMatchObject({ code: "unavailable" });
    expect(shown("Codex")).toBe("five_hour 80%");
    await until("the window to end", () => Date.now() / 1000 > soon);
    expect([shown("Codex"), limitsTab("Codex"), modelMenu("codex")]).toEqual(["", "", null]);
    await session.refreshMachines();
    expect(shown("Codex")).toBe("");

    // Nobody asks again, and the next window appears.
    set("codex", { asked: windows(3, soon + 5 * HOUR) });
    await until("the new window", () => shown("Codex") === "five_hour 97%", 40_000);
  }, 90_000);

  test("Claude Code: keeps the number when a turn reports none", async () => {
    const [five, week] = [now + 3 * HOUR, now + 100 * HOUR];
    const iso = (at: number) => new Date(at * 1000 + 412).toISOString();
    set("claude", {
      asked: {
        five_hour: { utilization: 24, resets_at: iso(five) }, seven_day: { utilization: 51, resets_at: iso(week) },
        seven_day_opus: { utilization: 88, resets_at: iso(week) },
      },
      turn: [
        { status: "allowed", rateLimitType: "five_hour", resetsAt: five },
        { status: "allowed", rateLimitType: "seven_day_opus", utilization: 0.88, resetsAt: week },
      ],
    });
    await session.refreshUsage();
    const first = "five_hour 76%, weekly 49%, Claude Opus weekly 12%";
    await until("the first numbers", () => shown("Claude Code") === first);
    expect(limitsTab("Claude Code")).toBe("5 小时窗口 76%, Claude Opus · 周额度 12%, 周额度 49%");
    const thread = await turn("claude");
    const context = await until("the context", () => threadContext(session.thread(thread)!, machine()));
    expect(context).toMatchObject({ used: 62_500, size: 200_000 });
    expect(shown("Claude Code")).toBe(first);

    set("claude", { turn: [{ status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.81, resetsAt: five }] });
    await turn("claude", thread);
    await until("the numbers of the turn", () => shown("Claude Code") === "five_hour 19%, weekly 49%, Claude Opus weekly 12%", 5_000);
  }, 90_000);

  test("Antigravity: installed later, it shows up signed out by itself, and so does the sign-in", async () => {
    expect(agy()).toBeUndefined();
    set("agy", { signedOut: "session" });
    install("agy");
    await until("the new agent", () => agy()?.login === "logged_out", 30_000);
    expect(failures()).toEqual([{ text: expect.stringContaining("未登录"), cached: false }]);

    const reset_time = new Date((now + 80 * HOUR) * 1000).toISOString();
    set("agy", { signedOut: null, asked: [{ name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.72, reset_time }] }] });
    await until("the sign-in and the first numbers", () => agy().login === "logged_in" && shown("Antigravity").includes("weekly 72%"), 40_000);
  }, 90_000);

  test("Antigravity: shows both groups, and asks again when a window ends", async () => {
    const at = Math.floor(Date.now() / 1000);
    const groups = (left: number, reset: number) => [
      { name: "Gemini", buckets: [
        { id: "gemini-5h", window: "5h", remaining_fraction: left, reset_time: new Date(reset * 1000).toISOString() },
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.72, reset_time: new Date((at + 80 * HOUR) * 1000).toISOString() },
      ] },
      { name: "Claude & GPT", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: new Date((at + 70 * HOUR) * 1000).toISOString() }] },
    ];
    set("agy", { asked: groups(0.35, at + 10) });
    // Reads again, as a refresh by hand would, but without its waiting time.
    await session.allowUsage(machine().id, ["agy"], false);
    await until("nothing to show", () => shown("Antigravity") === "" && waiting().includes("agy"));
    await session.allowUsage(machine().id, ["agy"]);
    expect(waiting()).toEqual([]);
    await until("the first numbers", () => shown("Antigravity").startsWith("Gemini 模型 five_hour 35%, Gemini 模型 weekly 72%"));
    expect(shown("Antigravity")).toContain("weekly 40%");
    expect([limitsTab("Antigravity").split(", ").length, modelMenu("agy")]).toEqual([3, 35]);
    expect([cached(), failures()]).toEqual([[false, false, false], []]);
    await session.refreshUsage();

    // The network fails. The sign-in is not in doubt, and what is left of the last reading is marked.
    set("agy", { asked: null, says: "dial tcp: lookup example.test: no such host" });
    await until("the failed reading", () => agy().quotaError?.reason === "network", 30_000);
    expect([agy().login, shown("Antigravity"), cached()]).toEqual(["logged_in", "Gemini 模型 weekly 72%, Claude & GPT 模型 weekly 40%", [true, true]]);
    expect(agy().quotaError!.retryAt).toBeGreaterThan(Date.now());
    expect(failures()).toEqual([{ text: expect.stringMatching(/刚刚已刷新，.+ 后可再试。$/), cached: true }]);

    set("agy", { asked: groups(0.98, at + 5 * HOUR) });
    await until("the next window", () => shown("Antigravity").startsWith("Gemini 模型 five_hour 98%"), 60_000);
    expect([agy().quotaError, cached(), failures()]).toEqual([undefined, [false, false, false], []]);
  }, 120_000);

  test("Antigravity: a proven sign-out shows at once and hides the numbers, until the next sign-in", async () => {
    const before = shown("Antigravity");
    expect(before).toContain("five_hour 98%");

    // A turn finds out that the sign-in is gone.
    const send = async () => {
      const thread = await session.createThread({
        machineId: machine().id, runtimeId: "agy", permissionMode: "approval_required", workspaceMode: "scratch", title: "登录", text: "你好",
      });
      await until("the turn to end", () => session.thread(thread)?.summary.running === false && session.thread(thread)!.items.length > 1);
    };
    set("agy", { signedOut: "prompt" });
    await send();
    await until("the sign-out", () => agy().login === "logged_out", 5_000);
    // A session still opens, which proves nothing.
    await session.refreshUsage().catch(() => {});
    await session.refreshMachines();
    expect([shown("Antigravity"), limitsTab("Antigravity"), agy().quotaError]).toEqual(["", "", undefined]);
    expect(failures()).toEqual([{ text: expect.stringContaining("未登录"), cached: false }]);

    set("agy", { signedOut: "session" });
    await session.refreshUsage().catch(() => {});
    expect([agy().login, shown("Antigravity")]).toEqual(["logged_out", ""]);

    // The person signs in again.
    set("agy", { signedOut: null });
    await session.refreshUsage().catch(() => {});
    await until("the sign-in", () => agy().login === "logged_in" && shown("Antigravity") === before);
    expect(failures()).toEqual([]);

    // With no quota to read, a turn can still be tried, and proves the next sign-in.
    set("agy", { signedOut: "prompt" });
    await send();
    await until("the second sign-out", () => agy().login === "logged_out", 5_000);
    set("agy", { signedOut: null, asked: null });
    await send();
    await until("the second sign-in", () => agy().login === "logged_in", 5_000);

    // A reading that takes too long can be a CLI that waits for a sign-in.
    set("agy", { signedOut: "session", says: "context deadline exceeded" });
    await until("the sign-out behind the timeout", () => agy().login === "logged_out", 60_000);
  }, 150_000);

  test("keeps the numbers over a restart", async () => {
    const before = shown("Claude Code");
    for (const agent of ["codex", "claude", "agy"] as const) set(agent, { asked: null });
    daemon?.kill();
    await daemon?.exited;
    await until("the machine to be offline", () => !machine().online);
    await start();
    await until("the saved numbers", () => shown("Claude Code") === before && shown("Codex") === "five_hour 97%");
  }, 60_000);

  test("an agent without a quota, and one that is asked too often, did not fail", async () => {
    const errors = () => ["codex", "claude"].map(id => machine().runtimes.find(rt => rt.id === id)!.quotaError?.reason);
    await until("the failures", () => errors().every(reason => reason === "failed"));
    const reset = Math.floor(Date.now() / 1000) + HOUR;
    const claude = { five_hour: { utilization: 10, resets_at: new Date(reset * 1000).toISOString() } };
    set("codex", { asked: { rateLimits: { limitId: "codex", primary: codexWindow(10, 300, reset), secondary: null } } });
    set("claude", { asked: claude });
    await session.refreshUsage();
    await until("no failures", () => errors().every(reason => !reason));

    set("codex", { asked: "no account" });
    set("claude", { asked: "rate limited" });
    set("agy", { signedOut: null, asked: null, says: "" });
    // Antigravity did fail. The second refresh begins with an inventory that shows what came of the first.
    await expect(session.refreshUsage()).rejects.toMatchObject({ code: "unavailable" });
    await session.refreshUsage().catch(() => {});
    await until("the failure of Antigravity", () => agy().quotaError?.reason === "failed");
    expect(errors()).toEqual([undefined, undefined]);
  }, 60_000);
});
