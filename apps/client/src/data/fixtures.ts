// Demo machines, threads and timelines for the fake data source.
// Names and content are made up; nothing here comes from a real session.
import type { ImportedThreadHeader, NativeImportSource, T3ImportReport, T3ThreadHeader } from "./t3";
import type { CodeSpan, Machine, PullRequest, Runtime, ThreadDetails, ThreadSummary, TimelineItem, TokenizedDiff } from "./types";

export const LONG_THREAD_ID = "t-long";
export const LONG_THREAD_SIZE = 5000;

export const machines: Machine[] = [
  { id: "mac-mini", name: "Mac mini", sshHost: "mac-mini.local", homeDirectory: "/Users/demo", os: "macOS", online: true, lastSeen: "刚刚", terminalInstance: "AAAAAAAAAAAAAAAAAAAAAA" },
  { id: "dev-vm", name: "dev-vm", sshHost: "dev-vm", homeDirectory: "/home/demo", os: "Linux", online: true, lastSeen: "刚刚" },
  { id: "mbp", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前" },
];

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** Seed summaries; the fake source derives `waiting` and `subtasks` from the timelines. */
export type SeedSummary = Omit<ThreadSummary, "waiting" | "subtasks">;

const T3_PROJECT = { id: "pay-gateway", title: "pay-gateway", path: "/Users/demo/work/pay-gateway" };
const T3_SESSION_CWD = "/Users/demo/work/pay-gateway/.worktrees/retry";

function t3Summary(
  id: string,
  title: string,
  updatedAt: number,
  messageCount: number,
  runtime: Runtime,
  nativeSessions: T3ThreadHeader["data"]["nativeSessions"],
): SeedSummary {
  const provider = runtime === "Codex" ? "codex" : "claude";
  const active = nativeSessions.find((session) => session.active);
  const cwd = active?.cwd ?? T3_PROJECT.path;
  const createdAt = updatedAt - DAY;
  return {
    id, title, updatedAt, messageCount, badge: null,
    location: { machineId: "mac-mini", runtime, project: T3_PROJECT.title, path: cwd, model: runtime === "Codex" ? "GPT-5" : "Opus", branch: "main", mode: "需审批" },
    imported: {
      item: "itm_thread", kind: "thread", ts: createdAt, status: "completed",
      ...(active ? { native: { provider: active.provider, thread: active.id } } : {}),
      data: {
        machine: "mac-mini", runtime: provider, model: runtime === "Codex" ? "gpt-5" : "opus",
        mode: "approval-required", title, cwd, project: T3_PROJECT, archived: false,
        importedFrom: { source: "t3", threadId: `original-${id}`, projectId: T3_PROJECT.id, createdAt, updatedAt },
        nativeSessions,
      },
    },
  };
}

const CORE_PROJECT = { id: "pay-core", title: "pay-core", path: "/home/demo/src/pay-core" };

/** A Claude Code or Codex session as the local history import publishes it (protocol §5, #306). */
function nativeSummary(
  id: string,
  title: string,
  source: NativeImportSource,
  machineId: string,
  project: typeof T3_PROJECT,
  sessionId: string,
  updatedAt: number,
  messageCount: number,
): SeedSummary {
  const createdAt = updatedAt - DAY;
  const runtime: Runtime = source === "codex" ? "Codex" : "Claude Code";
  const model = source === "codex" ? "GPT-5" : "Opus";
  const imported = {
    item: "itm_thread", kind: "thread", ts: createdAt, status: "completed",
    native: { provider: source, thread: sessionId },
    data: {
      machine: machineId, runtime: source, model: model.toLowerCase(), mode: "read_only", readOnly: true,
      title, cwd: project.path, group: { kind: "project", id: project.id }, project, archived: false,
      importedFrom: { source, sessionId, createdAt, updatedAt },
      nativeSessions: [{ provider: source, id: sessionId, cwd: project.path, active: true }],
    },
  } as unknown as ImportedThreadHeader;
  return {
    id, title, updatedAt, messageCount, badge: null,
    location: { machineId, runtime, project: project.title, path: project.path, model, branch: "main", mode: "需审批" },
    imported,
  };
}

export function t3Report(longThreadSize: number): T3ImportReport {
  const mapped = longThreadSize + 6;
  const total = mapped + 9;
  return {
    dryRun: false,
    schemaVersion: 102,
    projects: { total: 1, new: 1, changed: 0 },
    threads: { total: 4, new: 4, changed: 0, unchanged: 0, deletedSkipped: 1 },
    records: { appended: 4 + mapped, byKind: { thread: 4, user_message: Math.ceil(mapped / 2), assistant_message: Math.floor(mapped / 2) } },
    items: { total, mapped, skipped: { checkpoint: 6, link_request: 2 }, unknown: { example_item: 1 }, truncated: 0, coverage: Number(((mapped / total) * 100).toFixed(2)) },
    attachments: { referenced: 0, new: 0, found: 0, missing: 0, resolved: 0, unresolved: 0 },
    nativeSessions: { total: 6, withNativeId: 5 },
  };
}

export function threadSummaries(now: number): SeedSummary[] {
  return [
    {
      id: "t-pay",
      title: "支付回调偶发 500",
      location: { machineId: "mac-mini", runtime: "Claude Code", project: "pay-gateway", path: "~/work/pay-gateway", model: "Opus", branch: "main", mode: "需审批" },
      updatedAt: now - 4 * MIN,
      badge: "waiting_approval",
      messageCount: 7,
      // Two earlier agent sessions of this thread (the details card's 之前的智能体 2).
      relationshipHeader: { parent: undefined, imported: false, previous: [{ provider: "claude", id: "ses_demo_1", cwd: "/Users/demo/work/pay-gateway" }, { provider: "claude", id: "ses_demo_2", cwd: "/Users/demo/work/pay-gateway/.worktrees/retry" }] },
    },
    {
      id: "t-berth",
      title: "重构 berth worker 运行时",
      location: { machineId: "mac-mini", runtime: "Claude Code", project: "berth", path: "~/Desktop/project/berth", model: "Opus", branch: "worker-split", mode: "需审批" },
      updatedAt: now - 20 * MIN,
      badge: "running",
      messageCount: 5,
    },
    {
      id: "t-release",
      title: "berth 修复上线",
      location: { machineId: "mac-mini", runtime: "Claude Code", project: "berth", path: "~/Desktop/project/berth", model: "Opus", branch: "fix/agent-update", mode: "需审批" },
      updatedAt: now - 8 * MIN,
      badge: "waiting_approval",
      messageCount: 9,
    },
    {
      id: "t-deploy",
      title: "relay 部署到生产",
      location: { machineId: "mac-mini", runtime: "Claude Code", project: "berth", path: "~/Desktop/project/berth", model: "Opus", branch: "main", mode: "需审批" },
      updatedAt: now - 12 * MIN,
      badge: "waiting_approval",
      messageCount: 5,
    },
    {
      id: "t-dsh",
      title: "DSH 流式与审批复测",
      location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "~/src/bosun", model: "GPT-5", branch: "main", mode: "自动" },
      updatedAt: now - 30 * MIN,
      badge: "waiting_approval",
      messageCount: 10,
    },
    {
      id: "t-sync",
      title: "同步代码并查看工单",
      location: { machineId: "dev-vm", runtime: "Codex", project: "pay-core", path: "~/src/pay-core", model: "GPT-5", branch: "main", mode: "需审批" },
      updatedAt: now - 55 * MIN,
      badge: "new_result",
      badgeText: "1 条新结果",
      messageCount: 5,
    },
    {
      id: "t-sign",
      title: "签名测试补全",
      location: { machineId: "mac-mini", runtime: "Claude Code", project: "pay-gateway", path: "~/work/pay-gateway", model: "Opus", branch: "main", mode: "需审批" },
      updatedAt: now - 2 * DAY,
      badge: null,
      messageCount: 4,
    },
    {
      id: "t-web",
      title: "platform-web 依赖升级",
      location: { machineId: "mbp", runtime: "Codex", project: "platform-web", path: "~/work/platform-web", model: "GPT-5", branch: "deps", mode: "需审批" },
      updatedAt: now - 3 * DAY,
      badge: null,
      messageCount: 2,
    },
    t3Summary(LONG_THREAD_ID, "pay-gateway 历史（T3 导入）", now - 4 * DAY, LONG_THREAD_SIZE, "Claude Code", [
      { provider: "claude", id: "aaaaaaaa-0000-4000-8000-000000000001", cwd: T3_PROJECT.path, active: true },
    ]),
    t3Summary("t-imp-retry", "回调重试策略", now - 9 * DAY, 2, "Claude Code", [
      { provider: "codex", id: "aaaaaaaa-0000-4000-8000-000000000002", cwd: T3_PROJECT.path, active: false },
      { provider: "claude", id: "aaaaaaaa-0000-4000-8000-000000000003", cwd: T3_SESSION_CWD, active: true },
    ]),
    t3Summary("t-imp-refund", "退款对账脚本", now - 12 * DAY, 2, "Codex", [
      { provider: "claude", id: "aaaaaaaa-0000-4000-8000-000000000004", cwd: T3_PROJECT.path, active: false },
      { provider: "codex", id: "aaaaaaaa-0000-4000-8000-000000000005", cwd: T3_PROJECT.path, active: false },
    ]),
    t3Summary("t-imp-unbound", "回调日志归档", now - 13 * DAY, 2, "Codex", []),
    nativeSummary("t-imp-claude", "排查 webhook 超时", "claude", "mac-mini", T3_PROJECT, "bbbbbbbb-0000-4000-8000-000000000001", now - 6 * DAY, 2),
    nativeSummary("t-imp-codex", "补全对账单导出测试", "codex", "dev-vm", CORE_PROJECT, "cccccccc-0000-4000-8000-000000000001", now - 5 * DAY, 2),
  ];
}

// Berth's light highlight palette (web/src/styles.css --hl-*), as bosund would resolve it.
const hl = { keyword: "#9a3b8f", fn: "#0f7480", string: "#1d6bc0", punct: "#554f4c", variable: "#161616" };
const sp = (text: string, color?: string, emphasis?: boolean): CodeSpan => ({ text, color, emphasis });

/** The fix of plan §5 ④ as themed tokens (what BOS-511 computes in bosund). */
export const SIGN_DIFF: TokenizedDiff = {
  file: "src/pay_core/sign.py",
  header: "@@ -88,5 +88,7 @@",
  lines: [
    { type: "context", oldLine: 88, newLine: 88, spans: [sp("def ", hl.keyword), sp("verify_signature", hl.fn), sp("(request, secret):", hl.punct)] },
    { type: "context", oldLine: 89, newLine: 89, spans: [sp("    body = request.", hl.variable), sp("get_json", hl.fn), sp("()", hl.punct)] },
    { type: "del", oldLine: 90, spans: [sp("    raw = ", hl.variable), sp("json.", hl.variable, true), sp("dumps", hl.fn, true), sp("(body)", hl.punct, true)] },
    { type: "add", newLine: 90, spans: [sp("    raw = ", hl.variable), sp("request.", hl.variable, true), sp("get_data", hl.fn, true), sp("()", hl.punct, true)] },
    { type: "add", newLine: 91, spans: [sp("    ", hl.variable), sp("if ", hl.keyword), sp("raw ", hl.variable), sp("is None", hl.keyword), sp(": ", hl.punct), sp("raise ", hl.keyword), sp("BadRequest", hl.fn), sp("()", hl.punct)] },
    { type: "add", newLine: 92, spans: [sp("    sig = ", hl.variable), sp("hmac_sha256", hl.fn), sp("(secret, raw)", hl.punct)] },
    { type: "context", oldLine: 91, newLine: 93, text: '    log.debug("verified")' },
    { type: "context", oldLine: 92, newLine: 94, spans: [sp("    ", hl.variable), sp("return ", hl.keyword), sp("hmac.", hl.variable), sp("compare_digest", hl.fn), sp("(sig, header_sig)", hl.punct)] },
  ],
};

const callbackPr: PullRequest = {
  repo: "example/pay-gateway",
  number: 88,
  title: "Fix callback signature on raw body",
  state: "open",
  baseBranch: "main",
  headBranch: "fix/callback-signature",
  headSha: "88a433006e43e0c858cba84b0574cc81c1e626d0",
  checks: [
    { name: "Callback tests", state: "passed" },
    { name: "Typecheck", state: "passed" },
    { name: "Lint", state: "passed" },
  ],
  reviewDecision: "approved",
  reviews: [{ author: "callback-reviewer", state: "approved" }],
  files: [{
    file: "src/callback.ts",
    header: "@@ -13,2 +13,2 @@",
    lines: [
      { type: "del", oldLine: 13, spans: [{ text: "const body = JSON.stringify(await request.json());" }] },
      { type: "add", newLine: 13, spans: [{ text: "const body = await request.text();" }] },
      { type: "context", oldLine: 14, newLine: 14, spans: [{ text: "return verifySignature(body);" }] },
    ],
  }],
};

const payloadPr: PullRequest = {
  repo: callbackPr.repo,
  number: 85,
  title: "Log callback payload size",
  state: "open",
  baseBranch: "main",
  headBranch: "chore/callback-logging",
  headSha: "85c453006e43e0c858cba84b0574cc81c1e626d0",
  checks: [{ name: "Callback tests", state: "pending" }],
  reviewDecision: "required",
  reviews: [],
  files: [{
    file: "src/callback.ts",
    lines: [{ type: "add", newLine: 14, spans: [{ text: "log({ bytes: new TextEncoder().encode(body).length });" }] }],
  }],
};

export function timeline(threadId: string): TimelineItem[] {
  switch (threadId) {
    case "t-pay":
      return [
        {
          kind: "user",
          id: "pay-u1",
          md: "线上偶发 500，看下截图和日志，可能是回调签名那块。",
          attachments: [
            { name: "IMG_2231.png", size: "1.2 MB", previewId: "callback-image" },
            { name: "pay-callback.log", size: "380 KB", previewId: "callback-log" },
          ],
          meta: "来自 iPhone · 已加密送达 Mac mini · 10:02",
        },
        {
          kind: "assistant",
          id: "pay-a1",
          md: "截图里是 [POST /v2/callback](./src/callback.ts#L24) 返回 500。日志第 1,204 行有 `SignatureMismatch`，只出现在带中文商品名的请求上。签名校验在 pay-core，这台机器上没有，我让 dev-vm 上的 Codex 去查。 [HTTP 500 说明](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/500)",
          streaming: false,
        },
        {
          kind: "worklog",
          id: "pay-w1",
          summary: "工作记录 · 3 步（读取日志、grep、创建子任务）",
          steps: [
            { id: "s1", title: "读取 pay-callback.log", detail: "380 KB · 4,812 行" },
            { id: "s2", title: "grep SignatureMismatch", detail: "3 处：L1204、L1311、L1876" },
            { id: "s3", title: "创建子任务", detail: "dev-vm · Codex · ~/src/pay-core" },
          ],
        },
        {
          kind: "tools",
          id: "pay-t1",
          calls: [
            { id: "c1", status: "ok", summary: "读取 pay-callback.log · 380 KB", duration: "0.3s" },
            { id: "c2", status: "ok", summary: "搜索「SignatureMismatch」· 3 处", duration: "0.1s" },
          ],
        },
        {
          kind: "subtask",
          id: "pay-st1",
          target: "dev-vm · Codex · ~/src/pay-core",
          machineId: "dev-vm",
          title: "定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试",
          brief: "在 pay-core 复现带中文商品名的回调签名错误，定位 SignatureMismatch 的根因。给出最小修复 diff 并运行签名相关测试。",
          state: "waiting_approval",
          command: "pip install -e . && pytest tests/test_sign.py",
          body: "想执行命令",
          reason: "需要先安装当前包才能跑测试",
          elapsed: "运行 2:14",
        },
        {
          kind: "assistant",
          id: "pay-a2",
          md: "等 dev-vm 的结果回来之前，我先在本机跑一遍回调测试，看能不能复现。 [回调修复 PR](https://github.com/example/pay-gateway/pull/88)",
          streaming: false,
        },
        {
          kind: "approval",
          id: "pay-ap1",
          who: "Claude Code · Mac mini",
          cwd: "~/work/pay-gateway",
          command: "bun test test/callback.test.ts",
          reason: "在本机复现带中文商品名的回调请求",
          state: "pending",
        },
        { kind: "pull-request", id: "pay-pr88", ref: { repo: callbackPr.repo, number: callbackPr.number } },
      ];
    case "t-release":
      return [
        { kind: "user", id: "rel-u1", md: "berth 的 agent 自更新修好了吗？修好就装到 dashboard.example.test 上测一下。", meta: "来自 iPhone · 已加密送达 Mac mini · 15:02" },
        {
          kind: "question",
          id: "rel-q0",
          machine: "Mac mini",
          runtime: "Claude Code",
          questions: [
            {
              id: "q1",
              header: "分支",
              prompt: "修复提交到哪个分支？",
              multiSelect: false,
              allowOther: false,
              options: [{ label: "fix/agent-update", recommended: true }, { label: "直接提交到 main" }],
            },
          ],
          state: "answered",
          answer: { q1: { selected: ["fix/agent-update"], other: null } },
          resolution: "你在 iPhone 上选的 · 15:04",
          raw: '{"tool":"AskUserQuestion","questions":[{"header":"分支","question":"修复提交到哪个分支？","options":["fix/agent-update","直接提交到 main"]}]}',
        },
        {
          kind: "tools",
          id: "rel-t1",
          calls: [
            { id: "c1", status: "ok", summary: "读取 3 个文件 · sign.py、callback.py、test_sign.py", duration: "0.4s" },
            { id: "c2", status: "ok", summary: "搜索「SignatureMismatch」· 7 处", duration: "0.2s" },
            { id: "c3", status: "failed", summary: "运行 ", code: "curl -sf https://pay.example/health", after: " · 退出码 7", duration: "2.1s", output: "curl: (7) Failed to connect to pay.example port 443" },
            { id: "c4", status: "running", summary: "运行 ", code: "pytest tests/test_sign.py", duration: "12s" },
            { id: "c5", status: "ok", summary: "berth.list_services · 4 个服务", duration: "0.8s" },
          ],
        },
        {
          kind: "question",
          id: "rel-q1",
          machine: "Mac mini",
          runtime: "Claude Code",
          questions: [
            {
              id: "q1",
              header: "回滚",
              prompt: "装完测试失败的话怎么处理？",
              multiSelect: false,
              allowOther: false,
              options: [{ label: "自动回滚到上一版", recommended: true }, { label: "先保留现场，等我看" }],
            },
          ],
          state: "skipped",
          note: "10 分钟没有回答，Claude 按推荐项「自动回滚到上一版」继续了。之后可以在对话里改主意。",
        },
        { kind: "plan", id: "rel-p0", steps: [
          { text: "复现问题", status: "completed" },
          { text: "定位签名代码", status: "completed" },
          { text: "修改并跑测试", status: "running" },
          { text: "开 PR", status: "pending" },
        ] },
        {
          kind: "assistant",
          id: "rel-a1",
          md: "修复在 `fix/agent-update` 上，测试通过。装到测试面板前有几件事要你定一下。",
          streaming: false,
        },
        {
          kind: "question",
          id: "rel-q2",
          machine: "Mac mini",
          runtime: "Claude Code",
          questions: [
            {
              id: "install",
              header: "安装方式",
              prompt: "怎么把修复装到 dashboard.example.test 上测试？面板自更新只装签名发布的版本",
              multiSelect: false,
              allowOther: true,
              options: [
                { label: "发预发布 v0.2.2-rc.1", description: "推 tag，发布流程签名到 next.json；dashboard.example.test 开启预发布后正常升级，agent 自动跟随。", recommended: true },
                { label: "给我 SSH 手动装", description: "你提供各主机的 SSH，我本地构建后手动替换二进制（会提示未签名），不对外发布。" },
                { label: "先不装，等我安排", description: "只提交到分支并开 PR，不发布、不升级测试面板。" },
              ],
            },
            {
              id: "notify",
              header: "通知",
              prompt: "升级完成后要不要在群里发通知？",
              multiSelect: false,
              allowOther: false,
              options: [{ label: "发到 #deploy", recommended: true }, { label: "不用发" }],
            },
            {
              id: "rollback",
              header: "回滚",
              prompt: "预发布出问题时保留几个旧版本？",
              multiSelect: false,
              allowOther: true,
              options: [{ label: "1 个" }, { label: "3 个", recommended: true }],
            },
          ],
          state: "waiting",
          raw: '{"tool":"AskUserQuestion","questions":[…3 items…]}',
        },
        {
          kind: "plan_review",
          id: "rel-pr1",
          machine: "Mac mini",
          runtime: "Claude Code",
          title: "修复支付回调签名",
          steps: ["在 pay-core 读取原始请求体计算 HMAC", "补中文商品名的回归测试", "在 dev-vm 跑签名相关测试，结果回到这里", "开 PR，不合并"],
          modes: ["只读", "需审批", "自动"],
          currentMode: "需审批",
          state: "waiting",
        },
      ];
    case "t-deploy":
      return [
        { kind: "user", id: "dep-u1", md: "把 relay 的修复部署到生产，部署前先拉一下 PR 状态。", meta: "来自这台 Mac · 14:40" },
        { kind: "assistant", id: "dep-a1", md: "先改一处日志，再查 PR 和依赖，最后用 berth 部署。下面三步都需要你批准。", streaming: false },
        {
          kind: "approval",
          id: "dep-ap1",
          request: "apr_dep1",
          approvalBind: "bind_dep1",
          type: "file_change",
          who: "Codex · dev-vm",
          cwd: "~/src/pay-core",
          command: "修改 1 个文件",
          reason: "签名改用原始请求体",
          state: "pending",
          diff: {
            file: "src/pay_core/sign.py",
            lines: [
              { type: "del", oldLine: 90, spans: [{ text: "    raw = json.dumps(body)", color: "#161616" }] },
              { type: "add", newLine: 90, spans: [{ text: "    raw = request.get_data()", color: "#161616" }] },
              { type: "add", newLine: 91, spans: [{ text: "    if not raw: raise BadRequest()", color: "#161616" }] },
            ],
          },
          scopes: ["session"],
        },
        {
          kind: "approval",
          id: "dep-ap2",
          type: "network",
          who: "Claude Code · Mac mini",
          cwd: "~/Desktop/project/berth",
          command: "访问网络",
          reason: "拉取 PR 状态并检查依赖版本",
          state: "pending",
          hosts: ["api.github.com", "registry.npmjs.org"],
          scopes: ["session"],
        },
        {
          kind: "approval",
          id: "dep-ap3",
          request: "apr_dep3",
          approvalBind: "bind_dep3",
          type: "tool",
          who: "Claude Code · Mac mini",
          cwd: "~/Desktop/project/berth",
          command: "berth · deploy",
          reason: "部署 relay 修复",
          state: "pending",
          tool: {
            server: "berth",
            name: "deploy",
            scopeNote: "MCP 服务器 berth（Mac mini · 用户级）· 会改动线上服务",
            writes: true,
            args: [["服务", "relay"], ["分支", "main"], ["环境", "production"], ["策略", "recreate · 约 1 分钟不可用"]],
          },
          scopes: ["session", "machine", "server_readonly"],
          raw: '{"server":"berth","tool":"deploy","input":{"service":"relay","branch":"main","env":"production","strategy":"recreate"}}',
        },
        {
          kind: "approval",
          id: "dep-ap4",
          request: "apr_dep4",
          approvalBind: "bind_dep4",
          type: "tool",
          who: "Claude Code · Mac mini",
          cwd: "~/Desktop/project/berth",
          command: "berth · list_logs",
          reason: "部署前看一眼 relay 的最近日志",
          state: "pending",
          tool: {
            server: "berth",
            name: "list_logs",
            scopeNote: "MCP 服务器 berth（Mac mini · 用户级）· 只读",
            writes: false,
            args: [["服务", "relay"], ["范围", "最近 200 行"]],
          },
          scopes: ["session", "machine", "server_readonly"],
          toolInput: { service: "relay", tail: 200 },
          raw: '{"server":"berth","tool":"list_logs","input":{"service":"relay","tail":200}}',
        },
      ];
    case "t-dsh":
      return [
        { kind: "user", id: "dsh-u1", md: "用 Magpie 路由把 DSH 的流式输出和审批再测一遍。", meta: "来自这台 Mac · 14:58" },
        { kind: "notice", id: "dsh-n1", tone: "danger", icon: "alert", title: "Claude 用量已到上限", body: "账号 1 的每周额度用完，14:00 重置。这条消息没有发出。" },
        { kind: "notice", id: "dsh-n2", tone: "warning", icon: "alert", title: "dev-vm 上的 Codex 未登录", body: "需要在那台机器上运行 codex login。" },
        {
          kind: "secret",
          id: "dsh-s0",
          machine: "dev-vm",
          runtime: "Codex",
          label: "Magpie 路由 token",
          reason: "读取路由配置。",
          consumer: { kind: "http", host: "magpie.internal" },
          login: null,
          ttlHours: 24,
          state: "expired",
        },
        { kind: "notice", id: "dsh-n3", tone: "neutral", icon: "offline", title: "MacBook Pro 离线 · 最后在线 2 小时前", body: "消息已加密排队，它上线后自动发送。", action: { label: "取消排队", kind: "cancel_queue" } },
        { kind: "notice", id: "dsh-n4", tone: "neutral", icon: "stop", title: "已中断 · 你在 15:31 停止了这次运行", body: "已完成的修改保留在工作区。" },
        { kind: "notice", id: "dsh-n5", tone: "neutral", icon: "stop", title: "上下文已压缩", body: "之前 182 条消息被总结成 1 段摘要，原始记录仍可查看。" },
        { kind: "user", id: "dsh-u2", md: "继续，key 我来给。", meta: "来自 iPhone · 15:12" },
        { kind: "assistant", id: "dsh-a1", md: "两条 DSH 路由都卡在第一个分片之前，我需要一个可用的 DeepSeek key 才能继续。", streaming: false },
        {
          kind: "secret",
          id: "dsh-s1",
          machine: "dev-vm",
          runtime: "Codex",
          label: "DeepSeek API key",
          reason: "用 Magpie 路由联网测试 DSH 的流式输出和审批，会产生少量用量。",
          url: "https://platform.deepseek.com",
          consumer: { kind: "http", host: "api.deepseek.com" },
          login: null,
          ttlHours: 24,
          state: "waiting",
        },
        {
          kind: "secret",
          id: "dsh-s2",
          machine: "dev-vm",
          runtime: "Codex",
          label: "OpenAI API key",
          reason: "dev-vm 上的 Codex 未登录。可以只让 bosund 代为调用 api.openai.com，也可以交给 Codex 登录。",
          consumer: { kind: "http", host: "api.openai.com" },
          login: { runtime: "Codex" },
          ttlHours: 24,
          state: "waiting",
        },
        {
          kind: "secret",
          id: "dsh-s3",
          machine: "dev-vm",
          runtime: "Codex",
          label: "Magpie 测试证书口令",
          reason: "测试代理要读本机的 TLS 私钥文件，需要它的口令。",
          consumer: null,
          login: null,
          ttlHours: 1,
          state: "waiting",
        },
        { kind: "notice", id: "dsh-n6", tone: "info", icon: "spinner", title: "正在重连中继…", body: "断开 8 秒，期间的消息会自动补齐。" },
      ];
    case "t-berth":
      return [
        { kind: "user", id: "berth-u1", md: "把 worker 运行时拆成独立进程，先在 dev-vm 上跑通集成测试。", meta: "来自这台 Mac · 09:40" },
        {
          kind: "assistant",
          id: "berth-a1",
          md: "拆分方案：\n\n1. `worker/runtime.ts` 只负责调度，执行放到子进程\n2. 进程间用 `postMessage` 传递任务和结果\n3. [集成测试子会话](bosun://thread/berth-st1/ref/2) 交给 dev-vm，DeepSeek 联网测试交给 dev-vm 上的 DSH\n\nMacBook Pro 上的前端适配等它上线再做。",
          streaming: false,
        },
        {
          kind: "subtask",
          id: "berth-st1",
          target: "dev-vm · Codex · ~/src/berth",
          machineId: "dev-vm",
          title: "跑 worker 集成测试",
          brief: "在 dev-vm 上运行 worker 集成测试，检查拆分后的调度进程和执行进程能否正确交换任务与结果。",
          state: "running",
          body: "最近一步：bun test worker/",
          elapsed: "运行 4:51",
        },
        {
          kind: "subtask",
          id: "berth-st2",
          target: "dev-vm · DSH · ~/src/berth",
          machineId: "dev-vm",
          title: "联网测试 DeepSeek 路由",
          brief: "用 dev-vm 上的 DSH 检查 DeepSeek 路由。需要使用 Magpie 凭据时先征求用户确认。",
          state: "waiting_input",
          question: "要用本机保存的 Magpie 凭据联网测试 DeepSeek，会产生少量用量。需要你本人确认。",
          body: "等你回复",
          elapsed: "运行 0:42",
        },
        {
          kind: "subtask",
          id: "berth-st3",
          target: "MacBook Pro · Codex · ~/work/platform-web",
          machineId: "mbp",
          title: "前端适配新的 worker 状态接口",
          state: "not_delivered",
          body: "MacBook Pro 最后在线 2 小时前。任务已加密保存，它上线后自动发送。",
        },
      ];
    case "t-sync":
      return [
        { kind: "user", id: "sync-u1", md: "同步一下 main，再看看今天新开的工单有没有和签名相关的。", meta: "来自 iPhone · 08:55" },
        {
          kind: "assistant",
          id: "sync-a1",
          md: "已同步到 `3f9a2c1`。工单里有 2 个和签名相关：修复和回归各开一个子任务，工单回复再开一个。",
          streaming: false,
        },
        {
          kind: "subtask",
          id: "sync-st1",
          target: "dev-vm · Codex · ~/src/pay-core",
          projectPath: "~/src/pay-core",
          machineId: "dev-vm",
          title: "修复回调签名并补测试",
          state: "done",
          body: "根因：`verify_signature()` 用 `json.dumps(body)` 重新序列化后计算 HMAC，中文被转义，和对方签名时的原始字节不一致。",
          tests: "测试 12 passed",
          elapsed: "6:41",
          note: "dev-vm @ 3f9a2c1 · 未提交",
          diff: SIGN_DIFF,
        },
        {
          kind: "subtask",
          id: "sync-st2",
          target: "dev-vm · Codex · ~/src/pay-core",
          machineId: "dev-vm",
          title: "跑完整回归",
          state: "stalled",
          body: "最后一次心跳在 3 分钟前，dev-vm 可能已休眠。不算失败，机器重连后自动补齐。",
        },
        {
          kind: "subtask",
          id: "sync-st3",
          target: "dev-vm · Codex · ~/src/pay-core",
          machineId: "dev-vm",
          title: "整理工单回复",
          state: "failed",
          body: "Codex 用量已达上限，14:00 重置。",
        },
      ];
    case "t-sign":
      return [
        { kind: "user", id: "sign-u1", md: "给签名校验补上中文商品名、空 body 和超长 body 的测试。", meta: "来自这台 Mac · 周一 16:20" },
        {
          kind: "assistant",
          id: "sign-a1",
          md: "已补 3 个用例，全部通过：\n\n| 用例 | 结果 |\n|---|---|\n| 中文商品名 | pass |\n| 空 body | pass |\n| 1 MB body | pass |",
          streaming: false,
        },
        {
          kind: "question",
          id: "sign-q1",
          machine: "Mac mini",
          runtime: "Claude Code",
          questions: [
            {
              id: "impl",
              header: "实现方式",
              prompt: "签名用哪种写法？右侧是选中项的预览",
              multiSelect: false,
              allowOther: false,
              options: [
                { label: "读取原始请求体", recommended: true, preview: "raw = request.get_data()\nif not raw:\n    raise BadRequest()\nsig = hmac_sha256(secret, raw)" },
                { label: "固定 JSON 序列化参数", preview: "raw = json.dumps(body, ensure_ascii=False,\n                 separators=(\",\", \":\"))\nsig = hmac_sha256(secret, raw)" },
                { label: "在网关层转发原文", preview: "# gateway.conf\nproxy_pass_request_body on;\nproxy_set_header X-Raw-Body $request_body;" },
              ],
            },
          ],
          state: "waiting",
        },
        {
          kind: "question",
          id: "sign-q2",
          machine: "dev-vm",
          runtime: "Codex",
          questions: [
            {
              id: "scope",
              header: "范围",
              prompt: "这次 PR 里一起处理哪些？",
              multiSelect: true,
              allowOther: false,
              options: [{ label: "签名校验改用原始字节" }, { label: "补中文商品名的回归测试" }, { label: "L94 日志级别改回 info" }],
            },
          ],
          state: "waiting",
        },
        {
          kind: "subtask",
          id: "sign-st1",
          target: "dev-vm · Codex · ~/src/pay-core",
          machineId: "dev-vm",
          title: "在 pay-core 跑同样的用例",
          state: "declined",
          body: "你拒绝了 pip install -e .",
        },
        {
          kind: "subtask",
          id: "sign-st2",
          target: "dev-vm · Codex · ~/src/pay-core",
          machineId: "dev-vm",
          title: "生成覆盖率报告",
          state: "cancelled",
          body: "由你在 iPhone 上取消 · 10:20",
        },
      ];
    case "t-imp-retry":
      return [
        { kind: "user", id: "retry-u1", md: "回调失败后的重试间隔怎么定？", meta: "从 T3 导入 · 11 月 13 日" },
        { kind: "assistant", id: "retry-a1", md: "按指数退避：1、2、4、8 分钟，最多 6 次，之后进死信队列人工处理。", streaming: false },
      ];
    case "t-imp-refund":
      return [
        { kind: "user", id: "refund-u1", md: "写个脚本对一下昨天的退款流水。", meta: "从 T3 导入 · 11 月 13 日" },
        { kind: "assistant", id: "refund-a1", md: "脚本在 `scripts/refund_reconcile.py`，昨天 1,204 笔全部对平。", streaming: false },
      ];
    case "t-imp-unbound":
      return [
        { kind: "user", id: "archive-u1", md: "回调日志应该保留多久？" },
        { kind: "assistant", id: "archive-a1", md: "保留 14 天，之后自动归档。", streaming: false },
      ];
    case "t-imp-claude":
      return [
        { kind: "user", id: "claude-u1", md: "webhook 回调有时超过 5 秒才返回，帮我找一下慢在哪。" },
        { kind: "assistant", id: "claude-a1", md: "慢在 `verify_signature` 之前的重复 JSON 解析，改为只解析一次后 p99 降到 300 毫秒。", streaming: false },
      ];
    case "t-imp-codex":
      return [
        { kind: "user", id: "codex-u1", md: "给对账单导出补上空文件和超大文件的测试。" },
        { kind: "assistant", id: "codex-a1", md: "加了两个用例：空文件返回表头，超过 10 万行时分片导出。", streaming: false },
      ];
    case "t-web":
      return [
        { kind: "user", id: "web-u1", md: "把 platform-web 的依赖升到最新的小版本，跑一遍构建。", meta: "来自这台 Mac · 周日 11:02" },
        {
          kind: "assistant",
          id: "web-a1",
          md: "升级了 14 个依赖，构建通过。`vite` 的大版本升级留给你决定。",
          streaming: false,
        },
      ];
    default:
      return [];
  }
}

export function details(threadId: string): ThreadDetails {
  const base: ThreadDetails = {
    scripts: [],
    pullRequests: [],
    servers: [],
    previousAgents: 0,
  };
  switch (threadId) {
    case "t-pay":
      return {
        ...base,
        scripts: [
          { name: "dev", command: "bun run dev", running: { since: Date.now() - 42_000 } },
          { name: "test", command: "bun test", shortcut: "⌘1" },
          { name: "typecheck", command: "bun run typecheck", shortcut: "⌘2" },
        ],
        pullRequests: [callbackPr, payloadPr],
        servers: [{ address: "localhost:5173", detail: "bun run dev · 经加密隧道", preview: "### 支付回调调试\n\n开发服务器正在运行。\n\n`POST /v2/callback`" }],
        previousAgents: 2,
      };
    case "t-berth":
      return {
        ...base,
        scripts: [{ name: "test", command: "bun test worker/", shortcut: "⌘1" }],
      };
    case "t-sync":
      return {
        ...base,
        pullRequests: [callbackPr],
      };
    default:
      return base;
  }
}

/** A reply the fake agent streams back to `text`. */
export function replyTo(text: string, project: string): string {
  return [
    `收到：「${text}」。`,
    "",
    `我先在 \`${project}\` 里定位相关代码，然后跑一遍测试：`,
    "",
    "1. 读取最近的改动",
    "2. 跑 `bun test`",
    "3. 把结果和建议的改法发回来",
    "",
    "测试全部通过，暂时没有发现回归。",
  ].join("\n");
}

export function steerReply(text: string): string {
  return `好的，按你的补充调整：「${text}」。\n\n我会先处理这一点，再继续刚才的步骤，完成后一起汇报。`;
}

export const APPROVED_REPLY =
  "测试复现了 500：带中文商品名的请求在 `verify_signature()` 里失败，和 dev-vm 的结论一致。等子任务的修复回来后我再跑一遍。";
