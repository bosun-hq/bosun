import { expect, test } from "bun:test";
import { parseGitHubPreview, parseGitHubPreviewRequest } from "./github-preview.ts";

const target = { kind: "pr", repo: "fixture/repo", number: 42 } as const;
const request = {
  ...target, op: "github.previewPage", thread: "thr_" + "a".repeat(26), expiresAt: 1_795_747_250_000,
  snapshot: "snapshot", section: "checks", cursor: null,
} as const;
const page = {
  ...target, snapshot: request.snapshot, section: request.section, cursor: null, next: null,
  fetchedAt: request.expiresAt - 100, truncated: false,
};
const at = 1_795_747_230_000;
const run = { id: "run:CR_kwDOFixture", name: "macOS build", status: "completed", conclusion: "success", at };
const status = { id: "status:SC_kwDOFixture", name: "deploy/preview", status: "success", conclusion: "success", at };
const enriched = {
  ...run, completedAt: at, startedAt: at - 10_000, workflow: "GitHub Actions", url: "https://github.com/fixture/repo/runs/1123",
};

test("only PR checks page requests may opt in with the signed number 2", () => {
  const { snapshot, section, cursor, ...common } = request;
  expect(parseGitHubPreviewRequest(request)).toEqual(request);
  expect(parseGitHubPreviewRequest({ ...request, checkRowVersion: 2 })).toEqual({ ...request, checkRowVersion: 2 });
  for (const invalid of [
    { ...common, op: "github.preview", checkRowVersion: 2 },
    { ...request, section: "comments", checkRowVersion: 2 },
    { ...request, kind: "issue", checkRowVersion: 2 },
    ...[1, 3, "2", null, undefined].map(checkRowVersion => ({ ...request, checkRowVersion })),
  ]) expect(() => parseGitHubPreviewRequest(invalid)).toThrow("Invalid GitHub preview");
});

test("the five-field reader stays closed and v2 accepts both detailed runs and five-field rows", () => {
  const legacy = { ...page, items: [run, status, { ...status, id: "legacy-id" }] };
  expect(parseGitHubPreview(legacy)).toEqual(legacy);
  expect(() => parseGitHubPreview(legacy, 2)).toThrow("Invalid GitHub preview");
  const v2 = { ...page, items: [enriched, status, run, { ...run, startedAt: null, completedAt: null, workflow: null, url: null }] };
  expect(parseGitHubPreview(v2, 2)).toEqual(v2);
  expect(() => parseGitHubPreview(v2)).toThrow("Invalid GitHub preview");
  expect(() => parseGitHubPreview({ ...v2, checkRowVersion: 2 }, 2)).toThrow("Invalid GitHub preview");
});

test("v2 enforces run-only timing and app metadata", () => {
  expect(parseGitHubPreview({ ...page, items: [{ ...run, status: "in_progress", startedAt: at, completedAt: null }] }, 2)).toBeDefined();
  for (const item of [
    { ...enriched, startedAt: at + 1 },
    { ...enriched, completedAt: at - 1 },
    { ...run, startedAt: at - 1 },
    { ...run, startedAt: -1 },
    { ...run, completedAt: undefined },
    { ...run, workflow: "" },
    { ...run, workflow: "á".repeat(129) },
    { ...run, workflow: "app\u0000name" },
    { ...run, history: [] },
    { ...status, completedAt: null },
    { ...status, workflow: null },
    { ...status, url: null },
  ]) expect(() => parseGitHubPreview({ ...page, items: [item] }, 2)).toThrow("Invalid GitHub preview");
});

test.each([
  "https://github.com/fixture/other/runs/1123",
  "https://github.com/Fixture/Repo/runs/1123",
  "https://github.com/fixture/repo/actions/runs/100/job/1123",
  "https://github.com/fixture/repo/runs/01123",
  "https://github.com/fixture/repo/runs/9007199254740992",
  "https://github.com/fixture/repo/runs/1123?attempt=2",
  "https://github.com/fixture/repo/runs/1123#step",
  "https://github.com/fixture/repo/runs/1123/",
  "https://github.com/fixture/repo/runs/1123\n",
  "https://github.com/fixture/repo/runs/%31%31%32%33",
  "https://github.com:443/fixture/repo/runs/1123",
  "https://user@github.com/fixture/repo/runs/1123",
])("v2 readers reject noncanonical or out-of-scope check link %s", url => {
  expect(() => parseGitHubPreview({ ...page, items: [{ ...enriched, url }] }, 2)).toThrow("Invalid GitHub preview");
});
