import {
  GITHUB_PAGE_ROWS,
  type GitHubOverview,
  type GitHubPage,
  type GitHubPreview,
  type GitHubPreviewRequest,
  type GitHubSection,
  type GitHubSectionItems,
} from "@bosun/protocol";
import { CommandRejection } from "./command-rejection.ts";

export const DEMO_PULL_REQUEST_SHA = "a6".repeat(20);
const REPO = "bosun/bosun";

interface Fixture {
  overview: Omit<GitHubOverview, "snapshot" | "fetchedAt">;
  sections: { [Section in GitHubSection]?: GitHubSectionItems[Section][] };
}

const actor = (login: string) => ({ login });

const PATCH = `diff --git a/apps/push/src/webpush.ts b/apps/push/src/webpush.ts
--- a/apps/push/src/webpush.ts
+++ b/apps/push/src/webpush.ts
@@ -12,10 +12,14 @@ export async function encrypt(payload: Uint8Array, subscription: Subscription)
 const salt = crypto.getRandomValues(new Uint8Array(16));
 const shared = await deriveShared(subscription.p256dh, keys.privateKey);
-const info = concat(encoder.encode("Content-Encoding: aesgcm\\0"), context);
-const nonce = await hkdf(salt, shared, info, 12);
+const info = encoder.encode("Content-Encoding: aes128gcm\\0");
+const key = await hkdf(salt, shared, info, 16);
+const nonce = await hkdf(salt, shared, encoder.encode("Content-Encoding: nonce\\0"), 12);
 const record = concat(payload, new Uint8Array([2]));
-return { salt, body: await seal(key, nonce, record) };
+// The header of aes128gcm carries the salt and the key, so no other header is needed.
+const header = concat(salt, recordSize(4096), new Uint8Array([keys.publicKey.length]), keys.publicKey);
+return concat(header, await seal(key, nonce, record));
 }
`;

const TEST_PATCH = `diff --git a/apps/push/src/webpush.test.ts b/apps/push/src/webpush.test.ts
new file mode 100644
--- /dev/null
+++ b/apps/push/src/webpush.test.ts
@@ -0,0 +1,6 @@
+import { expect, test } from "bun:test";
+import { encrypt } from "./webpush.ts";
+
+test("the body starts with its salt", async () => {
+  expect((await encrypt(new Uint8Array(4), subscription)).length).toBeGreaterThan(86);
+});
`;

function pullRequest(now: number): Fixture {
  const ago = (minutes: number) => now - minutes * 60_000;
  const run = (id: number, name: string, conclusion: string, ended: number, seconds: number, workflow = "ci") => {
    const at = ago(ended);
    return { id: `run:${id}`, name, status: "completed", conclusion, at, startedAt: at - seconds * 1000, completedAt: at, workflow, url: `https://github.com/${REPO}/runs/${9000 + id}` };
  };
  return {
    overview: {
      kind: "pr", repo: REPO, number: 412,
      summary: {
        title: "Web Push 改用 aes128gcm",
        body: [
          "旧的 `aesgcm` 已经从标准里移除，Safari 收不到通知。这个 PR 换成 `aes128gcm`，并让通知直接打开对应的审批。", "",
          "- 加密只留一条路径，旧的头不再发送", "- 通知里只有事件类型，没有命令内容", "",
          "#### 测试", "", "- [x] `bun test apps/push`", "- [ ] iPhone 上点通知打开审批",
        ].join("\n"),
        bodyTruncated: false, state: "open", author: actor("demo-agent"), createdAt: ago(190), updatedAt: ago(6),
        draft: false, baseBranch: "main", headBranch: "feat/web-push", baseSha: "b".repeat(40), headSha: DEMO_PULL_REQUEST_SHA,
        additions: 13, deletions: 3, changedFiles: 3,
      },
    },
    sections: {
      checks: [
        run(1, "lint", "success", 30, 38),
        run(2, "test-linux", "success", 26, 252),
        run(4, "relay-image", "success", 20, 115, "release"),
        { id: "run:5", name: "package-macos", status: "in_progress", conclusion: null, at: now - 72_000, startedAt: now - 72_000, completedAt: null, workflow: "release", url: `https://github.com/${REPO}/runs/9005` },
      ],
      reviews: [{ id: "review:r1", author: actor("demo-reviewer"), state: "APPROVED", body: "加密部分看过了，没有问题。", bodyTruncated: false, at: ago(20) }],
      comments: [
        { id: "conversation:1", source: "conversation", author: actor("demo-agent"), body: "可以看了。对应 #398。", bodyTruncated: false, at: ago(180), path: null, line: null },
        { id: "conversation:2", source: "conversation", author: actor("demo-reviewer"), body: "在 `Safari 17` 上试过，能收到通知。等 `package-macos` 跑完就合并。", bodyTruncated: false, at: ago(8), path: null, line: null },
      ],
      timeline: [
        { id: "event:c1", event: "committed", actor: null, at: ago(188) },
        { id: "event:1", event: "commented", actor: actor("demo-agent"), at: ago(180) },
        { id: "event:l1", event: "labeled", actor: actor("demo-reviewer"), at: ago(120) },
        { id: "event:c2", event: "committed", actor: null, at: ago(40) },
        { id: "event:r1", event: "reviewed", actor: actor("demo-reviewer"), at: ago(20) },
        { id: "event:2", event: "commented", actor: actor("demo-reviewer"), at: ago(8) },
      ],
      files: [
        { path: "apps/push/src/webpush.ts", previousPath: null, status: "modified", additions: 7, deletions: 3 },
        { path: "apps/push/src/webpush.test.ts", previousPath: null, status: "added", additions: 6, deletions: 0 },
        { path: "apps/web/public/icon-push.png", previousPath: null, status: "added", additions: 0, deletions: 0 },
      ],
      diff: [
        { path: "apps/push/src/webpush.ts", state: "complete", patch: PATCH },
        { path: "apps/push/src/webpush.test.ts", state: "complete", patch: TEST_PATCH },
        { path: "apps/web/public/icon-push.png", state: "binary", patch: null },
      ],
    },
  };
}

function issue(now: number): Fixture {
  const ago = (minutes: number) => now - minutes * 60_000;
  return {
    overview: {
      kind: "issue", repo: REPO, number: 398,
      summary: {
        title: "Safari 收不到推送通知",
        body: ["桌面版 Safari 17 订阅成功，但一直没有通知。", "", "- [x] 找到原因：`aesgcm` 已经不支持", "- [ ] 换成 `aes128gcm`", "- [ ] 在 iPhone 上验证"].join("\n"),
        bodyTruncated: false, state: "open", author: actor("demo-reviewer"), createdAt: ago(3000), updatedAt: ago(200),
      },
    },
    sections: {
      comments: [{ id: "conversation:1", source: "conversation", author: actor("demo-agent"), body: "原因是编码方式。修复在 #412。", bodyTruncated: false, at: ago(200), path: null, line: null }],
      timeline: [
        { id: "event:1", event: "labeled", actor: actor("demo-reviewer"), at: ago(2990) },
        { id: "event:2", event: "assigned", actor: actor("demo-reviewer"), at: ago(2980) },
        { id: "event:3", event: "cross-referenced", actor: actor("demo-agent"), at: ago(200) },
      ],
    },
  };
}

/** What a demo machine reads from GitHub. */
export async function demoGitHubPreview(request: GitHubPreviewRequest, now: number, merged: boolean): Promise<GitHubPreview> {
  await new Promise(resolve => setTimeout(resolve, 250));
  const { kind, repo, number } = request;
  const fixture = repo !== REPO ? undefined : kind === "pr" && number === 412 ? pullRequest(now) : kind === "issue" && number === 398 ? issue(now) : undefined;
  if (!fixture) throw new CommandRejection("not_found", "找不到");
  if (request.op === "github.preview") {
    const overview = { ...fixture.overview, snapshot: `demo-${now}`, fetchedAt: now } as GitHubOverview;
    if (merged && overview.kind === "pr") overview.summary.state = "merged";
    return overview;
  }
  const { section, snapshot, cursor } = request;
  const from = Number(cursor ?? 0);
  const rows = fixture.sections[section] ?? [];
  const next = from + GITHUB_PAGE_ROWS < rows.length ? String(from + GITHUB_PAGE_ROWS) : null;
  return { kind, repo, number, snapshot, fetchedAt: now, section, cursor, next, truncated: false, items: rows.slice(from, from + GITHUB_PAGE_ROWS) } as GitHubPage;
}
