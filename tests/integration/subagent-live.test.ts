// Opt-in end to end (BOSUN_LIVE_CLAUDE=1): a real claude-haiku-5-5 run with two parallel subagents, its
// records read by the client's projection. Checks what the user sees: one card per subagent (finished,
// timed), the subagents' own work and approvals tagged and kept out of the thread's rows, the thread
// still waiting on a subagent's approval while it is pending, and the parent's reply untouched.
// Prints only counts.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; // no Bun-native mkdtemp for directories
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import { openClaudeAdapter } from "../../apps/bosund/src/adapters/claude/adapter.ts";
import { discoverRuntimes } from "../../apps/bosund/src/runtimes.ts";
import { isSubagentRecord, summarize, timelineItem } from "../../apps/client/src/data/record-view.ts";

const LIVE = process.env.BOSUN_LIVE_CLAUDE === "1";
const PROMPT = "用子代理并行做两件事：一个检查 README 有没有错别字，一个统计项目里所有 .ts 文件的函数数量，最后汇总结果";

test.skipIf(!LIVE)("live: two parallel subagents read as cards, with their work and approvals inside them", async () => {
  const claude = (await discoverRuntimes()).find((r) => r.id === "claude");
  if (!claude?.installed || !claude.path) throw new Error("Claude Code is not installed");
  const cwd = mkdtempSync(join(tmpdir(), "bosun-live-subagent-"));
  writeFileSync(join(cwd, "README.md"), "# Demo\n\nThis projct has a recieve helper and a few utilites.\n");
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src/a.ts"), "export function one() { return 1 }\nexport const two = () => 2;\n");
  writeFileSync(join(cwd, "src/b.ts"), "function three() {}\nexport function four() {}\n");
  const records: RecordBody[] = [];
  const adapter = await openClaudeAdapter({
    thread: "thr_live_subagent", cwd, model: "claude-haiku-5-5", runtimeGen: `gen_${Date.now()}`, executable: claude.path,
    tools: ["Agent", "Task", "Read", "Grep", "Glob", "Bash"],
    sink: { record: (b) => records.push(structuredClone(b)), frame: () => {} },
  });
  const latest = () => {
    const rows = new Map<string, RecordBody>();
    for (const b of records) rows.set(b.item, b);
    return [...rows.values()];
  };
  try {
    const started = await adapter.startRun({
      run: "run_1", trigger: "user", delivery: "new",
      message: { item: "itm_u1", text: PROMPT, origin: "user", from: "dev_live_test" },
    });
    if (!started.ok) throw new Error(started.code);
    const decided = new Set<string>();
    let waitedOnSubagent = false;
    const deadline = Date.now() + 240_000;
    while (adapter.activeRunId === "run_1" && Date.now() < deadline) {
      for (const b of latest()) {
        if (b.kind !== "approval_request" || b.status !== "waiting" || decided.has(b.item)) continue;
        decided.add(b.item);
        // While a subagent's approval waits, the thread itself must read as waiting for it.
        if (b.data.subagent !== undefined) {
          const summary = summarize("thr_live_subagent", "dev_live", latest());
          waitedOnSubagent ||= summary.waiting.includes("approval") && summary.badge === "waiting_approval";
        }
        const res = await adapter.resolveApproval({
          request: b.data.request as string, decision: "approve_once", bind: b.data.bind as string, scope: "once", by: "dev_live_test",
        });
        expect(res).toEqual({ ok: true });
      }
      await Bun.sleep(50);
    }
    expect(adapter.activeRunId).toBeNull();

    const rows = latest();
    const subagents = rows.filter((b) => b.kind === "subagent");
    expect(subagents.length).toBeGreaterThanOrEqual(2);
    for (const sub of subagents) {
      expect(sub.status).toBe("completed");
      const card = timelineItem(sub);
      expect(card).toMatchObject({ kind: "subagent", state: "done" });
      expect(typeof sub.data.startedAt).toBe("number");
      expect(sub.data.endedAt as number).toBeGreaterThanOrEqual(sub.data.startedAt as number);
      expect(typeof sub.data.prompt).toBe("string");
      expect(isSubagentRecord(sub)).toBe(false);
    }
    // Their own work: tagged, projected with the tag, and never a row of the thread.
    const inner = rows.filter(isSubagentRecord);
    expect(inner.length).toBeGreaterThanOrEqual(subagents.length);
    const ids = new Set(subagents.map((s) => s.item));
    for (const b of inner) {
      expect(ids.has(b.data.subagent as string)).toBe(true);
      const item = timelineItem(b);
      if (item) expect(item.subagent).toBe(b.data.subagent as string);
    }
    for (const sub of subagents) expect(inner.some((b) => b.data.subagent === sub.item)).toBe(true);
    const approvals = rows.filter((b) => b.kind === "approval_request");
    const loose = approvals.filter((b) => !isSubagentRecord(b));
    // Only the parent's own approvals (the `Agent` calls) stay loose.
    expect(loose.every((b) => b.data.tool === "Agent")).toBe(true);
    expect(approvals.length - loose.length).toBeGreaterThanOrEqual(1);
    // The thread's rows: the cards and the parent's reply, nothing of the subagents' own transcript.
    const threadRows = rows.map((b) => (isSubagentRecord(b) ? undefined : timelineItem(b))).filter((i) => i !== undefined);
    expect(threadRows.filter((i) => i.kind === "subagent")).toHaveLength(subagents.length);
    expect(threadRows.some((i) => i.kind === "assistant" && i.md.length > 0)).toBe(true);
    // Counts and previews come from the parent only.
    const summary = summarize("thr_live_subagent", "dev_live", rows);
    expect(summary.messageCount).toBe(rows.filter((b) => !isSubagentRecord(b) && (b.kind === "user_message" || b.kind === "assistant_message")).length);
    console.log(JSON.stringify({
      subagents: subagents.length, inner: inner.length, approvals: approvals.length, taggedApprovals: approvals.length - loose.length,
      threadRows: threadRows.length, waitedOnSubagent,
    }));
    expect(waitedOnSubagent).toBe(true);
  } finally {
    await adapter.close?.();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 280_000);
