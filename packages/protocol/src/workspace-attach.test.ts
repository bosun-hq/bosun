// Attaching a thread to an existing worktree (§5.11): the wire grammar, the listing result and the two items.
import { describe, expect, test } from "bun:test";
import { canonicalBytes, ed25519PublicKey } from "@bosun/crypto";
import {
  buildRecord, genesisHash, isWorktreeId, openRecord, parseCommandResult, parseProjectWorkspacesCommand, parseRecordBody,
  parseWorkspaceSelection, PROJECT_WORKSPACES_MAX_BYTES, ProtocolError, readProjectWorkspaces, validateWorkspaceRecordOwner,
  WORKSPACE_CLIENT_OPS, type ProjectWorkspaces, type RecordBody,
} from "./index.ts";

const rejection = (fn: () => unknown): string => {
  try { fn(); } catch (error) { return error instanceof ProtocolError ? error.code : String(error); }
  return "accepted";
};
const head = "a".repeat(40);
const linked = "wtl_" + "b".repeat(26);

describe("workspace selection", () => {
  const attach = (body: Record<string, unknown>) => parseWorkspaceSelection(body, { attach: true });
  const plain = (body: Record<string, unknown>) => parseWorkspaceSelection(body, { attach: false });

  test("attaching names an opaque worktree id and no base", () => {
    for (const worktree of ["thr_owner01", linked]) {
      expect(attach({ workspace: "attach", worktree })).toEqual({ workspace: "attach", worktree });
      expect(rejection(() => plain({ workspace: "attach", worktree }))).toBe("invalid");
    }
    for (const body of [
      { workspace: "attach" }, { workspace: "attach", worktree: "/path/to/tree" }, { workspace: "attach", worktree: 7 },
      { workspace: "attach", worktree: linked, base: "main" }, { worktree: linked }, { workspace: "shared", worktree: linked },
      { workspace: "worktree", worktree: linked },
    ]) {
      expect(rejection(() => attach(body))).toBe("invalid");
      expect(rejection(() => plain(body))).toBe("invalid");
    }
  });

  test("the shared and worktree forms are unchanged in both modes", () => {
    for (const parse of [attach, plain]) {
      expect(parse({})).toEqual({});
      expect(parse({ workspace: "shared" })).toEqual({});
      expect(parse({ workspace: "worktree", base: "main" })).toEqual({ workspace: "worktree", base: "main" });
      expect(rejection(() => parse({ base: "main" }))).toBe("invalid_base");
      expect(rejection(() => parse({ workspace: "copy" }))).toBe("invalid");
    }
  });

  test("worktree ids are a workspace id or a wtl_ id", () => {
    for (const id of ["thr_a", "thr_" + "A".repeat(100), linked]) expect(isWorktreeId(id)).toBe(true);
    for (const id of ["thr_", "thr_" + "a".repeat(101), "wtl_" + "b".repeat(25), "wtl_" + "b".repeat(27), "wtl_" + "1".repeat(26),
      "wtl_" + "B".repeat(26), "prj_a", "thr_a/b", "", null, 3]) expect(isWorktreeId(id)).toBe(false);
  });
});

test("project_workspaces is a closed client command", () => {
  const command = { op: "project_workspaces", project: "prj_fixture" };
  expect(parseProjectWorkspacesCommand(command)).toEqual(command as never);
  expect(parseProjectWorkspacesCommand({ ...command, ckpt: {} })).toEqual(command as never);
  for (const body of [{ ...command, path: "/x" }, { op: "project_workspaces" }, { ...command, project: "thr_x" },
    { op: "workspace_action", project: "prj_fixture" }]) {
    expect(rejection(() => parseProjectWorkspacesCommand(body))).toBe("invalid");
  }
  expect(WORKSPACE_CLIENT_OPS.has("project_workspaces")).toBe(true);
});

const use = { branch: "refs/heads/main", head, dirty: false as boolean | null, threads: ["thr_a"], threadCount: 1 };
const managed = {
  ...use, worktree: "thr_owner", source: "managed" as const, owner: "thr_owner", task: true as const, locked: false,
  state: "kept" as const, pinned: false, attachedCount: 0, lastUsedAt: 5,
};
const userMade = { ...use, branch: null, dirty: null, worktree: linked, source: "linked" as const, locked: true, attachedCount: 2, lastUsedAt: null };
const listing: ProjectWorkspaces = {
  checkout: use,
  worktrees: [managed, { ...userMade, blocked: "busy" }],
  branches: [{ ref: "refs/heads/main", head, at: 1 }, { ref: "refs/remotes/origin/main", head, at: 1 }],
  commits: [{ commit: head, subject: "Base", at: 1 }],
  retained: [{ worktree: "thr_gone", owner: "thr_gone", branch: "refs/heads/bosun/thr_gone", bytes: 10, attachedCount: 1 }],
  truncated: { worktrees: false, branches: true, commits: false, retained: false },
};
const read = (patch: Record<string, unknown>) => readProjectWorkspaces({ ...listing, ...patch });
const row = (patch: Record<string, unknown>) => read({ worktrees: [{ ...managed, ...patch }] });

describe("the project_workspaces result", () => {
  test("round-trips, with each section's truncation flag", () => {
    expect(readProjectWorkspaces(listing)).toEqual(listing);
    expect(read({ truncated: { worktrees: true, branches: false, commits: true, retained: true } })?.truncated)
      .toEqual({ worktrees: true, branches: false, commits: true, retained: true });
    expect(read({ truncated: { worktrees: false, branches: false, commits: false } })).toBeUndefined();
    // Unknown fields are ignored and dropped.
    expect(read({ later: 1, worktrees: [{ ...managed, later: 2 }] })?.worktrees).toEqual([managed]);
  });

  test("maps an unknown blocked value to one that is not attachable", () => {
    expect(row({ blocked: "later_reason" })?.worktrees[0]?.blocked).toBe("unknown");
    for (const blocked of ["busy", "identity", "unavailable", "full"]) expect(row({ blocked })?.worktrees[0]?.blocked).toBe(blocked as never);
    expect(row({ blocked: true })).toBeUndefined();
    expect(row({})?.worktrees[0]?.blocked).toBeUndefined();
  });

  test("requires a nonnegative safe attachedCount", () => {
    for (const attachedCount of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", undefined]) {
      expect(row({ attachedCount })).toBeUndefined();
      expect(read({ retained: [{ ...listing.retained[0], attachedCount }] })).toBeUndefined();
    }
  });

  test("rejects any location field", () => {
    for (const key of ["path", "gitDir", "commonDir", "common", "directory", "dir", "root", "cwd", "location", "folder", "worktreePath"]) {
      expect(read({ [key]: "/x" })).toBeUndefined();
      expect(row({ [key]: "/x" })).toBeUndefined();
      expect(read({ checkout: { ...use, [key]: "/x" } })).toBeUndefined();
      expect(read({ retained: [{ ...listing.retained[0], [key]: "/x" }] })).toBeUndefined();
      expect(read({ branches: [{ ...listing.branches[0], [key]: "/x" }] })).toBeUndefined();
    }
  });

  test("enforces every count and string limit", () => {
    const worktrees = Array.from({ length: 33 }, (_, index) => ({ ...managed, worktree: `thr_${index}` }));
    expect(read({ worktrees: worktrees.slice(0, 32) })).toBeDefined();
    expect(read({ worktrees })).toBeUndefined();
    expect(read({ worktrees: [managed, managed] })).toBeUndefined();
    const branch = (kind: string, count: number) => Array.from({ length: count }, (_, i) => ({ ref: `refs/${kind}/b${i}`, head, at: 1 }));
    expect(read({ branches: [...branch("heads", 100), ...branch("remotes", 100)] })).toBeDefined();
    expect(read({ branches: branch("heads", 101) })).toBeUndefined();
    expect(read({ branches: branch("remotes", 101) })).toBeUndefined();
    expect(read({ branches: branch("tags", 1) })).toBeUndefined();
    const commit = listing.commits[0]!;
    expect(read({ commits: Array(30).fill(commit) })).toBeDefined();
    expect(read({ commits: Array(31).fill(commit) })).toBeUndefined();
    expect(read({ commits: [{ ...commit, subject: "é".repeat(60) }] })).toBeDefined();
    for (const subject of ["é".repeat(61), "a\nb", "\u0007", "\ud800"]) expect(read({ commits: [{ ...commit, subject }] })).toBeUndefined();
    expect(read({ retained: Array(32).fill(listing.retained[0]) })).toBeDefined();
    expect(read({ retained: Array(33).fill(listing.retained[0]) })).toBeUndefined();
    const longest = "refs/heads/" + "x".repeat(244);
    expect(row({ branch: longest })).toBeDefined();
    for (const bad of [longest + "x", "main", "refs/heads/a\tb", "refs/heads/\udc00", 1]) expect(row({ branch: bad })).toBeUndefined();
    const ids = Array.from({ length: 9 }, (_, i) => `thr_${i}`);
    expect(row({ threads: ids.slice(0, 8), threadCount: 20 })).toBeDefined();
    expect(row({ threads: ids, threadCount: 9 })).toBeUndefined();
    expect(row({ threads: ["thr_a", "thr_a"], threadCount: 2 })).toBeUndefined();
    expect(row({ threadCount: 0 })).toBeUndefined();
    for (const patch of [{ head: "abc" }, { dirty: "yes" }, { locked: 1 }, { owner: undefined }, { worktree: linked },
      { source: "other" }, { state: "gone" }, { lastUsedAt: -1 }, { task: false }]) expect(row(patch)).toBeUndefined();
    expect(read({ worktrees: [{ ...userMade, worktree: "thr_x" }] })).toBeUndefined();
    expect(readProjectWorkspaces(null)).toBeUndefined();
  });

  test("is at most 64 KiB as canonical JSON", () => {
    const padded = (size: number) => {
      const base = { ...listing, padding: "" };
      return { ...base, padding: "x".repeat(size - canonicalBytes(base).length) };
    };
    expect(canonicalBytes(padded(PROJECT_WORKSPACES_MAX_BYTES)).length).toBe(PROJECT_WORKSPACES_MAX_BYTES);
    expect(readProjectWorkspaces(padded(PROJECT_WORKSPACES_MAX_BYTES))).toEqual(listing);
    expect(readProjectWorkspaces(padded(PROJECT_WORKSPACES_MAX_BYTES + 1))).toBeUndefined();
  });

  test("travels only in a closed applied command result", () => {
    const result = { op: "command_result", replyTo: "cmd_1", outcome: "accepted", disposition: "applied", at: 1, projectWorkspaces: listing };
    expect(parseCommandResult(result).projectWorkspaces).toEqual(listing);
    for (const patch of [{ outcome: "rejected", reason: "busy" }, { disposition: "queued" }, { thread: "thr_a" },
      { projectWorkspaces: { ...listing, path: "/x" } }]) {
      expect(rejection(() => parseCommandResult({ ...result, ...patch }))).toBe("invalid");
    }
  });
});

const item = (data: Record<string, unknown>): RecordBody =>
  ({ item: "itm_workspace_attachment", kind: "workspace_attachment", status: "completed", ts: 1, data });
const attachment = { workspace: "thr_owner", source: "managed", owner: "thr_owner", branch: "refs/heads/bosun/thr_owner", state: "attached" };

describe("the workspace_attachment item", () => {
  test("parses both sources and reads an unknown state as missing", () => {
    expect(parseRecordBody(item(attachment))).toEqual(item(attachment));
    const user = { workspace: linked, source: "linked", branch: null, state: "missing" };
    expect(parseRecordBody(item(user))).toEqual(item(user));
    expect(parseRecordBody(item({ ...user, owner: "thr_x", path: "/x" })).data).toEqual(user);
    expect(parseRecordBody(item({ ...attachment, state: "cleaned" })).data.state).toBe("missing");
    for (const patch of [{ workspace: linked }, { owner: undefined }, { source: "other" }, { branch: "main" },
      { branch: "refs/remotes/origin/main" }, { branch: undefined }, { state: 1 }, { workspace: "x" }]) {
      expect(rejection(() => parseRecordBody(item({ ...attachment, ...patch })))).toBe("invalid");
    }
  });

  test("has one item id per thread, whatever thread owns the workspace", () => {
    expect(() => validateWorkspaceRecordOwner(item(attachment), "thr_attacher", "dev_writer")).not.toThrow();
    expect(rejection(() => validateWorkspaceRecordOwner({ ...item(attachment), item: "itm_other" }, "thr_attacher", "dev_writer")))
      .toBe("invalid");
  });

  test("a reader without a kind keeps the record as unsupported", () => {
    const seed = new Uint8Array(32).fill(7);
    const threadKey = { id: "k1", key: new Uint8Array(32).fill(9) };
    const input = { thread: "thr_attacher", epoch: 0, seq: 1, prev: genesisHash(), threadKey, writer: { deviceId: "dev_writer", signingSeed: seed } };
    // The same path an older reader takes for `workspace_attachment`: an item kind it does not list.
    const { envelope } = buildRecord({ ...input, body: { ...item(attachment), kind: "workspace_attachment_later" as RecordBody["kind"] } });
    const opened = openRecord(envelope, { thread: "thr_attacher",
      writer: { deviceId: "dev_writer", publicKey: ed25519PublicKey(seed) }, threadKeys: () => threadKey.key });
    expect(opened).toMatchObject({ supported: false, kind: "workspace_attachment_later", item: "itm_workspace_attachment" });
  });
});

describe("the owner's held workspace", () => {
  const data = {
    id: "thr_owner", owner: "dev_writer", branch: "bosun/thr_owner", baseCommit: head, pinned: false, state: "kept", cleanAt: null,
  };
  const workspace = (patch: Record<string, unknown>): RecordBody =>
    ({ item: "itm_workspace", kind: "workspace", status: "completed", ts: 1, data: { ...data, ...patch } });

  test("carries held, and the committed attached threads", () => {
    for (const patch of [{ held: true }, { held: true, attached: ["thr_a", "thr_b"], bytes: 4 },
      { held: true, cleanupBlockers: ["changes"] }]) {
      expect(parseRecordBody(workspace(patch))).toEqual(workspace(patch));
    }
    const many = Array.from({ length: 32 }, (_, i) => `thr_${String(i).padStart(2, "0")}`);
    expect(parseRecordBody(workspace({ held: true, attached: many })).data.attached).toEqual(many);
    for (const patch of [
      { held: false }, { held: "true" }, { attached: ["thr_a"] }, { held: true, attached: [] },
      { held: true, attached: ["thr_b", "thr_a"] }, { held: true, attached: ["thr_a", "thr_a"] },
      { held: true, attached: ["dev_a"] }, { held: true, attached: [...many, "thr_99"] },
      { held: true, state: "active" }, { held: true, cleanAt: 5 },
      { held: true, head, statusSummary: { modified: 0, untracked: 0 }, discardBind: "A".repeat(43), discardExpiresAt: 5 },
    ]) expect(rejection(() => parseRecordBody(workspace(patch)))).toBe("invalid");
  });
});
