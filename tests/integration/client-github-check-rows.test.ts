// The reply to a `github.previewPage` request for a PR's checks is validated against the format the request asked for (§5.6.2, #749):
// version 2 rows only for a request that carries `checkRowVersion: 2`, and either format for it.
import { expect, test } from "bun:test";
import { buildCommand, DeviceList, openCommand } from "@bosun/identity";
import type { CommandEnvelope, GitHubPreview, GitHubPreviewRequest, GitHubTarget } from "@bosun/protocol";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import { LiveGitHubPreviews } from "../../apps/client/src/data/github-previews.ts";

const thread = "thr_" + "a".repeat(26);
const repo = "fixture/repo";
const now = 1_790_000_000_000;
const original = { id: "run:1", name: "lint", status: "completed", conclusion: "success", at: now };
const enriched = { ...original, startedAt: now - 5000, completedAt: now, workflow: "GitHub Actions", url: `https://github.com/${repo}/runs/1` };

/** Waits for a condition (the client sends after an await of its own), never for a fixed number of ticks. */
async function until(condition: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function harness() {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const sent: CommandEnvelope[] = [];
  const client = new CommandClient({
    account: list.account,
    signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
    openCommand: async (raw, check) => {
      const command = openCommand(raw, { list, me: phone });
      check?.beforeCheckpoint(command);
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: () => ({ list }),
  }, { send: envelope => { sent.push(envelope); return true; } }, 500);
  const request = (checkRowVersion?: 2): GitHubPreviewRequest => ({
    op: "github.previewPage", thread, kind: "pr", repo, number: 650, expiresAt: Date.now() + 20_000,
    snapshot: "snap", section: "checks", cursor: null, ...(checkRowVersion && { checkRowVersion }),
  });
  /** Sends `ask`, has the writer answer with `rows`, and settles with what the client made of it. */
  async function exchange(ask: GitHubPreviewRequest, rows: unknown[]) {
    const pending = client.githubPreview(mini.device, ask).then(value => ({ value }), error => ({ error }));
    await until(() => sent.length > 0);
    const command = sent.shift()!;
    const { body } = openCommand(command, { list, me: mini });
    expect(body.checkRowVersion).toBe("checkRowVersion" in ask ? 2 : undefined);
    const page = { kind: "pr", repo, number: 650, snapshot: "snap", fetchedAt: now, section: "checks", cursor: null, next: null, truncated: false, items: rows };
    const reply = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
      op: "command_result", replyTo: command.id, at: Date.now(), outcome: "accepted", disposition: "applied", thread, githubPreview: page,
    } });
    await client.receiveResult(reply);
    return pending as Promise<{ value?: GitHubPreview; error?: { code?: string } }>;
  }
  return { client, request, exchange };
}

test("a version 2 request accepts version 2 rows and the original rows", async () => {
  const h = harness();
  expect(await h.exchange(h.request(2), [enriched])).toMatchObject({ value: { items: [enriched] } });
  expect(await h.exchange(h.request(2), [original])).toMatchObject({ value: { items: [original] } });
  h.client.close();
});

test("a request without the field accepts only the original rows", async () => {
  const h = harness();
  expect(await h.exchange(h.request(), [original])).toMatchObject({ value: { items: [original] } });
  expect(await h.exchange(h.request(), [enriched])).toMatchObject({ error: { code: "invalid" } });
  h.client.close();
});

test("a version 2 row the contract refuses is not applied: a foreign link, a completion that is not `at`, a stray field", async () => {
  const h = harness();
  for (const row of [
    { ...enriched, url: "https://github.com/other/repo/runs/1" },
    { ...enriched, url: `https://github.com/${repo}/runs/1?x=1` },
    { ...enriched, completedAt: now - 1 },
    { ...enriched, details_url: "https://evil.example" },
  ]) expect(await h.exchange(h.request(2), [row])).toMatchObject({ error: { code: "invalid" } });
  h.client.close();
});

// ---------------------------------------------------------------- the panel over the real client and a scripted writer

const prTarget: GitHubTarget = { kind: "pr", repo, number: 650 };
const overview = { ...prTarget, snapshot: "snap", fetchedAt: now, summary: {
  title: "A PR", body: "body", bodyTruncated: false, state: "open", author: null, createdAt: now - 1, updatedAt: now,
  draft: false, baseBranch: "main", headBranch: "topic", baseSha: "b".repeat(40), headSha: "a".repeat(40), additions: 1, deletions: 1, changedFiles: 1,
} };

/** The real client, answered by a writer script: `answer(body)` is what the writer says to each command, as a result body. */
function scripted(answer: (body: Record<string, unknown>) => Record<string, unknown>) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const commands: { id: string; body: Record<string, unknown> }[] = [];
  let client: CommandClient;
  const reply = async (command: CommandEnvelope) => {
    const { body } = openCommand(command, { list, me: mini });
    commands.push({ id: command.id, body });
    const result = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
      op: "command_result", replyTo: command.id, at: Date.now(), ...answer(body),
    } });
    await client.receiveResult(result);
  };
  client = new CommandClient({
    account: list.account,
    signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
    openCommand: async (raw, check) => {
      const command = openCommand(raw, { list, me: phone });
      check?.beforeCheckpoint(command);
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: () => ({ list }),
  }, { send: envelope => { setTimeout(() => void reply(envelope), 0); return true; } }, 500);
  const previews = new LiveGitHubPreviews("account", undefined, async () => ({ machine: mini.device, project: "project", epoch: 0, online: true }), client, () => Date.now());
  return { client, previews, commands };
}
const accepted = (githubPreview: unknown) => ({ outcome: "accepted", disposition: "applied", thread, githubPreview });
const checksPage = (rows: unknown[]) => ({ ...prTarget, snapshot: "snap", fetchedAt: now, section: "checks", cursor: null, next: null, truncated: false, items: rows });

test("the fallback after a verified invalid is a new command on the same snapshot, without the field", async () => {
  const w = scripted(body => {
    if (body.op === "github.preview") return accepted(overview);
    return "checkRowVersion" in body ? { outcome: "rejected", reason: "invalid" } : accepted(checksPage([original]));
  });
  const panel = w.previews.open(thread, prTarget, "checks");
  await panel.focus();
  await until(() => panel.state().pages.length > 0);
  const pages = w.commands.filter(command => command.body.op === "github.previewPage");
  expect(pages).toHaveLength(2);
  expect(pages[0]!.body).toMatchObject({ section: "checks", cursor: null, snapshot: "snap", checkRowVersion: 2 });
  expect(pages[1]!.body).toMatchObject({ section: "checks", cursor: null, snapshot: "snap" });
  expect("checkRowVersion" in pages[1]!.body).toBe(false);
  expect(pages[1]!.id).not.toBe(pages[0]!.id);
  expect(panel.state().pages[0]!.items).toEqual([original]);
  panel.close();
  w.client.close();
});

test("a row the client itself refuses (a local invalid, not the writer's) does not fall back to the original rows", async () => {
  const w = scripted(body => {
    if (body.op === "github.preview") return accepted(overview);
    return accepted(checksPage([{ ...enriched, url: "https://github.com/other/repo/runs/1" }]));
  });
  const panel = w.previews.open(thread, prTarget, "checks");
  await panel.focus();
  await until(() => panel.state().sectionError !== null);
  expect(panel.state().sectionError).toEqual({ code: "invalid" });
  expect(panel.state().pages).toEqual([]);
  expect(w.commands.filter(command => command.body.op === "github.previewPage")).toHaveLength(1);
  panel.close();
  w.client.close();
});
