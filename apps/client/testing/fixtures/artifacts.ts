// Realistic Artifacts fixture data and FakeDataSource subclass for headless and real-window macOS tests.
import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import type { ArtifactHostModule, ArtifactSourcePort, ArtifactStorageStore } from "../../src/data/artifacts";
import type { ArtifactItem, TimelineItem } from "../../src/data/types";
import { FakeDataSource } from "./fake";

const enc = new TextEncoder();

export const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>支付回调延迟诊断</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: var(--font-sans, -apple-system, sans-serif);
      background: var(--background, #fbfaf9);
      color: var(--text-body, #1d1d1c);
      line-height: 1.5;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 18px;
      font-weight: 500;
      color: var(--text-title, #161616);
    }
    .sub {
      margin: 0 0 16px;
      font-size: 13px;
      color: var(--text-description, #7a6f6b);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .card {
      background: var(--surface, #ffffff);
      border: 1px solid var(--border, #e5ddd8);
      border-radius: 12px;
      padding: 12px 14px;
    }
    .label {
      font-size: 12px;
      color: var(--text-description, #7a6f6b);
      margin-bottom: 4px;
    }
    .val {
      font-size: 20px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      color: var(--text-title, #161616);
    }
    .delta-bad { font-size: 12px; color: var(--danger, #b9241c); }
    .delta-ok { font-size: 12px; color: var(--success, #00b489); }
    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 12px;
    }
    button {
      border: 1px solid var(--border, #e5ddd8);
      border-radius: 9999px;
      padding: 7px 14px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      background: var(--surface, #ffffff);
      color: var(--text-title, #161616);
    }
    button.primary {
      background: var(--primary, #1d1d1c);
      color: var(--background, #ffffff);
      border-color: transparent;
    }
    #status {
      font-size: 12px;
      color: var(--text-description, #7a6f6b);
      margin-top: 10px;
    }
  </style>
</head>
<body>
  <h1>支付回调延迟诊断</h1>
  <p class="sub">近 15 分钟 · checkout-callback 服务 · 对比基线 7 日均值</p>
  <div class="grid">
    <div class="card">
      <div class="label">P95 延迟</div>
      <div class="val">1,420 ms</div>
      <div class="delta-bad">+380% vs 295 ms</div>
    </div>
    <div class="card">
      <div class="label">连接池等待</div>
      <div class="val">892 ms</div>
      <div class="delta-bad">占总耗时 62.8%</div>
    </div>
    <div class="card">
      <div class="label">错误率</div>
      <div class="val">0.42%</div>
      <div class="delta-ok">低于 1% 阈值</div>
    </div>
  </div>
  <div class="card">
    <div class="label">建议修复方案</div>
    <div>方案 B：将 webhook-worker 连接池超时从 8s 回调至 3s，并启用幂等重试退避。</div>
    <div class="actions">
      <button id="btn-reply" class="primary" type="button">采纳方案 B 并回复会话</button>
      <button id="btn-save" type="button">记住筛选状态</button>
    </div>
    <div id="status">就绪</div>
  </div>
  <script>
    (function () {
      var status = document.getElementById("status");
      var saved = localStorage.getItem("selected_plan");
      if (saved) status.textContent = "已恢复本地选择：" + saved;

      document.getElementById("btn-save").addEventListener("click", function () {
        localStorage.setItem("selected_plan", "plan-B");
        status.textContent = "已写入本地状态：plan-B";
      });

      document.getElementById("btn-reply").addEventListener("click", function () {
        status.textContent = "正在发送回复…";
        window.bosun.reply({
          text: "采纳方案 B：将连接池超时回调至 3s",
          data: { plan: "B", timeoutMs: 3000 }
        }).then(function (res) {
          localStorage.setItem("selected_plan", "plan-B");
          status.textContent = "已送达会话（" + res.disposition + "）";
        }).catch(function (err) {
          status.textContent = "发送失败：" + (err && err.message || "unknown");
        });
      });

      if (location.search.indexOf("autoreply=1") !== -1) {
        setTimeout(function () { document.getElementById("btn-reply").click(); }, 150);
      }
    })();
  </script>
</body>
</html>`;

export const RUNBOOK_MARKDOWN = `# 回滚预案清单

## 变更范围
- 恢复 \`webhook-worker\` 连接池超时配置为 \`3000ms\`
- 保持幂等键校验与死信队列消费逻辑不变

## 验证命令
\`\`\`bash
curl -sSf http://127.0.0.1:8080/healthz
\`\`\`

## 回滚后观测指标
1. P95 延迟在 5 分钟内回落至 350 ms 以下
2. 连接池等待队列长度归零
`;

/** Builds a minimal valid POSIX ustar archive in memory for testing zero-extraction `site` rendering. */
export function buildTestTar(entries: { name: string; content: string }[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const data = enc.encode(entry.content);
    const header = new Uint8Array(512);
    header.set(enc.encode(entry.name), 0);
    header.set(enc.encode("0000644\0"), 100);
    header.set(enc.encode("0000000\0"), 108);
    header.set(enc.encode("0000000\0"), 116);
    header.set(enc.encode(`${data.byteLength.toString(8).padStart(11, "0")}\0`), 124);
    header.set(enc.encode("00000000000\0"), 136);
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.set(enc.encode("ustar\0"), 257);
    header.set(enc.encode("00"), 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    blocks.push(header);
    const paddedLen = Math.ceil(data.byteLength / 512) * 512;
    const body = new Uint8Array(paddedLen);
    body.set(data, 0);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.byteLength;
  }
  return out;
}

const SITE_TAR = buildTestTar([
  {
    name: "index.html",
    content: `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:20px;font-family:var(--font-sans,sans-serif);background:var(--background,#fbfaf9);color:var(--text-body,#1d1d1c);}h1{font-size:17px;font-weight:500;color:var(--text-title,#161616);margin:0 0 10px;}pre{background:var(--surface,#fff);border:1px solid var(--border,#ddd);border-radius:12px;padding:12px;font-size:12px;}</style></head><body><h1>调用链瀑布图</h1><pre id="out">加载中…</pre><script>fetch("./data.json").then(function(r){return r.json()}).then(function(d){document.getElementById("out").textContent="spans="+d.spans+" total="+d.totalMs+"ms";});</script></body></html>`,
  },
  { name: "data.json", content: JSON.stringify({ spans: 14, totalMs: 1420 }) },
]);

const bytesByArtifact: Record<string, Uint8Array> = {
  art_dashboard: enc.encode(DASHBOARD_HTML),
  art_site: SITE_TAR,
  art_notes: enc.encode(RUNBOOK_MARKDOWN),
};

function makeArtifact(id: string, overrides: Partial<ArtifactItem>): ArtifactItem {
  const bytes = bytesByArtifact[id];
  const digest = bytes ? b64u(sha256(bytes)) : b64u(new Uint8Array(32).fill(9));
  return {
    kind: "artifact",
    id,
    artifact: id,
    version: 1,
    state: "active",
    title: id,
    artifactKind: "html",
    bytes: bytes?.byteLength ?? 0,
    sha256: digest,
    blob: digest,
    fileKey: b64u(new Uint8Array(32).fill(7)),
    replies: false,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

export const FIXTURE_ARTIFACTS: ArtifactItem[] = [
  makeArtifact("art_dashboard", {
    title: "支付回调延迟诊断",
    artifactKind: "html",
    version: 2,
    replies: true,
    updatedAt: 1_760_000_030_000,
  }),
  makeArtifact("art_site", {
    title: "调用链瀑布图",
    artifactKind: "site",
    entry: "index.html",
    files: 2,
    version: 1,
    replies: false,
    updatedAt: 1_760_000_020_000,
  }),
  makeArtifact("art_notes", {
    title: "回滚预案清单",
    artifactKind: "markdown",
    version: 1,
    replies: false,
    updatedAt: 1_760_000_010_000,
  }),
  makeArtifact("art_removed", {
    title: "旧版诊断草稿",
    artifactKind: "html",
    version: 1,
    state: "deleted",
    deletedBy: "dev_mac_1",
    replies: false,
    updatedAt: 1_760_000_005_000,
  }),
];

export interface ArtifactFixtureOptions {
  host?: ArtifactHostModule;
  storage?: ArtifactStorageStore;
  failLoad?: () => boolean;
  onReply?: (input: { threadId: string; artifact: string; version: number; text?: string; data?: unknown }) => void;
  onDelete?: (threadId: string, artifactId: string) => void;
  autoReplyHtml?: boolean;
}

export class ArtifactFixtureSource extends FakeDataSource {
  readonly artifacts: ArtifactSourcePort;
  readonly deleted = new Set<string>();
  readonly replies: { threadId: string; artifact: string; version: number; text?: string; data?: unknown }[] = [];

  constructor(opts: ArtifactFixtureOptions = {}) {
    const htmlBytes = enc.encode(
      opts.autoReplyHtml
        ? DASHBOARD_HTML.replace("location.search.indexOf(\"autoreply=1\") !== -1", "true")
        : DASHBOARD_HTML,
    );
    const localBlobs: Record<string, Uint8Array> = {
      ...bytesByArtifact,
      art_dashboard: htmlBytes,
    };
    const dashboardSha = b64u(sha256(htmlBytes));

    super({
      connectDelayMs: 0,
      timelineFixture: (thread, items) => {
        if (thread !== "t-pay") return items;
        const seeded: TimelineItem[] = FIXTURE_ARTIFACTS.map((entry) =>
          entry.artifact === "art_dashboard"
            ? { ...entry, bytes: htmlBytes.byteLength, sha256: dashboardSha, blob: dashboardSha }
            : entry,
        );
        const viaUser: TimelineItem = {
          kind: "user",
          id: "msg-via-art",
          md: "采纳方案 B：将连接池超时回调至 3s",
          via: { kind: "artifact", artifact: "art_dashboard", version: 2 },
        };
        return [...items, ...seeded, viaUser];
      },
    });

    this.artifacts = {
      account: "acc_fixture",
      ...(opts.host && { host: opts.host }),
      ...(opts.storage && { storage: opts.storage }),
      loadBytes: async (_threadId, artifact) => {
        if (opts.failLoad?.()) throw new Error("unavailable");
        const found = localBlobs[artifact.artifact];
        if (!found) throw new Error("not_found");
        return found;
      },
      reply: async (threadId, input) => {
        if (this.deleted.has(input.artifact)) {
          return { ok: false, reason: "artifact_deleted" };
        }
        this.replies.push({ threadId, ...input });
        opts.onReply?.({ threadId, ...input });
        return { ok: true, outcome: "accepted", disposition: "dispatched", item: `msg_reply_${this.replies.length}` };
      },
      delete: async (threadId, artifactId) => {
        this.deleted.add(artifactId);
        opts.onDelete?.(threadId, artifactId);
      },
    };
  }
}
