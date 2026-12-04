import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubOverview } from "@bosun/protocol";
import { newReadBudget, PreviewGitHub } from "../../apps/bosund/src/github-preview/provider";
import { mergeGate, summarizeChecks } from "../../apps/client/src/data/pr-panel";

const headSha = "b".repeat(40);
const overview: GitHubOverview = {
  kind: "pr", repo: "fixture/repo", number: 1, snapshot: "snapshot", fetchedAt: 0,
  summary: {
    title: "CI status transitions", body: "", bodyTruncated: false, state: "open", author: null,
    createdAt: 0, updatedAt: 0, draft: false, baseBranch: "main", headBranch: "feature",
    baseSha: "a".repeat(40), headSha, additions: 1, deletions: 0, changedFiles: 1,
  },
};
const at = (second: number) => new Date(Date.UTC(2026, 10, 27, 0, 0, second)).toISOString();
const status = (id: number, state: string, second: number, context = "deploy") =>
  ({ id, context, state, created_at: at(second), updated_at: at(second) });
type Status = ReturnType<typeof status>;

async function withStatusProvider(
  run: (
    capture: () => ReturnType<PreviewGitHub["section"]>,
    writeHistory: (statuses: Status[], afterFirstPage?: Status[]) => Promise<number>,
  ) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "bosun-preview-status-"));
  const executable = join(directory, "gh");
  const history = join(directory, "statuses.json");
  try {
    await Bun.write(executable, `#!${process.execPath}
const url = new URL(process.argv.at(-1), "https://api.github.com/");
const commit = "/repos/fixture/repo/commits/${headSha}";
const { statuses, afterFirstPage } = await Bun.file(${JSON.stringify(history)}).json();
const page = Number(url.searchParams.get("page"));
const size = Number(url.searchParams.get("per_page"));
const slice = rows => rows.slice((page - 1) * size, page * size);
let body;
if (url.pathname === commit + "/check-runs") {
  const run = { name: "deploy", status: "completed", conclusion: "success", completed_at: ${JSON.stringify(at(1))} };
  body = { total_count: 2, check_runs: slice([{ id: 1, ...run }, { id: 2, ...run }]) };
} else if (url.pathname === commit + "/statuses") {
  body = slice(statuses);
} else if (url.pathname === commit + "/status") {
  const records = page > 1 ? afterFirstPage ?? statuses : statuses;
  const latest = records.filter((row, index) =>
    records.findIndex(status => status.context.toLowerCase() === row.context.toLowerCase()) === index).reverse();
  const state = latest.some(row => row.state === "failure") ? "failure"
    : !latest.length || latest.some(row => row.state === "pending") ? "pending" : "success";
  body = { sha: ${JSON.stringify(headSha)}, total_count: latest.length, statuses: slice(latest), state };
} else {
  process.exit(1);
}
await Bun.write(Bun.stdout, "HTTP/2.0 200\\r\\n\\r\\n" + JSON.stringify(body));
`);
    chmodSync(executable, 0o700);
    const provider = new PreviewGitHub({ executable, env: { HOME: directory } });
    await run(() => {
      const until = Date.now() + 10_000;
      return provider.section(overview, "checks", overview.summary, newReadBudget(until, until));
    }, (statuses, afterFirstPage) => Bun.write(history, JSON.stringify({ statuses, afterFirstPage })));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("only the current commit status per context feeds PR check counts and the merge gate", async () => {
  await withStatusProvider(async (capture, writeHistory) => {
    const readChecks = async () => {
      const { rows, truncated } = await capture();
      if (!rows.every(row => "conclusion" in row)) throw new Error("expected check rows");
      const summary = summarizeChecks({ items: rows, more: false, truncated });
      const gate = mergeGate({
        overview, checks: { summary, error: false, stale: false }, offline: false, fresh: true, confirm: null,
      });
      return { ids: rows.map(row => row.id), summary, gate };
    };

    const pending = [status(2, "pending", 2), status(1, "success", 1, "security")];
    await writeHistory(pending);
    expect(await readChecks()).toMatchObject({
      ids: ["run:1", "run:2", "status:2", "status:1"],
      summary: { total: 4, passed: 3, pending: 1, failed: 0, complete: true },
      gate: { enabled: false, block: { kind: "checks_pending", count: 1 } },
    });

    await writeHistory([status(3, "success", 3), ...pending]);
    expect(await readChecks()).toMatchObject({
      ids: ["run:1", "run:2", "status:3", "status:1"],
      summary: { total: 4, passed: 4, pending: 0, failed: 0, complete: true },
      gate: { enabled: true, block: null },
    });
  });
});

test("a commit status that moves between pages cannot hide a pending context", async () => {
  await withStatusProvider(async (capture, writeHistory) => {
    const statuses = Array.from({ length: 26 }, (_, index) =>
      status(index + 1, index === 25 ? "pending" : "success", index + 1, "job/" + index)).reverse();
    const updated = [status(27, "success", 27, "Job/0"), ...statuses];
    await writeHistory(statuses, updated);
    await expect(capture()).rejects.toMatchObject({ code: "unavailable" });

    await writeHistory(updated);
    const retry = await capture();
    expect(retry.truncated).toBe(false);
    expect(retry.rows).toHaveLength(28);
    expect(retry.rows[2]).toMatchObject({ id: "status:27", name: "Job/0", status: "success" });
    expect(retry.rows[3]).toMatchObject({ id: "status:26", name: "job/25", status: "pending" });
  });
});
