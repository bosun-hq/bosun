import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs"; // no Bun-native temp dir or chmod helper
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubPrSummary } from "@bosun/protocol";
import { PreviewGitHub, newReadBudget } from "./provider.ts";

const headSha = "b".repeat(40);
const summary: GitHubPrSummary = {
  title: "Fixture", body: "", bodyTruncated: false, state: "open", author: null, createdAt: 0, updatedAt: 0,
  draft: false, baseBranch: "main", headBranch: "fixture", baseSha: "a".repeat(40), headSha,
  additions: 0, deletions: 0, changedFiles: 0,
};

async function captureChecks(
  runCount: number, statusCount: number, options: { links?: boolean; badStatuses?: boolean; runCapHeaders?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-check-pagination-"));
  try {
    const file = join(dir, "fixture-gh");
    const calls = join(dir, "calls");
    await Bun.write(file, `#!${process.execPath}
const endpoint = process.argv.at(-1);
const match = /^repos\\/fixture\\/repo\\/commits\\/${headSha}\\/(check-runs|status)\\?per_page=(\\d+)&page=(\\d+)$/.exec(endpoint);
if (!match) process.exit(1);
const [, source, size, page] = match;
const log = Bun.file(${JSON.stringify(calls)});
await Bun.write(log, await log.text().catch(() => "") + source + ":" + size + ":" + page + "\\n");
const runs = source === "check-runs";
const total = runs ? ${runCount} : ${statusCount};
const offset = Number(size) * (Number(page) - 1);
const items = Array.from({ length: Math.max(0, Math.min(Number(size), total - offset)) }, (_, index) => {
  const id = offset + index + 1;
  return runs ? { id, name: "run-" + id, status: "completed", conclusion: "success" }
    : { id, context: "status-" + id, state: "failure", created_at: "2026-11-27T00:00:00Z" };
});
const body = runs ? { total_count: total, check_runs: items }
  : ${options.badStatuses === true} ? {} : { total_count: total, statuses: items };
const links = [];
const next = offset + items.length < total;
if (${options.links === true}) {
  const linkPath = endpoint.replace("repos/fixture/repo/", "repositories/123/");
  if (next) links.push('<https://api.github.com/' + linkPath.replace(/page=\\d+$/, "page=" + (Number(page) + 1)) + '>; rel="next"');
  if (Number(page) > 1) links.push('<https://api.github.com/' + linkPath.replace(/page=\\d+$/, "page=" + (Number(page) - 1)) + '>; rel="prev"');
}
let headers = links.length ? "Link: " + links.join(", ") + "\\r\\n" : "";
const runCapHeaders = ${JSON.stringify(options.runCapHeaders ?? null)};
if (runs && page === "8" && runCapHeaders !== null) headers = runCapHeaders;
await Bun.write(Bun.stdout, "HTTP/2.0 200\\r\\n" + headers + "\\r\\n" + JSON.stringify(body));
`);
    chmodSync(file, 0o700);
    const provider = new PreviewGitHub({ executable: file, env: { HOME: dir } });
    const now = Date.now();
    const result = await provider.section({ kind: "pr", repo: "fixture/repo", number: 1 }, "checks", summary,
      newReadBudget(now + 60_000, now + 60_000));
    return { ...result, calls: (await Bun.file(calls).text()).trim().split("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each([
  { statuses: 0, truncated: false },
  { statuses: 1, truncated: true },
])("200 check runs with $statuses commit statuses probe for omitted rows", async ({ statuses, truncated }) => {
  const result = await captureChecks(200, statuses, { links: true });
  expect(result.rows).toHaveLength(200);
  expect(result.rows.at(-1)).toMatchObject({ id: "run:200" });
  expect(result.truncated).toBe(truncated);
  expect(result.calls).toHaveLength(10);
  expect(result.calls.slice(-3)).toEqual(["check-runs:25:8", "check-runs:25:9", "status:1:1"]);
});

test("a check-run page beyond the cap makes the retained runs incomplete", async () => {
  const result = await captureChecks(201, 1);
  expect(result.rows).toHaveLength(200);
  expect(result.rows.at(-1)).toMatchObject({ id: "run:200" });
  expect(result.truncated).toBe(true);
  expect(result.calls).toHaveLength(9);
  expect(result.calls.at(-1)).toBe("check-runs:25:9");
});

const runLink = (page: number, relation: string) =>
  `<https://api.github.com/repos/fixture/repo/commits/${headSha}/check-runs?per_page=25&page=${page}>; rel="${relation}"`;
const nextRunPage = runLink(9, "next");
const lastRunPage = runLink(9, "last");

test.each([
  { shape: "prev points ahead", link: runLink(9, "prev") },
  { shape: "last uses a different page size", link: runLink(8, "last").replace("per_page=25", "per_page=26") },
])("a full run page probes its fixed next page when $shape", async ({ link }) => {
  const result = await captureChecks(201, 0, { links: true, runCapHeaders: `Link: ${link}\r\n` });
  expect(result.rows).toHaveLength(200);
  expect(result.truncated).toBe(true);
  expect(result.calls.at(-1)).toBe("check-runs:25:9");
});

test.each([
  { order: "next first", headers: `Link: ${nextRunPage}\r\nlInK: ${lastRunPage}\r\n` },
  { order: "last first", headers: `Link: ${lastRunPage}\r\nLink: ${nextRunPage}\r\n` },
])("split pagination links retain next with $order", async ({ headers }) => {
  const result = await captureChecks(201, 0, { links: true, runCapHeaders: headers });
  expect(result.rows).toHaveLength(200);
  expect(result.rows.at(-1)).toMatchObject({ id: "run:200" });
  expect(result.truncated).toBe(true);
  expect(result.calls).toHaveLength(8);
  expect(result.calls.at(-1)).toBe("check-runs:25:8");
});

test.each([
  { shape: "unclosed relation", headers: `Link: ${nextRunPage.slice(0, -1)}\r\n` },
  { shape: "invalid field before a terminal link", headers: `Link: bogus\r\nLink: ${runLink(8, "last")}\r\n` },
  { shape: "last page ahead without next", headers: `Link: ${lastRunPage}\r\n` },
])("a $shape at the run cap cannot certify completeness", async ({ headers }) => {
  await expect(captureChecks(201, 0, { links: true, runCapHeaders: headers })).rejects
    .toMatchObject({ code: "unavailable" });
});

test.each([
  { runs: 175, statuses: 25, lastStatus: 25, truncated: false, linked: false, statusPages: 2 },
  { runs: 175, statuses: 26, lastStatus: 25, truncated: true, linked: false, statusPages: 2 },
  { runs: 175, statuses: 26, lastStatus: 25, truncated: true, linked: true, statusPages: 1 },
  { runs: 173, statuses: 27, lastStatus: 27, truncated: false, linked: true, statusPages: 2 },
  { runs: 173, statuses: 28, lastStatus: 27, truncated: true, linked: true, statusPages: 2 },
])("combines $runs runs and $statuses statuses with links=$linked", async ({ runs, statuses, lastStatus, truncated, linked, statusPages }) => {
  const result = await captureChecks(runs, statuses, { links: linked });
  expect(result.rows).toHaveLength(200);
  expect(result.rows.at(-1)).toMatchObject({ id: `status:${lastStatus}`, conclusion: "failure" });
  expect(result.truncated).toBe(truncated);
  expect(result.calls.filter(call => call.startsWith("status:"))).toEqual(["status:25:1", "status:25:2"].slice(0, statusPages));
});

test("an invalid zero-room status probe fails closed", async () => {
  await expect(captureChecks(200, 0, { links: true, badStatuses: true })).rejects.toMatchObject({ code: "unavailable" });
});
