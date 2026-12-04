// Opt-in smoke test against the real Claude Code CLI and model (BOSUN_LIVE_CLAUDE=1).
// Uses claude-haiku-5-5 in a fresh temp directory with user, project and local settings. Prints only statuses,
// counts and timings; never prompts, model output, paths or account details.
import { expect, test } from "bun:test";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"; // no Bun-native mkdtemp or mkdir for directories
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import { userHome } from "../../config.ts";
import { discoverRuntimes } from "../../runtimes.ts";
import type { DeltaFrame, UserInput } from "../types.ts";
import { planHash } from "../bind.ts";
import { openClaudeAdapter } from "./adapter.ts";
import { physicalPath } from "./map.ts";

const LIVE = process.env.BOSUN_LIVE_CLAUDE === "1";
const MODEL = "claude-haiku-5-5";

const user = (item: string, text: string): UserInput => ({ item, text, origin: "user", from: "dev_live_test" });

test.skipIf(!LIVE)(
  "live: stream, approval, resume, steer, interrupt and question with claude-haiku-5-5",
  async () => {
    const claude = (await discoverRuntimes()).find((r) => r.id === "claude");
    if (!claude?.installed || !claude.path) throw new Error("Claude Code is not installed");
    const cwd = mkdtempSync(join(tmpdir(), "bosun-live-claude-"));
    const records: RecordBody[] = [];
    const frames: DeltaFrame[] = [];
    const adapter = await openClaudeAdapter({
      thread: "thr_live",
      cwd,
      model: MODEL,
      runtimeGen: `gen_${Date.now()}`,
      executable: claude.path,
      tools: ["Bash", "AskUserQuestion"],
      sink: { record: (b) => records.push(structuredClone(b)), frame: (f) => frames.push(f) },
    });
    const kinds = (run: string) => records.filter((b) => b.run === run);
    const last = (item: string) => records.findLast((b) => b.item === item)!;
    const summary: Record<string, unknown> = {};

    try {
      // 1. Streaming + approval bound to the exact command, approved like a signed client decision.
      const r1 = await adapter.startRun({
        run: "run_1",
        trigger: "user",
        delivery: "new",
        message: user("itm_u1", "Use the Bash tool to run exactly: touch marker.txt  Then reply DONE."),
      });
      if (!r1.ok) throw new Error(r1.code);
      const deadline = Date.now() + 60_000;
      let approved = false;
      while (!approved && adapter.activeRunId === "run_1" && Date.now() < deadline) {
        const pending = records.find((b) => b.kind === "approval_request" && last(b.item).status === "waiting");
        if (pending) {
          const action = pending.data.action as { command?: { shell?: string } };
          const exact = action.command?.shell?.trim() === "touch marker.txt";
          const res = await adapter.resolveApproval({
            request: pending.data.request as string,
            decision: exact ? "approve_once" : "decline",
            bind: pending.data.bind as string,
            scope: "once",
            by: "dev_live_test",
          });
          expect(res).toEqual({ ok: true });
          approved = exact;
        }
        await Bun.sleep(50);
      }
      const o1 = await r1.done;
      const markerExists = await Bun.file(join(cwd, "marker.txt")).exists();
      const answer1 = kinds("run_1").filter((b) => b.kind === "assistant_message" && b.status === "completed");
      summary.run1 = {
        status: o1.status,
        approved,
        markerExists,
        textFrames: frames.filter((f) => f.part === "text").length,
        assistantMessages: answer1.length,
        framesMatchRecord: answer1.some((a) => frames.some((f) => f.item === a.item)),
        command: records.findLast((b) => b.kind === "command")?.status ?? null,
        usage: records.some((b) => b.item === "use_run_1"),
      };
      expect(o1.status).toBe("completed");
      expect(approved).toBe(true);
      expect(markerExists).toBe(true);

      // 2. Resume: a new query() process continues the same session.
      const r2 = await adapter.startRun({
        run: "run_2",
        trigger: "user",
        delivery: "new",
        message: user("itm_u2", "What was the name of the file you just created? Reply with the file name only."),
      });
      if (!r2.ok) throw new Error(r2.code);
      const o2 = await r2.done;
      const text2 = kinds("run_2").filter((b) => b.kind === "assistant_message").map((b) => String(b.data.text)).join("");
      summary.run2 = { status: o2.status, remembered: text2.includes("marker.txt"), sameSession: last("run_2").native?.thread === last("run_1").native?.thread };
      expect(text2).toContain("marker.txt");

      // 3. Steer with priority "now" while the reply streams.
      const marker = `STEER-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
      const r3 = await adapter.startRun({ run: "run_3", trigger: "user", delivery: "new", message: user("itm_u3", "Count from 1 to 200, one number per line. No tools.") });
      if (!r3.ok) throw new Error(r3.code);
      const before3 = frames.length;
      while (frames.length === before3) await Bun.sleep(20);
      const stale = await adapter.steer({ expectedRun: "run_2", message: user("itm_s0", "ignored") });
      const steered = await adapter.steer({ expectedRun: "run_3", message: user("itm_s1", `Stop counting now. Reply with exactly ${marker} and nothing else.`) });
      const o3 = await r3.done;
      const text3 = kinds("run_3").filter((b) => b.kind === "assistant_message").map((b) => String(b.data.text)).join("\n");
      summary.run3 = { status: o3.status, stale: stale.ok ? "accepted" : stale.code, steered: steered.ok, markerSeen: text3.includes(marker), reached200: /\b200\b/.test(text3) };
      expect(steered).toEqual({ ok: true });
      expect(stale).toEqual({ ok: false, code: "stale_run" });
      expect(text3).toContain(marker);

      // 4. Interrupt once the reply streams; must end as interrupted within 10 s.
      const r4 = await adapter.startRun({ run: "run_4", trigger: "user", delivery: "new", message: user("itm_u4", "Write a 1500-word essay about lighthouses. No tools.") });
      if (!r4.ok) throw new Error(r4.code);
      const before4 = frames.length;
      while (frames.length === before4) await Bun.sleep(20);
      const sentAt = performance.now();
      const ack = await adapter.interrupt({ run: "run_4" });
      const ackMs = Math.round(performance.now() - sentAt);
      const o4 = await r4.done;
      const stopMs = Math.round(performance.now() - sentAt);
      summary.run4 = { status: o4.status, ack: ack.ok, ackMs, stopMs, forced: last("run_4").data.forced === true, partialKept: kinds("run_4").some((b) => b.kind === "assistant_message" && b.status === "interrupted") };
      expect(o4.status).toBe("interrupted");
      expect(stopMs).toBeLessThan(10_000);

      // 5. AskUserQuestion → question item → verified answer reaches the model.
      const r5 = await adapter.startRun({
        run: "run_5",
        trigger: "user",
        delivery: "new",
        message: user("itm_u5", "Use the AskUserQuestion tool to ask me one question: which color I prefer, with options red and blue. Then reply with my answer only."),
      });
      if (!r5.ok) throw new Error(r5.code);
      const qDeadline = Date.now() + 60_000;
      let answered: boolean | string = false;
      while (!answered && adapter.activeRunId === "run_5" && Date.now() < qDeadline) {
        const q = records.find((b) => b.kind === "question" && last(b.item).status === "waiting");
        if (q) {
          const questions = q.data.questions as { id: string; options: { label: string }[] }[];
          const answer = Object.fromEntries(
            questions.map((qq) => [qq.id, { selected: [qq.options.find((o) => /blue/i.test(o.label))?.label ?? qq.options[0]!.label], other: null, note: null }]),
          );
          const res = await adapter.answer({ item: q.item, request: q.data.request as string, bind: q.data.bind as string, answer, origin: "user", by: "dev_live_test" });
          answered = res.ok ? true : res.code;
        }
        await Bun.sleep(50);
      }
      const o5 = await r5.done;
      const text5 = kinds("run_5").filter((b) => b.kind === "assistant_message").map((b) => String(b.data.text)).join("\n");
      summary.run5 = { status: o5.status, questionSeen: records.some((b) => b.kind === "question"), answered, replyHasBlue: /blue/i.test(text5) };
      expect(answered).toBe(true);
      expect(text5).toMatch(/blue/i);
    } finally {
      await adapter.close();
      rmSync(cwd, { recursive: true, force: true });
      console.log(JSON.stringify(summary, null, 2));
    }
  },
  360_000,
);

async function sawEmptyExitInput(path: string, session: string, toolUseID: string): Promise<boolean> {
  // The installed CLI records the original tool arguments alongside its
  // enriched permission payload. Read only this smoke test's transcript.
  const file = Bun.file(path);
  const tail = await file.slice(Math.max(0, file.size - 1024 * 1024)).text();
  return tail.split("\n").some(line => {
    try {
      const row = JSON.parse(line);
      return row.type === "api-request-blob" && row.sessionId === session && Array.isArray(row.message?.content) &&
        row.message.content.some((block: { id: string; name: string; type: string; input?: object }) =>
          block.type === "tool_use" && block.id === toolUseID && block.name === "ExitPlanMode" &&
          block.input && Object.keys(block.input).length === 0);
    } catch { return false; }
  });
}

test.skipIf(!LIVE)("live: empty ExitPlanMode reads and binds the native plan file", async () => {
  const claude = (await discoverRuntimes()).find(runtime => runtime.id === "claude");
  if (!claude?.installed || !claude.path) throw new Error("Claude Code is not installed");
  const cwd = mkdtempSync(join(tmpdir(), "bosun-live-claude-plan-"));
  const root = join(userHome(), ".claude", "plans");
  const marker = `BOSUN-PLAN-${crypto.randomUUID()}`;
  const records: RecordBody[] = [];
  let writtenPath: string | undefined;
  let exit: { transcript: string; session: string; toolUseID: string } | undefined;
  const adapter = await openClaudeAdapter({
    thread: "thr_live_plan", cwd, model: MODEL, runtimeGen: `gen_plan_${Date.now()}`,
    executable: claude.path, permissionMode: "plan", mode: "approval_required",
    tools: ["Write", "ExitPlanMode"],
    sink: { record: body => records.push(structuredClone(body)), frame: () => {} },
    query({ prompt, options }) {
      const guard = options.hooks!.PreToolUse![0]!;
      return sdkQuery({ prompt, options: { ...options, hooks: { PreToolUse: [{ ...guard, hooks: [
        (input, id, context) => {
          if (input.hook_event_name === "PreToolUse" && input.tool_name === "ExitPlanMode" && !input.agent_id) {
            exit = { transcript: input.transcript_path, session: input.session_id, toolUseID: input.tool_use_id };
          }
          return guard.hooks[0]!(input, id, context);
        },
      ] }] } } });
    },
  });
  try {
    const run = await adapter.startRun({
      run: "run_plan", trigger: "user", delivery: "new",
      message: user("itm_plan", `Use Write to put a short, two-step Markdown plan for creating hello.txt in your assigned plan file. Include the exact marker ${marker} in the plan. Then immediately call ExitPlanMode with an empty object ({}). Do not read or write anything else and do not implement the plan. After the review, stop.`),
    });
    if (!run.ok) throw new Error(run.code);
    const deadline = Date.now() + 60_000;
    let review: RecordBody | undefined;
    while (!review && adapter.activeRunId && Date.now() < deadline) {
      for (const pending of records.filter(body => body.kind === "approval_request" && body.status === "waiting")) {
        if (records.findLast(body => body.item === pending.item)?.status !== "waiting") continue;
        const changes = pending.data.changes as { path: string; diff: string; kind: string }[] | undefined;
        const change = changes?.length === 1 ? changes[0] : undefined;
        const allowedWrite = pending.data.tool === "Write" && !writtenPath && change?.kind === "add" &&
          dirname(change.path) === root && /^[a-z0-9][a-z0-9-]*\.md$/i.test(basename(change.path)) &&
          physicalPath(change.path) === join(physicalPath(root) ?? root, basename(change.path)) &&
          change.diff.includes(marker) && !(await Bun.file(change.path).exists());
        if (allowedWrite) writtenPath = change.path;
        const decision = await adapter.resolveApproval({
          request: pending.data.request as string, bind: pending.data.bind as string, scope: "once", by: "dev_live_test",
          decision: allowedWrite || pending.data.tool === "ToolSearch" ? "approve_once" : "decline",
        });
        expect(decision.ok).toBe(true);
      }
      review = records.find(body => body.kind === "plan_review" && body.status === "waiting");
      if (!review) await Bun.sleep(50);
    }
    if (!review || !writtenPath || !exit) {
      const codes = records.filter(body => body.kind === "notice").map(body => body.data.code);
      throw new Error(`Native plan review did not arrive (write approved=${Boolean(writtenPath)}, exit hook=${Boolean(exit)}, notices=${codes.join(",")}).`);
    }
    const markdown = await Bun.file(writtenPath).text();
    expect(markdown.includes(marker)).toBe(true);
    expect(review.data.markdown === markdown).toBe(true);
    expect(review.data.planHash === planHash(markdown)).toBe(true);
    expect(JSON.stringify(review).includes(writtenPath)).toBe(false);
    const approved = await adapter.resolveApproval({
      request: review.data.request as string, bind: review.data.bind as string, scope: "once", by: "dev_live_test",
      decision: "approve_once", mode: "read_only", planHash: review.data.planHash as string,
    });
    expect(approved.ok).toBe(true);
    while (adapter.activeRunId && Date.now() < deadline) await Bun.sleep(50);
    if (adapter.activeRunId) throw new Error("The native plan run did not finish after approval.");
    expect((await run.done).status).toBe("completed");
    const emptyInput = await sawEmptyExitInput(exit.transcript, exit.session, exit.toolUseID);
    expect(emptyInput).toBe(true);
    expect((await Bun.file(writtenPath).text()) === markdown).toBe(true);
    expect(records.findLast(body => body.item === review!.item)?.status).toBe("completed");
    console.log(JSON.stringify({ emptyExitPlanModeInput: emptyInput, planBytes: Buffer.byteLength(markdown), approvalApplied: true }));
  } finally {
    await adapter.close();
    if (writtenPath && physicalPath(writtenPath) === join(physicalPath(root) ?? root, basename(writtenPath)) &&
        await Bun.file(writtenPath).exists() && (await Bun.file(writtenPath).text()).includes(marker)) {
      rmSync(writtenPath);
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}, 75_000);

test.skipIf(!LIVE)("live: subagents keep their own transcript and approvals out of the parent timeline", async () => {
  const claude = (await discoverRuntimes()).find((r) => r.id === "claude");
  if (!claude?.installed || !claude.path) throw new Error("Claude Code is not installed");
  const cwd = mkdtempSync(join(tmpdir(), "bosun-live-subagent-"));
  await Bun.write(join(cwd, "README.md"), "# Demo\n\nThis projct has a recieve helper and a few utilites.\n");
  mkdirSync(join(cwd, "src"));
  await Bun.write(join(cwd, "src/a.ts"), "export function one() { return 1 }\nexport const two = () => 2;\n");
  await Bun.write(join(cwd, "src/b.ts"), "function three() {}\nexport function four() {}\n");
  const records: RecordBody[] = [];
  const adapter = await openClaudeAdapter({
    thread: "thr_live_sub", cwd, model: MODEL, runtimeGen: `gen_${Date.now()}`, executable: claude.path,
    tools: ["Agent", "Task", "Read", "Grep", "Glob", "Bash"],
    sink: { record: (b) => records.push(structuredClone(b)), frame: () => {} },
  });
  const last = (item: string) => records.findLast((b) => b.item === item)!;
  try {
    const run = await adapter.startRun({
      run: "run_1", trigger: "user", delivery: "new",
      message: user("itm_u1", "用子代理并行做两件事：一个检查 README 有没有错别字，一个统计项目里所有 .ts 文件的函数数量，最后汇总结果"),
    });
    if (!run.ok) throw new Error(run.code);
    const deadline = Date.now() + 240_000;
    const approved = new Set<string>();
    while (adapter.activeRunId === "run_1" && Date.now() < deadline) {
      for (const b of records) {
        if (b.kind !== "approval_request" || approved.has(b.item) || last(b.item).status !== "waiting") continue;
        approved.add(b.item);
        const res = await adapter.resolveApproval({
          request: b.data.request as string, bind: b.data.bind as string, scope: "once", decision: "approve_once", by: "dev_live_test",
        });
        expect(res).toEqual({ ok: true });
      }
      await Bun.sleep(50);
    }
    expect((await run.done).status).toBe("completed");
    const items = [...new Set(records.map((b) => b.item))].map(last);
    const subs = items.filter((b) => b.kind === "subagent");
    const tagged = items.filter((b) => typeof b.data.subagent === "string");
    const approvals = items.filter((b) => b.kind === "approval_request");
    const innerApprovals = approvals.filter((b) => typeof b.data.subagent === "string");
    const parentApprovals = approvals.filter((b) => b.data.subagent === undefined);
    const reply = items.findLast((b) => b.kind === "assistant_message" && b.data.subagent === undefined);
    // Counts only: never prompts, model output or paths.
    console.log(JSON.stringify({
      subagents: subs.length,
      subagentStatus: subs.map((b) => b.status),
      taggedPerSubagent: subs.map((s) => tagged.filter((b) => b.data.subagent === s.item).length),
      taggedKinds: Object.fromEntries([...new Set(tagged.map((b) => b.kind))].map((k) => [k, tagged.filter((b) => b.kind === k).length])),
      approvals: approvals.length, innerApprovals: innerApprovals.length,
      parentApprovalTools: parentApprovals.map((b) => b.data.tool),
      parentReply: reply !== undefined,
    }));
    expect(subs.length).toBeGreaterThanOrEqual(2);
    for (const s of subs) {
      expect(s.status).toBe("completed");
      expect(typeof s.data.startedAt).toBe("number");
      expect(typeof s.data.endedAt).toBe("number");
      expect(s.data.startedAt as number).toBeLessThan(s.data.endedAt as number);
      expect(typeof s.data.prompt).toBe("string");
      expect(tagged.filter((b) => b.data.subagent === s.item).length).toBeGreaterThanOrEqual(1);
    }
    expect(reply).toBeDefined();
    // Subagents' own tool calls are tagged approvals; the parent's Agent calls are not, and the subagents'
    // approvals never show up a second time without the tag.
    expect(innerApprovals.length).toBeGreaterThanOrEqual(1);
    expect(parentApprovals.some((b) => b.data.tool === "Agent" || b.data.tool === "Task")).toBe(true);
    const actionOf = (b: RecordBody) => JSON.stringify([b.data.tool, b.data.action]);
    const innerActions = new Set(innerApprovals.map(actionOf));
    expect(parentApprovals.filter((b) => innerActions.has(actionOf(b)))).toHaveLength(0);
    const ids = new Set(subs.map((b) => b.item));
    expect(tagged.every((b) => ids.has(b.data.subagent as string))).toBe(true);
  } finally {
    await adapter.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 270_000);
