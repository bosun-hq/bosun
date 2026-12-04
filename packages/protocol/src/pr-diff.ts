import { canonicalBytes } from "@bosun/crypto";
import { parsePatch } from "diff";
import { ProtocolError } from "./validate.ts";

export const PR_DIFF_BYTES = 96 * 1024;

export type PrDiffTarget = { repo: string; number: number; expectedHeadSha: string };
export type PrDiff = { repo: string; number: number; headSha: string; baseSha: string; diff: string };

function isRepo(repo: unknown): repo is string {
  return typeof repo === "string" && repo.length <= 140 && /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/.test(repo) &&
    !/\s|\/\.{1,2}$|\.git$/.test(repo);
}

export function isPrCommit(sha: unknown): sha is string {
  return typeof sha === "string" && sha.length === 40 && /^[a-f0-9]{40}$/.test(sha);
}

export function isPrDiffTarget(target: Record<string, unknown>): target is PrDiffTarget {
  const { repo, number, expectedHeadSha } = target;
  return isRepo(repo) && typeof number === "number" && Number.isInteger(number) &&
    number >= 1 && number <= 2_147_483_647 && isPrCommit(expectedHeadSha);
}

export function parsePrDiff(value: Record<string, unknown> | undefined): PrDiff {
  if (!value || Object.keys(value).length !== 5) throw new ProtocolError("invalid", "Invalid PR diff result");
  const { repo, number, headSha, baseSha, diff } = value;
  const target = { repo, number, expectedHeadSha: headSha };
  if (!isPrDiffTarget(target) || !isPrCommit(baseSha) || typeof diff !== "string" ||
      diff.includes("\0") || (diff !== "" && !diff.startsWith("diff --git "))) {
    throw new ProtocolError("invalid", "Invalid PR diff result");
  }
  const result: PrDiff = { repo: target.repo, number: target.number, headSha: target.expectedHeadSha, baseSha, diff };
  // The canonical encoding also rejects unpaired UTF-16 surrogates.
  if (diff.length > PR_DIFF_BYTES || new TextEncoder().encode(diff).byteLength > PR_DIFF_BYTES ||
      canonicalBytes(result).byteLength > PR_DIFF_BYTES) throw new ProtocolError("too_large", "PR diff exceeds the byte limit");
  return result;
}

/** Check structural completeness, including hunks and files that contain only Git metadata. */
export function prDiffStats(patch: string) {
  if (patch === "") return { changedFiles: 0, additions: 0, deletions: 0 };
  if (!patch.startsWith("diff --git ") || !patch.endsWith("\n")) return;
  try {
    const files = parsePatch(patch);
    const sections = patch.split(/^diff --git /m).slice(1);
    if (!files.length || sections.length !== files.length) return;
    let additions = 0;
    let deletions = 0;
    for (const [index, file] of files.entries()) {
      if (!file.isGit || !file.oldFileName || !file.newFileName ||
          (!file.hunks.length && !file.isBinary && !file.isRename && !file.isCopy &&
            !file.isCreate && !file.isDelete && !(file.oldMode && file.newMode))) return;
      if (file.isRename || file.isCopy) {
        if (file.isRename && file.isCopy) return;
        const kind = file.isRename ? "rename" : "copy";
        const headers = sections[index]!.split(/^@@ /m, 1)[0]!.split("\n");
        const fromPrefix = `${kind} from `;
        const toPrefix = `${kind} to `;
        const from = headers.filter(line => line.startsWith(fromPrefix));
        const to = headers.filter(line => line.startsWith(toPrefix));
        if (from.length !== 1 || to.length !== 1 || from[0] === fromPrefix || to[0] === toPrefix) return;
      }
      for (const hunk of file.hunks) {
        for (const row of hunk.lines) {
          if (row[0] === "+") additions++;
          if (row[0] === "-") deletions++;
        }
      }
    }
    return { changedFiles: files.length, additions, deletions };
  } catch {
    return undefined;
  }
}

/** Split a verified unified patch into single-file payloads. */
export function prDiffFilePatches(patch: string) {
  if (!prDiffStats(patch)) return;
  const sections = patch.split(/^diff --git /m).slice(1);
  return parsePatch(patch).map((file, index) => {
    const filename = file.newFileName === "/dev/null" ? file.oldFileName : file.newFileName;
    return { path: filename?.replace(/^[ab]\//, ""), binary: Boolean(file.isBinary), patch: "diff --git " + sections[index]! };
  });
}
