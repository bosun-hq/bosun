import {
  isPrDiffTarget,
  matchesGitHubTarget,
  parseGitHubPreview,
  parsePrCheckoutRequest,
  parsePrCheckoutResult,
  PR_CHECKOUT,
  PR_CHECKOUT_TTL_MS,
  ProtocolError,
  type GitHubPreview,
  type GitHubPreviewRequest,
  type PrCheckoutResult,
  type PrDiffTarget,
} from "@bosun/protocol";
import type { WorkTaskPullRequest } from "../models/pull-requests.ts";

type Reply = Record<string, unknown>;
type Body = { op: string; [key: string]: unknown };
/** Sends a command to the thread's machine and gives its accepted reply. */
type Command = (body: Body, timeoutMs: number) => Promise<Reply>;

const object = (value: unknown): Reply => (value && typeof value === "object" && !Array.isArray(value) ? (value as Reply) : {});

/** What a machine read from GitHub, checked against what was asked for. */
export function githubPreviewOf(reply: Reply, request: GitHubPreviewRequest): GitHubPreview {
  const paged = request.op === "github.previewPage" ? request : undefined;
  const data = parseGitHubPreview(reply.githubPreview, paged?.checkRowVersion ?? 1);
  const page = "section" in data ? data : undefined;
  const asked = paged
    ? page?.snapshot === paged.snapshot && page.section === paged.section && page.cursor === paged.cursor
    : page === undefined;
  if (reply.thread !== request.thread || !matchesGitHubTarget(request, data) || !asked) {
    throw new ProtocolError("invalid", "GitHub preview does not match its request");
  }
  return data;
}

/** Whether the thread's own record of its pull request allows merging it at this commit. */
export function canMerge(pr: WorkTaskPullRequest | undefined, { repo, number, expectedHeadSha }: PrDiffTarget): boolean {
  const record = pr?.record;
  return pr !== undefined && record !== undefined && pr.repo.toLowerCase() === repo.toLowerCase() && pr.number === number &&
    record.state === "open" && !record.draft && !record.syncFailed && record.checksPassed && record.headSha === expectedHeadSha;
}

const CHALLENGE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Squash merges at exactly this commit. False when nothing was sent because the record or the machine shows something else. */
export async function mergePullRequest(thread: string, target: PrDiffTarget, port: {
  pullRequest: () => WorkTaskPullRequest | undefined;
  command: Command;
}): Promise<boolean> {
  const { repo, number, expectedHeadSha } = target;
  if (!canMerge(port.pullRequest(), target)) return false;
  const wanted: Reply = { op: "pr.merge", thread, repo, number, method: "squash", expectedHeadSha };
  const offer = object((await port.command({ op: "pr.mergeTarget", thread }, 20_000)).pr);
  const same = Object.keys(offer).length === 7 && Object.entries(wanted).every(([key, value]) => offer[key] === value);
  const { challenge } = offer;
  if (!same || typeof challenge !== "string" || !CHALLENGE.test(challenge) || !canMerge(port.pullRequest(), target)) return false;
  let reply: Reply;
  try {
    reply = await port.command({ ...wanted, op: "pr.merge", challenge }, 60_000);
  } catch (error) {
    // Without an answer the merge may have happened.
    if (error instanceof ProtocolError && error.code === "timeout") throw new ProtocolError("delivery_unknown", error.message);
    throw error;
  }
  const { status, commit } = object(reply.pr);
  if (status !== "merged" || typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new ProtocolError("delivery_unknown", "Invalid merge result");
  }
  return true;
}

export async function checkoutPullRequest(thread: string, target: PrDiffTarget, details: boolean, command: Command): Promise<PrCheckoutResult> {
  const { repo, number, expectedHeadSha } = target;
  if (!isPrDiffTarget({ repo, number, expectedHeadSha })) throw new ProtocolError("invalid", "Invalid PR checkout target");
  const request = parsePrCheckoutRequest({
    op: PR_CHECKOUT, thread, origin: "user", expiresAt: Date.now() + PR_CHECKOUT_TTL_MS - 15_000, repo, number, expectedHeadSha,
    ...(details ? { refusalDetails: true } : {}),
  });
  const unknown = () => new ProtocolError("delivery_unknown", "The checkout has no answer that matches");
  let reply: Reply;
  try {
    reply = await command({ ...request }, PR_CHECKOUT_TTL_MS);
  } catch (error) {
    if (error instanceof ProtocolError && error.code === "timeout") throw unknown();
    throw error;
  }
  const { prCheckout } = reply;
  const done = object(prCheckout);
  if (reply.thread !== thread || done.repo !== repo || done.number !== number || done.headSha !== expectedHeadSha) throw unknown();
  return parsePrCheckoutResult(prCheckout);
}
