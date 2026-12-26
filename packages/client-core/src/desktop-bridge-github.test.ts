import { expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";
import type { GitHubPreviewPanel } from "./github/previews.ts";

const SHA = "a".repeat(40);
const CHALLENGE = "0b8b1c1e-8f43-4c1e-9d3f-0123456789ab";
const TARGET = { kind: "pr", repo: "acme/app", number: 7 } as const;
const MERGE = { repo: "acme/app", number: 7, expectedHeadSha: SHA };
const machine = `dev_${"m".repeat(26)}`;
const thread = `thr_${"t".repeat(26)}`;
const overview = {
  ...TARGET, snapshot: "snap_1", fetchedAt: Date.now(),
  summary: {
    title: "Lock rows", body: "Why", bodyTruncated: false, state: "open", author: { login: "ada" }, createdAt: 1, updatedAt: 2, draft: false,
    baseBranch: "main", headBranch: "fix", baseSha: "b".repeat(40), headSha: SHA, additions: 1, deletions: 0, changedFiles: 1,
  },
};

type Command = Record<string, unknown> & { op: string };
type Reply = { answer: object } | { refused: object };

/** The app, with one thread whose branch has a pull request. */
function app(answer: (command: Command) => Reply, { online = true, check = "SUCCESS" } = {}) {
  const sent: Command[] = [];
  const settings = new Map<string, unknown>();
  const pullRequest = {
    ts: 1,
    data: { syncError: null, snapshot: { url: "https://github.com/Acme/app/pull/7", title: "Lock rows", state: "OPEN", draft: false, headSha: SHA, checks: [{ name: "ci", state: check }] } },
  };
  const state = {
    connectionState: "connected", authState: { kind: "signed_in", account_id: "acc_1", device_id: "dev_1", email: "a@b.c" }, toasts: [],
    machines: [{ id: machine, name: "Mac", platform: "darwin", online, isLocal: false, lastSeenMs: 1, runtimes: [], supportsCheckoutDetails: true }],
    projects: [{ id: "prj_a", machineId: machine, name: "a", path: "/a" }],
    threads: [{ id: thread, title: "One", machineId: machine, machineName: "Mac", projectId: "prj_a", runtime: "claude", permissionMode: "auto_edit",
      workspaceMode: "shared", badge: "done", unreadCount: 0, pendingAttentionCount: 0, pinned: false, archived: false, preview: "", updatedAtMs: 1, pullRequest }],
  };
  const snapshot = { state, threadDetails: {}, artifactPreviews: {} } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1];
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "test_token", client: "bosun-desktop", accountSettings: true }, snapshot, {
      fetchImpl: async (input, init) => {
        if (!String(input).endsWith("/action")) return new Response("", { status: 503 });
        const action = JSON.parse(String(init!.body)) as { kind: string; threadId: string; command: Command; key: string; value: unknown };
        if (action.kind === "accountSetting") return Response.json({ ok: true, outcome: { value: settings.get(action.key) ?? null } });
        if (action.kind === "replaceAccountSetting") {
          settings.set(action.key, action.value);
          return Response.json({ ok: true, outcome: { replaced: true } });
        }
        expect(action).toMatchObject({ kind: "githubCommand", threadId: thread, command: { thread } });
        sent.push(action.command);
        const reply = answer(action.command);
        return "refused" in reply
          ? Response.json({ ok: false, error: "refused", ...reply.refused }, { status: 400 })
          : Response.json({ ok: true, outcome: { kind: "machineAnswer", answer: { thread, ...reply.answer } } });
      },
    },
  );
  return { bridge, sent, settings };
}

const settled = async (panel: GitHubPreviewPanel) => {
  for (let n = 0; n < 200 && !["ready", "error", "stale"].includes(panel.state().status); n++) await Bun.sleep(2);
  return panel.state();
};

test("the app reads a pull request through the thread's machine and keeps it", async () => {
  const { bridge, sent, settings } = app(() => ({ answer: { githubPreview: overview } }));
  expect(bridge.threads()[0]!.pullRequest).toMatchObject({ number: 7, state: "checks_passed", record: { headSha: SHA, checksPassed: true } });
  const panel = bridge.githubPreviews!.open(thread, TARGET);
  expect(await settled(panel)).toMatchObject({ status: "ready", overview: { summary: { title: "Lock rows" } } });
  expect(sent.map(({ op }) => op)).toEqual(["github.preview"]);
  for (let n = 0; n < 100 && !JSON.stringify([...settings]).includes("Lock rows"); n++) await Bun.sleep(2);
  expect(JSON.stringify([...settings])).toContain("Lock rows");
  bridge.close();
});

test("a refusal of the machine says when to ask again", async () => {
  const retryAt = Date.now() + 60_000;
  const { bridge } = app(() => ({ refused: { code: "rate_limited", retryAt, detail: null } }));
  expect((await settled(bridge.githubPreviews!.open(thread, TARGET))).error).toEqual({ code: "rate_limited", retryAt });
  bridge.close();
});

test("nothing is asked of a machine that is offline", async () => {
  const { bridge, sent } = app(() => ({ answer: {} }), { online: false });
  expect((await settled(bridge.githubPreviews!.open(thread, TARGET))).error).toMatchObject({ code: "machine_offline" });
  expect(sent).toEqual([]);
  bridge.close();
});

test("a merge names the commit and the challenge of the machine", async () => {
  const { bridge, sent } = app(({ op }) => ({
    answer: op === "pr.mergeTarget"
      ? { pr: { op: "pr.merge", thread, repo: "acme/app", number: 7, method: "squash", expectedHeadSha: SHA, challenge: CHALLENGE } }
      : { pr: { status: "merged", commit: "c".repeat(40) } },
  }));
  expect(await bridge.mergePullRequest(thread, MERGE)).toBe(true);
  expect(sent.map(({ op, challenge }) => [op, challenge])).toEqual([["pr.mergeTarget", undefined], ["pr.merge", CHALLENGE]]);
  bridge.close();

  const running = app(() => ({ answer: {} }), { check: "PENDING" });
  expect(await running.bridge.mergePullRequest(thread, MERGE)).toBe(false);
  expect(running.sent).toEqual([]);
  running.bridge.close();
});

test("a merge without an answer is not called failed", async () => {
  const { bridge } = app(({ op }) => (op === "pr.mergeTarget"
    ? { answer: { pr: { op: "pr.merge", thread, repo: "acme/app", number: 7, method: "squash", expectedHeadSha: SHA, challenge: CHALLENGE } } }
    : { refused: { code: "timeout" } }));
  await expect(bridge.mergePullRequest(thread, MERGE)).rejects.toMatchObject({ code: "delivery_unknown" });
  bridge.close();
});

test("a refused checkout says why", async () => {
  const { bridge, sent } = app(() => ({ refused: { code: "unsupported", detail: "partial_clone" } }));
  await expect(bridge.checkoutPullRequest(thread, machine, MERGE)).rejects.toMatchObject({ code: "unsupported", detail: "partial_clone" });
  expect(sent[0]).toMatchObject({ op: "pr.checkout", refusalDetails: true, expectedHeadSha: SHA });
  await expect(bridge.checkoutPullRequest(thread, "dev_other", MERGE)).rejects.toMatchObject({ code: "stale" });
  expect(sent).toHaveLength(1);
  bridge.close();
});
