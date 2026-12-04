// Demo thread of two native subagents running in parallel (Desktop-Subtask-States card anatomy,
// Desktop-Split on the right): one waits on an approval of its own, one is done. Their own records carry
// `subagent`, so the thread shows two cards and the panel shows each transcript.
// Enabled with `new FakeDataSource({ subagents: true })`; the standard demo has no such thread.
import type { SeedSummary } from "./fixtures";
import type { SubagentItem, TimelineItem } from "./types";

export const SUBAGENT_THREAD_ID = "t-subagents";
export const SIGN_AGENT = "sa-sign";
export const RETRY_AGENT = "sa-retry";

const MIN = 60_000;
/** The parent run that started both subagents: siblings of one run are one group row in the thread. */
export const SUBAGENT_RUN = "run-sub-1";

export function subagentSummary(now: number): SeedSummary {
  return {
    id: SUBAGENT_THREAD_ID,
    title: "并行排查回调失败",
    location: { machineId: "mac-mini", runtime: "Claude Code", project: "pay-gateway", path: "~/work/pay-gateway", model: "Opus", branch: "main", mode: "需审批" },
    updatedAt: now - MIN,
    badge: "waiting_approval",
    messageCount: 4,
  };
}

const tool = (id: string, subagent: string, summary: string, after: string, code?: string): TimelineItem => ({
  kind: "worklog", id, toolCall: true, summary: code ?? summary, steps: [], subagent,
  call: { id, status: "ok", kind: code ? "shell" : "mcp", summary: code ? "运行 " : summary, ...(code && { code }), ...(after && { after }), duration: "" },
});

export function subagentTimeline(): TimelineItem[] {
  const now = Date.now();
  const sign: SubagentItem = {
    kind: "subagent", id: SIGN_AGENT, state: "running", title: "查签名校验",
    body: "运行 `pytest tests/test_sign.py -x`",
    prompt: "只读 src/pay_core/sign.py 和 tests/test_sign.py：找出带中文商品名的回调为什么签名不一致，不要改文件。",
    startedAt: now - 134_000, run: SUBAGENT_RUN,
  };
  const retry: SubagentItem = {
    kind: "subagent", id: RETRY_AGENT, state: "done", title: "查重试队列",
    body: "重试队列没有积压，最近 24 小时深度为 0。500 只出现在带中文商品名的回调上，和重试无关。",
    prompt: "检查回调重试队列最近 24 小时有没有积压或重复投递，只读。",
    startedAt: now - 7 * MIN, endedAt: now - 7 * MIN + 141_000, run: SUBAGENT_RUN,
  };
  return [
    { kind: "user", id: "sub-u1", md: "回调偶发 500，分头查：一个看签名校验，一个看重试队列。", meta: "来自这台 Mac · 10:02" },
    { kind: "assistant", id: "sub-a1", md: "我开两个子智能体并行排查，结果回来后一起汇总。", streaming: false },
    sign,
    { kind: "assistant", id: "sub-sign-a1", md: "先看 `verify_signature()` 怎么算 HMAC，再跑签名测试。", streaming: false, subagent: SIGN_AGENT },
    tool("sub-sign-c1", SIGN_AGENT, "", "", "grep -rn verify_signature src/"),
    tool("sub-sign-t1", SIGN_AGENT, "berth.logs", " · service: pay-gateway"),
    { kind: "approval", id: "sub-sign-ap1", who: "Claude Code · Mac mini", cwd: "~/work/pay-gateway",
      command: "pytest tests/test_sign.py -x", reason: "运行签名相关的测试", state: "pending", subagent: SIGN_AGENT },
    { kind: "question", id: "sub-sign-q1", machine: "Mac mini", runtime: "Claude Code", subagent: SIGN_AGENT, state: "waiting",
      questions: [{ id: "q1", header: "范围", prompt: "要不要把 tests/ 下的相关测试一起跑？", multiSelect: false, allowOther: false,
        options: [{ label: "只跑签名测试", recommended: true }, { label: "跑全部测试" }] }] },
    retry,
    { kind: "assistant", id: "sub-retry-a1", md: "先看队列深度和最近的投递记录。", streaming: false, subagent: RETRY_AGENT },
    tool("sub-retry-c1", RETRY_AGENT, "", "", "redis-cli llen callback:retry"),
    { kind: "approval", id: "sub-retry-ap1", who: "Claude Code · Mac mini", cwd: "~/work/pay-gateway",
      command: "redis-cli llen callback:retry", reason: "读取队列长度", state: "approved",
      resolution: "已由这台 Mac 批准一次 · 10:06", subagent: RETRY_AGENT },
    tool("sub-retry-t1", RETRY_AGENT, "berth.logs", " · service: callback-worker"),
    { kind: "assistant", id: "sub-retry-a2", md: "队列深度 0，最近 24 小时没有积压和重复投递。", streaming: false, subagent: RETRY_AGENT },
  ];
}
