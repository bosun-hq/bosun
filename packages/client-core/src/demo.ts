import { ed25519Sign, sha256 } from "@bosun/crypto";
import { createDevice } from "@bosun/identity";
import { b64u, type PermissionMode, type WorkspaceCleanupAfter } from "@bosun/protocol";
import { formatClock } from "./models/format.ts";
import { PERMISSION_MODE_META, runtimeMeta } from "./models/runtime-visibility.ts";
import type {
  ApprovalDecision,
  ApprovalItem,
  ApprovalReceipt,
  AttentionItem,
  BosunDataSource,
  ConnectionState,
  CreateThreadInput,
  DataEvent,
  DeviceRosterItem,
  Machine,
  MachineId,
  ModelChoice,
  PendingAttachment,
  QuestionAnswer,
  QuotaLimitItem,
  RuntimeLabel,
  SecretDelivery,
  SubtaskItem,
  ThreadId,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
  UsageBucket,
  UsageModelRow,
  UsageRange,
  UsageSnapshot,
  WebPushRegistrationPayload,
} from "./types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function makeDemoBuckets(range: UsageRange, now: number, machineFilter: MachineId | null, runtimeFilter: RuntimeLabel | null): UsageBucket[] {
  const machineScale = machineFilter === "dev_macbook_pro" ? 0.64 : machineFilter === "dev_gpu_box_01" ? 0.36 : 1;
  const count = range === "24h" ? 24 : range === "7d" ? 7 : range === "90d" ? 90 : 30;
  const buckets: UsageBucket[] = [];

  for (let i = 0; i < count; i++) {
    const idxFromEnd = count - 1 - i;
    const ts = range === "24h" ? now - idxFromEnd * HOUR : now - idxFromEnd * DAY;
    const d = new Date(ts);
    const label = range === "24h"
      ? `${String(d.getHours()).padStart(2, "0")}:00`
      : `${d.getMonth() + 1}/${d.getDate()}`;
    const wave = (Math.sin((i + 1.4) * 0.72) + 1.15) * 0.5;
    const pulse = (i % 5 === 0 ? 1.45 : i % 3 === 0 ? 0.55 : 1.0);
    const quietNight = range === "24h" && (d.getHours() >= 1 && d.getHours() <= 6) ? 0.08 : 1;
    const base = (range === "24h" ? 1.4 : range === "7d" ? 22 : 26.5) * wave * pulse * quietNight * machineScale;

    const claudeCost = Number((base * 0.54).toFixed(2));
    const codexCost = Number((base * 0.31).toFixed(2));
    const agyCost = Number((base * 0.15).toFixed(2));

    const byRuntimeCost: Partial<Record<RuntimeLabel, number>> = {};
    const byRuntimeTokens: Partial<Record<RuntimeLabel, number>> = {};

    const add = (rt: RuntimeLabel, cost: number, tokPerUsd: number) => {
      if (runtimeFilter && runtimeFilter !== rt) return;
      byRuntimeCost[rt] = cost;
      byRuntimeTokens[rt] = Math.round(cost * tokPerUsd);
    };

    add("Claude Code", claudeCost, 3_150_000);
    add("Codex", codexCost, 2_780_000);
    add("Antigravity", agyCost, 3_420_000);

    buckets.push({
      key: `${range}:${i}`,
      label,
      byRuntimeCost,
      byRuntimeTokens,
    });
  }
  return buckets;
}

export class DemoDataSource implements BosunDataSource {
  readonly mode = "demo" as const;
  readonly accountId = "acc_demo_bosun_01j9x7m4p2";
  readonly relayUrl = "wss://relay.bosun.sh";
  readonly deviceId: string;

  private readonly signingDevice = createDevice("client");
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private readonly now: () => number;
  private machinesList: Machine[];
  private threadsMap = new Map<ThreadId, ThreadSnapshot>();
  private extraSubtasks: SubtaskItem[] = [];
  private devicesList: DeviceRosterItem[];
  private lastWebPushPayload: WebPushRegistrationPayload | null = null;
  private streamTimers: ReturnType<typeof setTimeout>[] = [];
  /** Audit log of individual Ed25519 approval signatures issued during this session. */
  readonly signedApprovalLog: { threadId: ThreadId; itemId: string; decision: ApprovalDecision; sig: string }[] = [];

  constructor(now = () => Date.now()) {
    this.now = now;
    this.deviceId = this.signingDevice.device;
    const t = this.now();

    this.machinesList = [
      {
        id: "dev_macbook_pro",
        name: "MacBook Pro",
        os: "macOS",
        online: true,
        lastSeen: "刚刚",
        lastSeenAt: t - 12_000,
        workspaceCleanup: "24h",
        supportsWorktree: true,
        supportsScratch: true,
        disabledRuntimes: ["grok"],
        projects: [
          { id: "prj_bosun", name: "bosun", path: "/Users/demo/Desktop/project/bosun", branch: "feat/web-push", dirty: true },
          { id: "prj_tokens", name: "design-tokens", path: "/Users/demo/work/design-tokens", branch: "main", dirty: false },
        ],
        runtimes: [
          {
            id: "claude",
            version: "2.1.48",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.68, resetAt: t + 2 * HOUR + 35 * MINUTE, observedAt: t - MINUTE, limited: false },
              { window: "weekly", remaining: 0.74, resetAt: t + 4 * DAY, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "均衡代码修改与工具编排", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true },
              { id: "claude-opus-4-6", label: "Claude Opus 4.6", description: "复杂架构设计与深度推理", efforts: ["medium", "high", "max"], defaultEffort: "high" },
              { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", description: "快速巡检与轻量重构", efforts: ["low", "medium"], defaultEffort: "low", fast: true },
            ],
          },
          {
            id: "codex",
            version: "0.178.0",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.12, resetAt: t + HOUR + 42 * MINUTE, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "gpt-5.4", label: "GPT-5.4", description: "代码生成与长上下文排障", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
              { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", description: "高吞吐自动化与单测修复", efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true },
            ],
          },
          {
            id: "agy",
            version: "1.6.4",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "weekly", remaining: 0.41, resetAt: t + 3 * DAY + 14 * HOUR, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", description: "多文件上下文分析与前端验证", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
              { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", description: "低延迟交互与脚本排查", efforts: ["low", "medium"], defaultEffort: "low", fast: true },
            ],
          },
          // Deliberately logged out & disabled runtimes to validate IRON RULE filtering:
          {
            id: "cursor",
            version: "0.49.2",
            login: "logged_out",
            healthy: true,
            accountCount: 0,
            limits: [],
            models: [{ id: "cursor-auto", label: "Cursor Auto", default: true }],
          },
          {
            id: "grok",
            version: "0.9.1",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [],
            models: [{ id: "grok-code", label: "Grok Code", default: true }],
          },
        ],
      },
      {
        id: "dev_gpu_box_01",
        name: "gpu-box-01",
        os: "Linux",
        online: true,
        lastSeen: "刚刚",
        lastSeenAt: t - 18_000,
        workspaceCleanup: "24h",
        supportsWorktree: true,
        supportsScratch: true,
        projects: [
          { id: "prj_inference", name: "inference-engine", path: "/srv/ml/inference-engine", branch: "fix/kv-cache", dirty: true },
        ],
        runtimes: [
          {
            id: "codex",
            version: "0.178.0",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.56, resetAt: t + 3 * HOUR + 10 * MINUTE, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "gpt-5.4", label: "GPT-5.4", description: "CUDA / Triton 内核调试", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
            ],
          },
          {
            id: "claude",
            version: "2.1.48",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [
              { window: "five_hour", remaining: 0.81, resetAt: t + 4 * HOUR, observedAt: t - MINUTE, limited: false },
            ],
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "常规开发与验证", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
            ],
          },
          {
            id: "opencode",
            version: "0.3.14",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [],
            nativeUsage: [{ label: "今日输入", value: 72513, unit: "tokens", at: t - MINUTE }],
          },
        ],
      },
      {
        id: "dev_build_arm_02",
        name: "build-arm-02",
        os: "Linux",
        online: false,
        lastSeen: "18 分钟前",
        lastSeenAt: t - 18 * MINUTE,
        workspaceCleanup: "24h",
        supportsWorktree: true,
        supportsScratch: true,
        projects: [
          { id: "prj_bosun", name: "bosun", path: "/srv/ci/bosun", branch: "main", dirty: false },
        ],
        runtimes: [
          {
            id: "claude",
            version: "2.1.48",
            login: "logged_in",
            healthy: true,
            accountCount: 1,
            limits: [],
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", default: true },
            ],
          },
        ],
      },
    ];

    this.devicesList = [
      {
        device: this.deviceId,
        name: "当前 Web PWA",
        role: "client",
        platform: "Web / Safari PWA",
        addedAt: t - 2 * HOUR,
        current: true,
        online: true,
        securityCode: ["4A8C", "91F2", "D07E", "33B9", "88C1", "5E04", "A21D", "7F60"],
      },
      {
        device: "dev_macbook_pro",
        name: "MacBook Pro",
        role: "machine",
        platform: "macOS · bosund",
        addedAt: t - 14 * DAY,
        current: false,
        online: true,
        securityCode: ["9F10", "C4E2", "77B8", "12A4", "6D5C", "E891", "3B20", "0AF4"],
      },
      {
        device: "dev_gpu_box_01",
        name: "gpu-box-01",
        role: "machine",
        platform: "Linux · bosund",
        addedAt: t - 9 * DAY,
        current: false,
        online: true,
        securityCode: ["1C73", "E5A9", "04D2", "8B61", "F310", "29C7", "64EA", "B508"],
      },
      {
        device: "dev_desktop_mac",
        name: "MacBook Pro 桌面端",
        role: "client",
        platform: "macOS · Bosun GPUI",
        addedAt: t - 14 * DAY,
        current: false,
        online: true,
        securityCode: ["7B02", "54D1", "AC89", "30E6", "91F4", "28B3", "D640", "C71E"],
      },
    ];

    this.seedThreads(t);
  }

  private seedThreads(t: number): void {
    const thread1: ThreadSnapshot = {
      summary: {
        id: "thr_web_push",
        title: "重构 Web Push 加密管线与移动端审批推送",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "feat/web-push",
          workspaceMode: "worktree",
          model: "claude-sonnet-4-6",
          effort: "medium",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 35_000,
        badge: "waiting_approval",
        unread: 2,
        messageCount: 11,
        waiting: ["approval"],
        pinned: true,
        running: true,
        lastPreview: "等待批准运行测试命令、写入 apps/push/src/webpush.ts 及评论 PR",
      },
      queued: [
        {
          id: "q_demo_1",
          text: "测试全绿后补充 Safari 17+ 桌面主屏幕推送兼容说明。",
          createdAt: t - 55_000,
        },
      ],
      contextUsedTokens: 64_200,
      contextLimitTokens: 200_000,
      changedFiles: ["apps/push/src/webpush.ts", "apps/push/src/vapid.ts", "packages/identity/src/push.ts"],
      items: [
        {
          kind: "user",
          id: "itm_u1",
          md: "请实现 RFC 8291 `aes128gcm` Web Push 加密发送器，并核对中继推送不泄露任何对话明文。",
          ts: t - 14 * MINUTE,
          from: "这台设备",
        },
        {
          kind: "reasoning",
          id: "itm_r1",
          summary: "思考过程 · 4.2s",
          durationMs: 4200,
          text: "核对 apps/push 现有 APNs / FCM 网关结构，确认仅传输固定泛型文案（approval / task / wake）。RFC 8291 使用 P-256 ECDH + HKDF-SHA256 推导 CEK 与 Nonce，首部编码 16B salt + 4B rs + 1B idlen + 65B uncompressed ephemeral key。",
          ts: t - 13 * MINUTE,
        },
        {
          kind: "tool_run",
          id: "itm_tr1",
          summary: "执行了 4 步 · 1 项失败",
          ts: t - 11 * MINUTE,
          steps: [
            {
              id: "st_1",
              kind: "read",
              status: "ok",
              title: "读取 packages/identity/src/push.ts",
              code: "packages/identity/src/push.ts",
              duration: "0.2s",
              output: "已确认 PushKind 列表与零明文约束（116 行）",
            },
            {
              id: "st_2",
              kind: "search",
              status: "ok",
              title: "检索 push_register 调用点",
              code: "rg \"push_register\" apps/",
              duration: "0.4s",
              output: "匹配 3 个文件：apps/account/src/push.ts, apps/account/src/server.ts, apps/push/src/index.ts",
            },
            {
              id: "st_3",
              kind: "edit",
              status: "ok",
              title: "草拟 apps/push/src/vapid.ts",
              code: "apps/push/src/vapid.ts",
              duration: "0.6s",
              output: "生成 ES256 JWT 签发与 Crypto-Key / Authorization 头编码",
            },
            {
              id: "st_4",
              kind: "shell",
              status: "failed",
              title: "运行 RFC 8291 Appendix A 向量校验",
              code: "bun test apps/push/src/webpush.test.ts",
              duration: "1.8s",
              exitCode: 1,
              output: "FAIL apps/push/src/webpush.test.ts\nAssertionError: expected IKM info label 'WebPush: info\\0' length 147, received 146 (missing trailing 0x01 delimiter byte)",
            },
          ],
        },
        {
          kind: "assistant",
          id: "itm_a1",
          streaming: true,
          run: "run_wp_01",
          ts: t - 6 * MINUTE,
          md: `已定位 Appendix A 测试向量偏差：\`WebPush: info\\0\` 派生 IKM 时漏掉了 \`ua_public || as_public\` 后的 \`0x01\` 计数尾字节。

修正后的密钥推导核心如下：

\`\`\`ts
export function deriveWebPushCekAndNonce(
  sharedSecret: Uint8Array,
  authSecret: Uint8Array,
  uaPublic: Uint8Array,
  asPublic: Uint8Array,
  salt: Uint8Array,
): { cek: Uint8Array; nonce: Uint8Array } {
  const keyInfo = concatBytes(
    utf8("WebPush: info\\0"),
    uaPublic,
    asPublic,
  );
  const ikm = hkdfSha256(sharedSecret, authSecret, keyInfo, 32);
  const cek = hkdfSha256(ikm, salt, utf8("Content-Encoding: aes128gcm\\0"), 16);
  const nonce = hkdfSha256(ikm, salt, utf8("Content-Encoding: nonce\\0"), 12);
  return { cek, nonce };
}
\`\`\`

下面有 3 项操作等待你的设备签名批准（写入补丁、重跑向量测试、并在 PR 中附上校验报告）。`,
        },
        {
          kind: "approval",
          id: "itm_ap_file",
          requestId: "req_file_01",
          bindDigest: "sha256:9d4a2e18f0b1",
          type: "file_change",
          who: "Claude Code · MacBook Pro",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "修改 1 个文件：apps/push/src/webpush.ts",
          reason: "补齐 RFC 8291 HKDF info 编码并强制 0x02 记录定界字节",
          state: "pending",
          ts: t - 4 * MINUTE,
          diffs: [
            {
              path: "apps/push/src/webpush.ts",
              kind: "update",
              added: 8,
              removed: 3,
              lines: [
                { type: "hunk", text: "@@ -42,10 +42,15 @@ export function encryptWebPushPayload(input: WebPushEncryptInput) {" },
                { type: "context", oldLine: 42, newLine: 42, text: "  const shared = p256.getSharedSecret(input.asPrivate, input.uaPublic, false).slice(1, 33);" },
                { type: "del", oldLine: 43, text: "  const keyInfo = concatBytes(utf8(\"WebPush: info\"), input.uaPublic, input.asPublic);" },
                { type: "add", newLine: 43, text: "  const keyInfo = concatBytes(utf8(\"WebPush: info\\0\"), input.uaPublic, input.asPublic);" },
                { type: "context", oldLine: 44, newLine: 44, text: "  const ikm = hkdfSha256(shared, input.authSecret, keyInfo, 32);" },
                { type: "del", oldLine: 45, text: "  const cek = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: aes128gcm\"), 16);" },
                { type: "del", oldLine: 46, text: "  const nonce = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: nonce\"), 12);" },
                { type: "add", newLine: 45, text: "  const cek = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: aes128gcm\\0\"), 16);" },
                { type: "add", newLine: 46, text: "  const nonce = hkdfSha256(ikm, input.salt, utf8(\"Content-Encoding: nonce\\0\"), 12);" },
                { type: "add", newLine: 47, text: "  const padded = new Uint8Array(input.plaintext.length + 1);" },
                { type: "add", newLine: 48, text: "  padded.set(input.plaintext, 0);" },
                { type: "add", newLine: 49, text: "  padded[input.plaintext.length] = 0x02;" },
                { type: "context", oldLine: 47, newLine: 50, text: "  const ciphertext = aes128gcmSeal(cek, nonce, padded);" },
              ],
            },
          ],
        },
        {
          kind: "approval",
          id: "itm_ap_cmd",
          requestId: "req_cmd_02",
          bindDigest: "sha256:6b21f0c41e77",
          type: "command",
          who: "Claude Code · MacBook Pro",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "bun test apps/push/src/webpush.test.ts packages/identity/src/push.test.ts",
          reason: "验证 RFC 8291 Appendix A 向量与 Web Push 注册结构测试全部通过",
          state: "pending",
          ts: t - 3 * MINUTE,
        },
        {
          kind: "approval",
          id: "itm_ap_mcp",
          requestId: "req_mcp_03",
          bindDigest: "sha256:c180a9d35b20",
          type: "tool",
          who: "Claude Code · MacBook Pro",
          cwd: "/Users/demo/Desktop/project/bosun",
          command: "Bosun 子任务范围授权 · 派发 2 项任务到未受信机器 edge-node-03",
          reason: "目标机器 edge-node-03 尚未开启同账号受信自动放行，已将本批 2 项任务合并为一次范围确认",
          state: "pending",
          onceOnly: true,
          ts: t - 2 * MINUTE,
          scopeSummary: {
            taskCount: 2,
            callerMode: "auto_edit",
            reasons: ["untrusted_remote_target:edge-node-03"],
            impact: "向未受信远程机器 edge-node-03 派发 2 项隔离工作树任务（不高于 approval_required 上限）",
            targets: [
              {
                machine: "edge-node-03",
                local: false,
                trustedAutoAccept: false,
                project: "bosun",
                runtime: "codex",
                mode: "approval_required",
                cap: "approval_required",
                workspace: "worktree",
              },
              {
                machine: "edge-node-03",
                local: false,
                trustedAutoAccept: false,
                project: "bosun",
                runtime: "claude",
                mode: "approval_required",
                cap: "approval_required",
                workspace: "worktree",
              },
            ],
          },
          tool: {
            server: "bosun",
            name: "spawn_tasks",
            writes: true,
            args: [
              ["targets", "edge-node-03 (未受信 · cap=approval_required)"],
              ["tasks", "2 项 · 隔离工作树回归验证 + Safari 推送探活"],
              ["callerMode", "auto_edit（未映射为 full_access）"],
            ],
          },
        },
        {
          kind: "subtask",
          id: "itm_sub_1",
          parentThreadId: "thr_web_push",
          parentThreadTitle: "重构 Web Push 加密管线与移动端审批推送",
          childThreadId: "thr_mobile_tabs",
          title: "校验 Service Worker 通知折叠与深链跳转",
          machineId: "dev_macbook_pro",
          machine: "MacBook Pro",
          machineOnline: true,
          runtime: "Codex",
          permissionMode: "auto_edit",
          state: "running",
          phase: "testing",
          currentAction: "正在验证 /thread/:id?item=:item 聚焦已有 PWA 窗口的客户端路由",
          dependsOn: ["检查 CORS 白名单"],
          progress: { completed: 3, total: 4 },
          summary: "正在验证 /thread/:id?item=:item 聚焦已有 PWA 窗口的客户端路由行为",
          attempt: 1,
          updatedAt: t - 42_000,
          ts: t - 5 * MINUTE,
        },
        {
          kind: "subtask",
          id: "itm_sub_2",
          parentThreadId: "thr_web_push",
          parentThreadTitle: "重构 Web Push 加密管线与移动端审批推送",
          title: "检查 CORS 白名单对 cookie 凭证的预检响应",
          machineId: "dev_macbook_pro",
          machine: "MacBook Pro",
          machineOnline: true,
          runtime: "Claude Code",
          permissionMode: "auto_edit",
          state: "done",
          phase: "done",
          currentAction: "已完成全部 6 项 CORS 预检断言",
          progress: { completed: 4, total: 4 },
          resultSummary: "已确认 Access-Control-Allow-Credentials 与精确 Origin 匹配，未允许通配符 *",
          summary: "已确认 Access-Control-Allow-Credentials 与精确 Origin 匹配，未允许通配符 *",
          attempt: 1,
          updatedAt: t - 7 * MINUTE,
          ts: t - 9 * MINUTE,
        },
        {
          kind: "subtask",
          id: "itm_sub_offline_long",
          parentThreadId: "thr_web_push",
          parentThreadTitle: "重构 Web Push 加密管线与移动端审批推送",
          title: "在 ARM64 构建机执行端到端加密中继回归测试与零明文 Web Push 协议头字节级比对校验任务",
          machineId: "dev_build_arm_02",
          machine: "build-arm-02",
          machineOnline: false,
          runtime: "Claude Code",
          permissionMode: "auto_edit",
          state: "failed",
          phase: "failed",
          currentAction: "等待目标机器恢复在线后重试",
          dependsOn: ["检查 CORS 白名单"],
          progress: { completed: 1, total: 3 },
          blockingReason: "目标机器 build-arm-02 当前离线（18 分钟前断开）",
          errorDetail: "ECONNRESET: build-arm-02 在上传测试产物前断开中继连接，支持恢复在线后一键重试。",
          summary: "目标机器 build-arm-02 离线导致测试中断，可重试或切换在线机器",
          attempt: 1,
          canRetry: true,
          updatedAt: t - 3 * MINUTE,
          ts: t - 6 * MINUTE,
        },
        {
          kind: "artifact",
          id: "itm_art_1",
          title: "Web Push 协议校验报告.html",
          artifactKind: "html",
          version: 2,
          bytes: 14_820,
          mime: "text/html",
          state: "active",
          ts: t - 90_000,
          previewHtml: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-family:-apple-system,system-ui,sans-serif;padding:24px;color:#1d1d1c;background:#fbfaf9;line-height:1.6}h1{font-size:20px;margin:0 0 8px}table{width:100%;border-collapse:collapse;margin-top:16px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #e6dfd9;font-size:13px}.ok{color:#00684f;font-weight:600}</style></head><body><h1>RFC 8291 / 8292 Web Push 校验报告</h1><p>范围：零明文推送网关与移动端 PWA Service Worker</p><table><thead><tr><th>检查项</th><th>状态</th><th>说明</th></tr></thead><tbody><tr><td>RFC 8291 Appendix A</td><td class="ok">通过</td><td>16B salt + 0x02 定界符校验一致</td></tr><tr><td>VAPID ES256 签名</td><td class="ok">通过</td><td>aud 与 endpoint origin 精确匹配</td></tr><tr><td>零明文负载约束</td><td class="ok">通过</td><td>仅发送固定泛型文案（approval / task）</td></tr></tbody></table></body></html>`,
        },
      ],
    };

    const thread2: ThreadSnapshot = {
      summary: {
        id: "thr_kv_cache",
        title: "排查推理批处理 OOM 与量化精度回退",
        location: {
          machineId: "dev_gpu_box_01",
          machineName: "gpu-box-01",
          runtimeId: "codex",
          runtime: "Codex",
          project: "inference-engine",
          projectId: "prj_inference",
          path: "/srv/ml/inference-engine",
          branch: "fix/kv-cache",
          workspaceMode: "worktree",
          model: "gpt-5.4",
          effort: "high",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 8 * MINUTE,
        badge: "waiting_approval",
        unread: 1,
        messageCount: 5,
        waiting: ["question", "plan"],
        running: false,
        lastPreview: "请确认 KV Cache 量化策略并评审 4 步修复计划",
      },
      queued: [],
      items: [
        {
          kind: "user",
          id: "itm_kv_u1",
          md: "batch=64 跑 32k 上下文时 24GB 显存溢出，帮我定位峰值分配并给出不掉精度的修复方案。",
          ts: t - 26 * MINUTE,
          from: "这台设备",
        },
        {
          kind: "assistant",
          id: "itm_kv_a1",
          streaming: false,
          ts: t - 18 * MINUTE,
          md: `在 \`gpu-box-01\` 上抓了 CUDA allocator snapshot，显存峰值出现在 prefill 阶段的临时 FP16 KV buffer 拷贝（单次额外占用 **6.4 GB**）。

| 阶段 | 当前峰值 | 启用 Paged FP8 KV 后 | 预期降幅 |
|---|---:|---:|---:|
| Prefill 32k | 25.1 GB (OOM) | 17.8 GB | -29.1% |
| Decode 128 tok | 19.4 GB | 13.6 GB | -29.9% |

进入修改前需要确认两个偏好，并对下方修复计划做出决定。`,
        },
        {
          kind: "question",
          id: "itm_kv_q1",
          machine: "gpu-box-01",
          runtime: "Codex",
          state: "waiting",
          ts: t - 12 * MINUTE,
          questions: [
            {
              id: "quant_format",
              header: "量化格式",
              prompt: "KV Cache 默认量化策略选择哪一种？",
              multiSelect: false,
              allowOther: true,
              options: [
                { label: "FP8 E4M3（每头动态缩放）", description: "精度损失 < 0.05 perplexity，适配当前 Ada/Hopper 卡", recommended: true },
                { label: "INT8 对称量化", description: "兼容性更广，需额外校准步" },
                { label: "保持 FP16 仅开启分块 Prefill", description: "零精度变化，但吞吐下降约 18%" },
              ],
            },
            {
              id: "bench_targets",
              header: "回归基准",
              prompt: "完成后需要顺便跑哪些验证集？（可多选）",
              multiSelect: true,
              allowOther: true,
              options: [
                { label: "Needle-in-a-Haystack 32k", recommended: true },
                { label: "吞吐与显存峰值压测" },
                { label: "长对话多轮 KV 复用校验" },
              ],
            },
          ],
        },
        {
          kind: "plan_review",
          id: "itm_kv_plan1",
          machine: "gpu-box-01",
          runtime: "Codex",
          title: "分块 Prefill + Paged FP8 KV Cache 修复计划",
          steps: [
            "将 prefill 分块大小固定为 2048 token，移除整段临时 KV 拷贝。",
            "在 paged_attention 内核中接入 FP8 E4M3 缩放因子张量。",
            "补充 24GB 显存上限断言测试，覆盖 batch=64、seq=32768。",
            "记录修复前后吞吐与 P99 首字延迟对比表。",
          ],
          decisions: [
            {
              id: "d1",
              question: "默认 KV 量化回退策略（存在精度 vs 吞吐分歧）",
              options: ["FP8 E4M3 动态缩放（推荐）", "INT8 对称量化", "仅分块 Prefill（保留 FP16）"],
              recommended: "FP8 E4M3 动态缩放（推荐）",
            },
          ],
          // Thread permissionMode is `auto_edit` — NEVER offer `full_access` above ceiling!
          allowedModes: ["read_only", "approval_required", "auto_edit"],
          currentMode: "auto_edit",
          state: "waiting",
          ts: t - 8 * MINUTE,
        },
      ],
    };

    const thread3: ThreadSnapshot = {
      summary: {
        id: "thr_secret_sync",
        title: "配置测试环境 VAPID 签名密钥与推送探活",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "agy",
          runtime: "Antigravity",
          project: "design-tokens",
          projectId: "prj_tokens",
          path: "/Users/demo/work/design-tokens",
          branch: "main",
          workspaceMode: "main",
          model: "gemini-2.5-pro",
          effort: "medium",
          permissionMode: "approval_required",
        },
        updatedAt: t - 22 * MINUTE,
        badge: "waiting_approval",
        unread: 0,
        messageCount: 3,
        waiting: ["secret"],
        running: false,
        lastPreview: "需要提供一次性的 PUSH_GATEWAY_ADMIN_TOKEN 凭据",
      },
      queued: [],
      items: [
        {
          kind: "user",
          id: "itm_sec_u1",
          md: "帮我检查 staging 推送网关的健康状态和 VAPID 公钥指纹。",
          ts: t - 25 * MINUTE,
          from: "这台设备",
        },
        {
          kind: "secret",
          id: "itm_sec_1",
          machine: "MacBook Pro",
          runtime: "Antigravity",
          label: "PUSH_GATEWAY_ADMIN_TOKEN",
          reason: "用于向 staging-push.bosun.sh 请求健康探活与公钥指纹校验",
          url: "https://staging-push.bosun.sh/v1/push/vapid-public-key",
          consumer: { kind: "http", host: "staging-push.bosun.sh" },
          login: null,
          ttlHours: 2,
          state: "waiting",
          ts: t - 22 * MINUTE,
        },
      ],
    };

    const thread4: ThreadSnapshot = {
      summary: {
        id: "thr_mobile_tabs",
        title: "移动端安全区域与统一分段控件校准",
        location: {
          machineId: "dev_macbook_pro",
          machineName: "MacBook Pro",
          runtimeId: "claude",
          runtime: "Claude Code",
          project: "bosun",
          projectId: "prj_bosun",
          path: "/Users/demo/Desktop/project/bosun",
          branch: "ui/mobile-tabs",
          workspaceMode: "worktree",
          model: "claude-sonnet-4-6",
          effort: "medium",
          permissionMode: "auto_edit",
        },
        updatedAt: t - 2 * HOUR,
        badge: "new_result",
        unread: 1,
        messageCount: 2,
        waiting: [],
        running: false,
        lastPreview: "已完成 10px/8px 分段轨与 44px 触控热区回归检查",
      },
      queued: [],
      items: [
        {
          kind: "user",
          id: "itm_mt_u1",
          md: "按设计系统统一手机端所有分段控件圆角，并确认 375px / 390px 下零横向滚动。",
          ts: t - 2 * HOUR - 15 * MINUTE,
          from: "MacBook Pro 桌面端",
        },
        {
          kind: "assistant",
          id: "itm_mt_a1",
          streaming: false,
          ts: t - 2 * HOUR,
          md: "已统一为 `10px` 外轨 `var(--fill-weak)` + `8px` 选中滑块 `var(--surface-strong)`，所有触控项均不小于 `44px` 且完整适配 `env(safe-area-inset-bottom)`。",
        },
      ],
    };

    this.threadsMap.set(thread1.summary.id, thread1);
    this.threadsMap.set(thread2.summary.id, thread2);
    this.threadsMap.set(thread3.summary.id, thread3);
    this.threadsMap.set(thread4.summary.id, thread4);

    // Additional cross-machine subtasks visible on TasksTab grouped by parent thread:
    this.extraSubtasks = [
      {
        kind: "subtask",
        id: "sub_wait_approval",
        parentThreadId: "thr_kv_cache",
        parentThreadTitle: "排查推理批处理 OOM 与量化精度回退",
        title: "采集 Triton FP8 内核基准延迟与显存峰值曲线",
        machineId: "dev_gpu_box_01",
        machine: "gpu-box-01",
        machineOnline: true,
        runtime: "Codex",
        permissionMode: "approval_required",
        state: "waiting_approval",
        phase: "blocked",
        currentAction: "等待一次确认后在 gpu-box-01 执行压测命令",
        dependsOn: ["分块 Prefill 补丁"],
        progress: { completed: 1, total: 3 },
        blockingReason: "需要确认执行 benchmark 脚本（超出文件编辑范围的命令操作）",
        summary: "请求执行 python3 bench/fp8_kv_bench.py --batch 64",
        pendingPrompt: "需要批准在 gpu-box-01 运行显存压测脚本",
        attempt: 1,
        updatedAt: t - 3 * MINUTE,
        ts: t - 10 * MINUTE,
      },
      {
        kind: "subtask",
        id: "sub_kv_running_normal",
        parentThreadId: "thr_kv_cache",
        parentThreadTitle: "排查推理批处理 OOM 与量化精度回退",
        title: "重构 Prefill 分块内存复用器",
        machineId: "dev_gpu_box_01",
        machine: "gpu-box-01",
        machineOnline: true,
        runtime: "Claude Code",
        permissionMode: "auto_edit",
        state: "running",
        phase: "building",
        currentAction: "已受信跨机器自动执行中 · 正在修改 kernels/prefill_chunk.cu",
        progress: { completed: 2, total: 3 },
        summary: "受信机器 gpu-box-01 自动执行中（0 次额外审批）",
        attempt: 1,
        updatedAt: t - 55_000,
        ts: t - 9 * MINUTE,
      },
      {
        kind: "subtask",
        id: "sub_wait_input",
        parentThreadId: "thr_mobile_tabs",
        parentThreadTitle: "移动端安全区域与统一分段控件校准",
        title: "核对 iOS Safari 地址栏折叠时的底部留白",
        machineId: "dev_macbook_pro",
        machine: "MacBook Pro",
        machineOnline: true,
        runtime: "Claude Code",
        permissionMode: "auto_edit",
        state: "waiting_input",
        phase: "blocked",
        currentAction: "等待你确认紧凑屏密度策略",
        progress: { completed: 2, total: 3 },
        blockingReason: "等待确认 iPhone SE (375×667) 底部栏高度",
        summary: "等待确认是否同时兼容 iPhone SE (375×667) 紧凑密度",
        pendingPrompt: "是否把 iPhone SE 下的底部栏高度收紧到 52px？",
        attempt: 1,
        updatedAt: t - 6 * MINUTE,
        ts: t - 15 * MINUTE,
      },
      {
        kind: "subtask",
        id: "sub_failed_demo",
        parentThreadId: "thr_kv_cache",
        parentThreadTitle: "排查推理批处理 OOM 与量化精度回退",
        title: "校验旧版 CUDA 12.1 回退路径",
        machineId: "dev_gpu_box_01",
        machine: "gpu-box-01",
        machineOnline: true,
        runtime: "Claude Code",
        permissionMode: "auto_edit",
        state: "failed",
        phase: "failed",
        currentAction: "编译回退目标失败",
        dependsOn: ["重构 Prefill 分块内存复用器"],
        progress: { completed: 1, total: 2 },
        errorDetail: "目标环境未安装 nvcc 12.1 工具链（退出码 127），可切换至 CUDA 12.4 重试。",
        summary: "目标环境未安装 nvcc 12.1 工具链，已跳过旧版兼容编译",
        attempt: 1,
        canRetry: true,
        updatedAt: t - 48 * MINUTE,
        ts: t - 55 * MINUTE,
      },
    ];
  }

  private emit(event: DataEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private recomputeSummary(snap: ThreadSnapshot): void {
    const waiting = new Set<ThreadSummary["waiting"][number]>();
    for (const item of snap.items) {
      if (item.kind === "approval" && item.state === "pending") waiting.add("approval");
      if (item.kind === "question" && item.state === "waiting") waiting.add("question");
      if (item.kind === "plan_review" && item.state === "waiting") waiting.add("plan");
      if (item.kind === "secret" && item.state === "waiting") waiting.add("secret");
    }
    snap.summary.waiting = [...waiting];
    snap.summary.messageCount = snap.items.length;
    if (snap.summary.waiting.length > 0) {
      snap.summary.badge = "waiting_approval";
    } else if (snap.summary.running) {
      snap.summary.badge = "running";
    } else if (snap.summary.unread > 0) {
      snap.summary.badge = "new_result";
    } else {
      snap.summary.badge = null;
    }
  }

  connection(): ConnectionState {
    return "connected";
  }

  machines(): Machine[] {
    return this.machinesList;
  }

  threads(): ThreadSummary[] {
    return [...this.threadsMap.values()]
      .map(s => s.summary)
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
  }

  thread(threadId: ThreadId): ThreadSnapshot | undefined {
    const snap = this.threadsMap.get(threadId);
    if (!snap) return undefined;
    return {
      summary: { ...snap.summary, location: { ...snap.summary.location }, waiting: [...snap.summary.waiting] },
      items: [...snap.items],
      queued: [...snap.queued],
    };
  }

  attentionItems(): AttentionItem[] {
    const out: AttentionItem[] = [];
    for (const snap of this.threadsMap.values()) {
      for (const item of snap.items) {
        if (item.kind === "approval" && item.state === "pending") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "approval",
            itemId: item.id,
            title: item.command,
            subtitle: item.reason,
            ts: item.ts,
          });
        } else if (item.kind === "question" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "question",
            itemId: item.id,
            title: item.questions[0]?.prompt ?? "待回答提问",
            subtitle: `${item.questions.length} 个待回答问题`,
            ts: item.ts,
          });
        } else if (item.kind === "plan_review" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "plan",
            itemId: item.id,
            title: item.title,
            subtitle: `${item.steps.length} 步计划待评审`,
            ts: item.ts,
          });
        } else if (item.kind === "secret" && item.state === "waiting") {
          out.push({
            id: `${snap.summary.id}:${item.id}`,
            threadId: snap.summary.id,
            threadTitle: snap.summary.title,
            machineId: snap.summary.location.machineId,
            machineName: snap.summary.location.machineName,
            runtime: snap.summary.location.runtime,
            kind: "secret",
            itemId: item.id,
            title: `需要密钥：${item.label}`,
            subtitle: item.reason,
            ts: item.ts,
          });
        }
      }
    }
    return out.sort((a, b) => b.ts - a.ts);
  }

  subtasks(): SubtaskItem[] {
    const fromThreads: SubtaskItem[] = [];
    for (const snap of this.threadsMap.values()) {
      for (const item of snap.items) {
        if (item.kind === "subtask") fromThreads.push(item);
      }
    }
    return [...fromThreads, ...this.extraSubtasks].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  usage(filter: { range: UsageRange; machineId: MachineId | null; runtime: RuntimeLabel | null }): UsageSnapshot {
    const t = this.now();
    const buckets = makeDemoBuckets(filter.range, t, filter.machineId, filter.runtime);

    let totalCostUsd = 0;
    let totalTokens = 0;
    const runtimeTotals = new Map<RuntimeLabel, { cost: number; tokens: number }>();

    for (const bucket of buckets) {
      for (const [rt, cost] of Object.entries(bucket.byRuntimeCost) as [RuntimeLabel, number][]) {
        totalCostUsd += cost;
        const cur = runtimeTotals.get(rt) ?? { cost: 0, tokens: 0 };
        cur.cost += cost;
        runtimeTotals.set(rt, cur);
      }
      for (const [rt, toks] of Object.entries(bucket.byRuntimeTokens) as [RuntimeLabel, number][]) {
        totalTokens += toks;
        const cur = runtimeTotals.get(rt) ?? { cost: 0, tokens: 0 };
        cur.tokens += toks;
        runtimeTotals.set(rt, cur);
      }
    }

    // Calibrate default 30d unfiltered headline to an authentic realistic figure (~US$946.42)
    if (filter.range === "30d" && !filter.machineId && !filter.runtime && totalCostUsd > 0) {
      const scale = 946.42 / totalCostUsd;
      for (const bucket of buckets) {
        for (const rt of Object.keys(bucket.byRuntimeCost) as RuntimeLabel[]) {
          bucket.byRuntimeCost[rt] = Number(((bucket.byRuntimeCost[rt] ?? 0) * scale).toFixed(2));
          bucket.byRuntimeTokens[rt] = Math.round((bucket.byRuntimeTokens[rt] ?? 0) * scale);
        }
      }
      totalCostUsd = 946.42;
      totalTokens = Math.round(totalTokens * scale);
      for (const [rt, entry] of runtimeTotals.entries()) {
        runtimeTotals.set(rt, { cost: entry.cost * scale, tokens: Math.round(entry.tokens * scale) });
      }
    }

    const activeRuntimes = (["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]).filter(
      rt => !filter.runtime || filter.runtime === rt,
    );

    const claude = runtimeTotals.get("Claude Code") ?? { cost: 0, tokens: 0 };
    const codex = runtimeTotals.get("Codex") ?? { cost: 0, tokens: 0 };
    const agy = runtimeTotals.get("Antigravity") ?? { cost: 0, tokens: 0 };

    const rawModels: { model: string; runtime: RuntimeLabel; costUsd: number; tokens: number }[] = ([
      { model: "claude-sonnet-4-6", runtime: "Claude Code" as RuntimeLabel, costUsd: claude.cost * 0.68, tokens: Math.round(claude.tokens * 0.72) },
      { model: "gpt-5.4", runtime: "Codex" as RuntimeLabel, costUsd: codex.cost * 0.82, tokens: Math.round(codex.tokens * 0.78) },
      { model: "claude-opus-4-6", runtime: "Claude Code" as RuntimeLabel, costUsd: claude.cost * 0.32, tokens: Math.round(claude.tokens * 0.28) },
      { model: "gemini-2.5-pro", runtime: "Antigravity" as RuntimeLabel, costUsd: agy.cost, tokens: agy.tokens },
      { model: "gpt-5.4-mini", runtime: "Codex" as RuntimeLabel, costUsd: codex.cost * 0.18, tokens: Math.round(codex.tokens * 0.22) },
    ]).filter(m => m.costUsd > 0 || m.tokens > 0);

    const models: UsageModelRow[] = rawModels
      .map(m => ({
        ...m,
        costUsd: Number(m.costUsd.toFixed(2)),
        shareCost: totalCostUsd > 0 ? m.costUsd / totalCostUsd : 0,
        shareTokens: totalTokens > 0 ? m.tokens / totalTokens : 0,
      }))
      .sort((a, b) => b.costUsd - a.costUsd);

    const allLimits: QuotaLimitItem[] = [
      {
        id: "lim_codex_5h",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "codex",
        runtime: "Codex",
        windowLabel: "5 小时窗口",
        kind: "percent",
        remainingPct: 12,
        pacePct: 38,
        limited: false,
        resetAt: t + HOUR + 42 * MINUTE,
      },
      {
        id: "lim_agy_weekly",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "agy",
        runtime: "Antigravity",
        windowLabel: "周额度",
        kind: "percent",
        remainingPct: 41,
        pacePct: 52,
        limited: false,
        resetAt: t + 3 * DAY + 14 * HOUR,
      },
      {
        id: "lim_claude_5h",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "claude",
        runtime: "Claude Code",
        windowLabel: "5 小时窗口",
        kind: "percent",
        remainingPct: 68,
        pacePct: 50,
        limited: false,
        resetAt: t + 2 * HOUR + 35 * MINUTE,
      },
      {
        id: "lim_opencode_tokens",
        machineId: "dev_gpu_box_01",
        machineName: "gpu-box-01",
        runtimeId: "opencode",
        runtime: "OpenCode",
        windowLabel: "今日输入",
        kind: "tokens",
        tokenCount: 72513,
        tokenPeriodLabel: "今日",
      },
      {
        id: "lim_custom_relay",
        machineId: "dev_macbook_pro",
        machineName: "MacBook Pro",
        runtimeId: "custom",
        runtime: "自定义中转站",
        windowLabel: "账户余额",
        kind: "balance",
        balanceUsd: 42.8,
      },
    ];

    const filteredLimits = allLimits
      .filter(l => (!filter.machineId || l.machineId === filter.machineId) && (!filter.runtime || l.runtime === filter.runtime))
      .sort((a, b) => {
        const aWarn = a.kind === "percent" && (a.limited || (a.remainingPct ?? 100) <= 15) ? 0 : a.kind === "percent" ? 1 : 2;
        const bWarn = b.kind === "percent" && (b.limited || (b.remainingPct ?? 100) <= 15) ? 0 : b.kind === "percent" ? 1 : 2;
        if (aWarn !== bWarn) return aWarn - bWarn;
        return (a.remainingPct ?? 100) - (b.remainingPct ?? 100);
      });

    const sessions = filter.range === "24h" ? 18 : filter.range === "7d" ? 84 : filter.range === "90d" ? 688 : 241;
    const cacheRead = Math.round(totalTokens * 0.69);
    const cacheWrite = Math.round(totalTokens * 0.08);
    const output = Math.round(totalTokens * 0.14);
    const uncachedInput = Math.max(0, totalTokens - cacheRead - cacheWrite - output);

    return {
      range: filter.range,
      sessions: filter.machineId ? Math.max(1, Math.round(sessions * 0.58)) : sessions,
      activeRuntimes,
      totalCostUsd: Number(totalCostUsd.toFixed(2)),
      totalTokens,
      tokenSplit: {
        cacheRead,
        cacheWrite,
        output,
        uncachedInput,
        cacheSavingsUsd: Number((totalCostUsd * 0.41).toFixed(2)),
      },
      buckets,
      models,
      limits: filteredLimits,
      capabilities: {
        ranges: ["24h", "7d", "30d", "90d"],
        machineFilter: true,
        tokenSplitAvailable: true,
        cacheWriteAvailable: true,
        cacheSavingsAvailable: true,
      },
    };
  }

  devices(): DeviceRosterItem[] {
    return this.devicesList;
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private getThreadOrThrow(threadId: ThreadId): ThreadSnapshot {
    const snap = this.threadsMap.get(threadId);
    if (!snap) throw new Error(`Unknown thread: ${threadId}`);
    return snap;
  }

  async sendMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const ts = this.now();
    snap.items.push({
      kind: "user",
      id: `itm_u_${ts.toString(36)}`,
      md: text,
      ts,
      from: "这台设备",
      ...(attachments?.length
        ? {
            attachments: attachments.map(a => ({
              id: a.id,
              name: a.name,
              bytes: a.bytes,
              kind: a.kind,
              mime: a.mime,
              ...(a.previewUrl ? { previewUrl: a.previewUrl } : {}),
              ...(a.pastedText ? { pastedText: true } : {}),
            })),
          }
        : {}),
    });
    snap.summary.running = true;
    snap.summary.updatedAt = ts;
    snap.summary.unread = 0;
    snap.summary.lastPreview = text.slice(0, 60);

    const requestsPlan = /^\/plan\b/i.test(text.trim()) || /制定计划|先出计划|给一个计划/.test(text);
    const replyId = `itm_a_${(ts + 1).toString(36)}`;
    const assistantItem: TimelineItem = {
      kind: "assistant",
      id: replyId,
      md: requestsPlan
        ? "已按你的要求整理简短可编辑计划，确认一次后将在授权范围内连续执行："
        : "已收到指令，正在当前工作区按 Auto 模式直接执行…",
      streaming: true,
      ts: ts + 50,
    };
    snap.items.push(assistantItem);
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });

    const timer = setTimeout(() => {
      const current = this.threadsMap.get(threadId);
      if (!current) return;
      const item = current.items.find(i => i.id === replyId);
      if (item && item.kind === "assistant" && item.streaming) {
        if (requestsPlan) {
          item.md = "已整理精简执行计划，你可以直接编辑步骤或提出修改意见；点击「确认并执行」后将在当前授权范围内连续推进。";
          item.streaming = false;
          const mode = current.summary.location.permissionMode;
          const allowedModes: PermissionMode[] =
            mode === "read_only" ? ["read_only"]
            : mode === "approval_required" ? ["read_only", "approval_required"]
            : mode === "auto_edit" ? ["read_only", "approval_required", "auto_edit"]
            : ["read_only", "approval_required", "auto_edit", "full_access"];
          current.items.push({
            kind: "plan_review",
            id: `itm_plan_${this.now().toString(36)}`,
            machine: current.summary.location.machineName,
            runtime: current.summary.location.runtime,
            title: text.replace(/^\/plan\s*/i, "").trim().slice(0, 48) || "可执行计划",
            steps: [
              "梳理目标文件与调用链，定位核心改动边界。",
              "在当前工作区内按 Auto 模式完成代码修改与单测补充。",
              "运行测试与类型检查，汇总改动与验证结果。",
            ],
            allowedModes,
            currentMode: mode,
            state: "waiting",
            ts: this.now(),
          });
        } else {
          item.md = `已按「${PERMISSION_MODE_META[current.summary.location.permissionMode].shortLabel}」直接执行你的任务${attachments?.length ? `（含 ${attachments.length} 个附件）` : ""}：\n\n> ${text.slice(0, 120)}\n\n常规工作区编辑无需逐文件弹窗确认，已完成本轮处理。`;
          item.streaming = false;
        }
        current.summary.running = false;
        current.summary.updatedAt = this.now();
        this.recomputeSummary(current);
        this.emit({ type: "thread", threadId });
        this.emit({ type: "threads" });
      }
    }, 350);
    this.streamTimers.push(timer);
  }

  async steer(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const ts = this.now();
    snap.items.push({
      kind: "user",
      id: `itm_steer_${ts.toString(36)}`,
      md: text,
      steer: true,
      ts,
      from: "插话 · 这台设备",
      ...(attachments?.length
        ? {
            attachments: attachments.map(a => ({
              id: a.id,
              name: a.name,
              bytes: a.bytes,
              kind: a.kind,
              mime: a.mime,
            })),
          }
        : {}),
    });
    snap.summary.updatedAt = ts;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async queueMessage(threadId: ThreadId, text: string, attachments?: PendingAttachment[]): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.queued.push({
      id: `q_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text,
      createdAt: this.now(),
      ...(attachments?.length
        ? {
            attachments: attachments.map(a => ({
              id: a.id,
              name: a.name,
              bytes: a.bytes,
              kind: a.kind,
              mime: a.mime,
            })),
          }
        : {}),
    });
    this.emit({ type: "thread", threadId });
  }

  async editQueued(threadId: ThreadId, queuedId: string, text: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const entry = snap.queued.find(q => q.id === queuedId);
    if (entry) {
      entry.text = text;
      this.emit({ type: "thread", threadId });
    }
  }

  async removeQueued(threadId: ThreadId, queuedId: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.queued = snap.queued.filter(q => q.id !== queuedId);
    this.emit({ type: "thread", threadId });
  }

  async interrupt(threadId: ThreadId): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.running = false;
    for (const item of snap.items) {
      if (item.kind === "assistant" && item.streaming) {
        item.streaming = false;
        item.interrupted = true;
      }
    }
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, feedback?: string): Promise<ApprovalReceipt> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find((i): i is ApprovalItem => i.kind === "approval" && i.id === itemId);
    if (!item) throw new Error(`Unknown approval item: ${itemId}`);

    const at = this.now();
    const payload = new TextEncoder().encode(`bosun.demo.approve:${threadId}:${item.requestId}:${item.bindDigest}:${decision}:${at}`);
    const sig = b64u(ed25519Sign(this.signingDevice.sign.seed, payload));
    this.signedApprovalLog.push({ threadId, itemId, decision, sig });

    const receipt: ApprovalReceipt = {
      decision,
      by: "当前 Web 设备",
      at,
      signaturePreview: sig.slice(0, 12),
      ...(feedback ? { feedback } : {}),
    };

    item.state = decision === "decline" ? "declined" : "approved";
    item.receipt = receipt;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
    return receipt;
  }

  async answerQuestion(threadId: ThreadId, itemId: string, answer: QuestionAnswer | null): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "question" && i.id === itemId);
    if (!item || item.kind !== "question") return;
    const at = this.now();
    item.state = answer === null ? "skipped" : "answered";
    if (answer !== null) item.answer = answer;
    item.resolution = answer === null
      ? `已跳过 · ${formatClock(at)}`
      : `已由当前 Web 设备回答 · ${formatClock(at)}`;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async reviewPlan(
    threadId: ThreadId,
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "plan_review" && i.id === itemId);
    if (!item || item.kind !== "plan_review") return;
    const at = this.now();
    if (decision.start) {
      if (!item.allowedModes.includes(decision.mode)) {
        throw new Error("所选模式超出线程权限上限");
      }
      if (decision.steps && decision.steps.length > 0) {
        item.steps = decision.steps.map(s => s.trim()).filter(Boolean);
      }
      if (decision.decisions && item.decisions) {
        for (const d of item.decisions) {
          const picked = decision.decisions[d.id];
          if (picked !== undefined) {
            d.chosen = picked;
          }
        }
      }
      item.state = "approved";
      item.chosenMode = decision.mode;
      item.continuousAutoRun = true;
      item.stepStates = item.steps.map((_, idx) => (idx === 0 ? "running" : "pending"));
      item.resolution = `已一次确认 · 按「${PERMISSION_MODE_META[decision.mode].shortLabel}」连续执行（0 次逐步弹窗）· ${formatClock(at)}`;
      snap.summary.running = true;
      const timer = setTimeout(() => {
        const cur = this.threadsMap.get(threadId);
        if (!cur) return;
        const plan = cur.items.find(i => i.kind === "plan_review" && i.id === itemId);
        if (plan && plan.kind === "plan_review" && plan.state === "approved") {
          plan.stepStates = plan.steps.map(() => "done");
          plan.resolution = `已连续完成全部 ${plan.steps.length} 步（仅确认 1 次，0 次中途弹窗）· ${formatClock(this.now())}`;
          cur.summary.running = false;
          cur.summary.updatedAt = this.now();
          this.recomputeSummary(cur);
          this.emit({ type: "thread", threadId });
          this.emit({ type: "threads" });
        }
      }, 450);
      this.streamTimers.push(timer);
    } else {
      item.state = "declined";
      item.feedback = decision.feedback;
      item.resolution = `已发回重拟：${decision.feedback} · ${formatClock(at)}`;
    }
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async provideSecret(threadId: ThreadId, itemId: string, value: string, delivery: SecretDelivery): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "secret" && i.id === itemId);
    if (!item || item.kind !== "secret") return;
    // Never retain or log secret plaintext; digest only to simulate sealing to target machine.
    const tmp = new TextEncoder().encode(value);
    sha256(tmp).fill(0);
    tmp.fill(0);

    const at = this.now();
    item.state = "saved";
    item.deliveredMode = delivery;
    const modeLabel = delivery === "use" ? "HTTP 代理使用（Agent 不可见）" : delivery === "runtime_login" ? "运行时登录" : "0600 临时文件";
    item.resolution = `已加密送达 ${item.machine}（${modeLabel}）· ${formatClock(at)}`;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async declineSecret(threadId: ThreadId, itemId: string): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    const item = snap.items.find(i => i.kind === "secret" && i.id === itemId);
    if (!item || item.kind !== "secret") return;
    const at = this.now();
    item.state = "declined";
    item.resolution = `已拒绝提供 · ${formatClock(at)}`;
    snap.summary.updatedAt = at;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  private findSubtask(subtaskId: string): SubtaskItem | undefined {
    for (const snap of this.threadsMap.values()) {
      for (const item of snap.items) {
        if (item.kind === "subtask" && item.id === subtaskId) return item;
      }
    }
    return this.extraSubtasks.find(s => s.id === subtaskId);
  }

  async replyToSubtask(subtaskId: string, text: string): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    task.state = "running";
    task.summary = `已收到回复：${text.slice(0, 80)}`;
    delete task.pendingPrompt;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async approveSubtask(subtaskId: string, decision: "approve_once" | "decline"): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    task.state = decision === "approve_once" ? "running" : "cancelled";
    task.summary = decision === "approve_once" ? "已签名批准，正在继续执行" : "已拒绝并终止该子任务";
    delete task.pendingPrompt;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async cancelSubtask(subtaskId: string): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    task.state = "cancelled";
    task.phase = "cancelled";
    task.currentAction = "已手动停止";
    task.summary = "已手动停止子任务";
    task.canRetry = true;
    delete task.pendingPrompt;
    delete task.blockingReason;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async retrySubtask(subtaskId: string): Promise<void> {
    const task = this.findSubtask(subtaskId);
    if (!task) return;
    if (task.machineOnline === false) {
      task.blockingReason = `目标机器 ${task.machine} 仍离线，请先检查连接后再重试`;
      task.updatedAt = this.now();
      this.emit({ type: "subtasks" });
      this.emit({ type: "thread", threadId: task.parentThreadId });
      return;
    }
    task.attempt = (task.attempt ?? 1) + 1;
    task.state = "running";
    task.phase = "building";
    task.currentAction = `正在执行第 ${task.attempt} 次尝试…`;
    task.summary = `已重新派发第 ${task.attempt} 次尝试（${task.machine} · ${task.runtime}）`;
    delete task.errorDetail;
    delete task.blockingReason;
    task.canRetry = false;
    task.updatedAt = this.now();
    this.emit({ type: "subtasks" });
    this.emit({ type: "thread", threadId: task.parentThreadId });
  }

  async createThread(input: CreateThreadInput): Promise<ThreadId> {
    const machine = this.machinesList.find(m => m.id === input.machineId) ?? this.machinesList[0]!;
    const project = machine.projects.find(p => p.id === input.projectId);
    const meta = runtimeMeta(input.runtimeId);
    const ts = this.now();
    const id = `thr_${ts.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const title = input.text.trim().split("\n")[0]?.slice(0, 48) || "新建对话";

    const effectiveMode: PermissionMode = input.runtimeId === "agy"
      ? "approval_required"
      : (input.permissionMode ?? "auto_edit");

    const snap: ThreadSnapshot = {
      summary: {
        id,
        title,
        location: {
          machineId: machine.id,
          machineName: machine.name,
          runtimeId: input.runtimeId,
          runtime: meta.label,
          project: input.workspaceMode === "scratch" ? "临时目录" : project?.name ?? machine.projects[0]?.name ?? "未选择项目",
          ...(project ? { projectId: project.id } : {}),
          path: input.workspaceMode === "scratch" ? "" : project?.path ?? "",
          branch: input.workspaceMode === "worktree" ? `worktree/${id.slice(-4)}` : project?.branch ?? "main",
          workspaceMode: input.workspaceMode,
          model: input.model ?? "",
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.fast ? { fast: true } : {}),
          permissionMode: effectiveMode,
        },
        updatedAt: ts,
        badge: "running",
        unread: 0,
        messageCount: 1,
        waiting: [],
        running: false,
        lastPreview: title,
      },
      items: [],
      queued: [],
    };
    this.threadsMap.set(id, snap);
    this.emit({ type: "threads" });
    if (input.text.trim() || input.attachments?.length) {
      await this.sendMessage(id, input.text.trim() || "（附件）", input.attachments);
    }
    return id;
  }

  async setThreadModel(threadId: ThreadId, choice: ModelChoice): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.location.runtimeId = choice.runtimeId;
    snap.summary.location.runtime = choice.runtime;
    if (choice.model !== undefined) snap.summary.location.model = choice.model;
    if (choice.effort !== undefined) snap.summary.location.effort = choice.effort;
    else delete snap.summary.location.effort;
    if (choice.fast !== undefined) snap.summary.location.fast = choice.fast;
    else delete snap.summary.location.fast;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setThreadPermissionMode(threadId: ThreadId, mode: PermissionMode): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.location.permissionMode = mode;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async markThreadRead(threadId: ThreadId): Promise<void> {
    const snap = this.threadsMap.get(threadId);
    if (!snap || snap.summary.unread === 0) return;
    snap.summary.unread = 0;
    this.recomputeSummary(snap);
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setThreadPinned(threadId: ThreadId, pinned: boolean): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.pinned = pinned;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setThreadArchived(threadId: ThreadId, archived: boolean): Promise<void> {
    const snap = this.getThreadOrThrow(threadId);
    snap.summary.archived = archived;
    this.emit({ type: "thread", threadId });
    this.emit({ type: "threads" });
  }

  async setWorkspaceCleanup(machineId: MachineId, after: WorkspaceCleanupAfter): Promise<void> {
    const machine = this.machinesList.find(m => m.id === machineId);
    if (!machine) return;
    machine.workspaceCleanup = after;
    this.emit({ type: "machines" });
  }

  async refreshUsage(): Promise<void> {
    this.emit({ type: "usage" });
  }

  getWebPushCapability(): { supported: boolean; vapidPublicKey?: string } {
    return { supported: true };
  }

  async registerWebPush(subscription: WebPushRegistrationPayload | null): Promise<boolean> {
    this.lastWebPushPayload = subscription;
    return true;
  }

  getRegisteredWebPush(): WebPushRegistrationPayload | null {
    return this.lastWebPushPayload;
  }

  close(): void {
    for (const timer of this.streamTimers) clearTimeout(timer);
    this.streamTimers = [];
  }
}
