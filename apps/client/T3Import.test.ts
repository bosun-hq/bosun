// Imported thread headers without the UI: the T3, Claude Code and Codex variants of the
// provenance union (docs/protocol.md "Local runtime history import"), their closed validation,
// the resume binding, and the marks. No native modules.
//   nsh test T3Import.test.ts
import { expect, test } from "nsh/test";
import {
  importedAt, importedTimeLabel, importLabels, importMarks, importSource, isImported, projectedImport,
  readImportedHeader, resolveImportedResume, resolveT3Resume,
} from "./src/data/t3";
import { relationshipHeader } from "./src/data/threadRelationships";
import type { ThreadSummary } from "./src/data/types";

const CREATED = 1_700_000_000_000;
const UPDATED = CREATED + 3_600_000;
const SESSION = "11111111-2222-4333-8444-555555555555";
const CWD = "/Users/demo/work/pay-gateway";
const PROJECT = { id: "prj_pay", path: CWD, title: "pay-gateway" };

type Json = Record<string, any>;

const t3Header = (patch: Json = {}): Json => ({
  item: "itm_thread", kind: "thread", ts: CREATED, status: "completed",
  native: { provider: "claude", thread: SESSION },
  data: {
    machine: "mac-mini", runtime: "claude", model: "opus", mode: "approval-required", title: "回调重试策略",
    cwd: CWD, project: PROJECT, archived: false,
    importedFrom: { source: "t3", threadId: "thread-1", projectId: "pay-gateway", createdAt: CREATED, updatedAt: UPDATED },
    nativeSessions: [{ provider: "claude", id: SESSION, cwd: CWD, active: true }],
  },
  ...patch,
});

const nativeHeader = (source: "claude" | "codex", patch: Json = {}, data: Json = {}): Json => ({
  item: "itm_thread", kind: "thread", ts: CREATED, status: "completed",
  native: { provider: source, thread: SESSION },
  data: {
    machine: "mac-mini", runtime: source, model: "opus", mode: "read_only", readOnly: true, title: "排查 webhook 超时",
    cwd: CWD, group: { kind: "project", id: PROJECT.id }, project: PROJECT, archived: false,
    importedFrom: { source, sessionId: SESSION, createdAt: CREATED, updatedAt: UPDATED },
    nativeSessions: [{ provider: source, id: SESSION, cwd: CWD, active: true }],
    ...data,
  },
  ...patch,
});

/** A native header whose `data` differs by the given fields. */
const withData = (source: "claude" | "codex", data: Json, patch: Json = {}) => nativeHeader(source, patch, data);
const withOrigin = (source: "claude" | "codex", origin: Json, patch: Json = {}) =>
  withData(source, { importedFrom: { source, sessionId: SESSION, createdAt: CREATED, updatedAt: UPDATED, ...origin } }, patch);
const unbound = (source: "claude" | "codex", data: Json = {}): Json => {
  const { native: _, ...rest } = nativeHeader(source, {}, { cwd: null, nativeSessions: [], ...data });
  return rest;
};

const summaryOf = (header: unknown): ThreadSummary => ({ imported: readImportedHeader(header) } as ThreadSummary);

test("accepts the T3 header with its existing wire shape", () => {
  const header = t3Header();
  expect(readImportedHeader(header)).toBe(header as any);
  expect(importSource(summaryOf(header))).toBe("t3");
  // Unbound and ambiguous T3 histories stay valid.
  expect(readImportedHeader(t3Header({ native: undefined, data: { ...t3Header().data, nativeSessions: [] } }))).not.toBeNull();
  // T3 keeps its stricter fields: `archived` is required there.
  expect(readImportedHeader(t3Header({ data: { ...t3Header().data, archived: undefined } }))).toBeNull();
  expect(readImportedHeader(t3Header({ data: { ...t3Header().data, importedFrom: { ...t3Header().data.importedFrom, threadId: "" } } }))).toBeNull();
});

test("accepts native Claude Code and Codex headers, bound or not", () => {
  for (const source of ["claude", "codex"] as const) {
    const bound = nativeHeader(source);
    expect(readImportedHeader(bound)).toBe(bound as any);
    expect(importSource(summaryOf(bound))).toBe(source);
    expect(readImportedHeader(unbound(source))).not.toBeNull();
    // Every group kind of the contract.
    for (const group of [{ kind: "none" }, { kind: "candidate", candidate: "cand_1" }, { kind: "project", id: "prj_pay" }]) {
      expect(readImportedHeader(withData(source, { group }))).not.toBeNull();
    }
    // Unknown time is 0; no project and no archived flag are allowed (the #322 daemon omits the latter).
    expect(readImportedHeader(withOrigin(source, { updatedAt: 0 }))).not.toBeNull();
    expect(readImportedHeader(withData(source, { project: null, group: { kind: "none" } }))).not.toBeNull();
    const { archived: _, ...noArchived } = nativeHeader(source).data;
    expect(readImportedHeader({ ...nativeHeader(source), data: noArchived })).not.toBeNull();
    // The daemon names the project `name`; the contract says `title`.
    expect(readImportedHeader(withData(source, { project: { id: "prj_pay", path: CWD, name: "pay-gateway" } }))).not.toBeNull();
  }
});

test("native headers are closed: a malformed one is rejected", () => {
  const source = "claude";
  const bad: [string, unknown][] = [
    ["not read only (mode)", withData(source, { mode: "approval-required" })],
    ["not read only (flag)", withData(source, { readOnly: false })],
    ["missing read only flag", withData(source, { readOnly: undefined })],
    ["empty session id", withOrigin(source, { sessionId: "" }, { native: { provider: source, thread: "" } })],
    ["session id over 128", withOrigin(source, { sessionId: "x".repeat(129) }, { native: { provider: source, thread: "x".repeat(129) } })],
    ["fractional timestamp", withOrigin(source, { updatedAt: 1.5 })],
    ["negative timestamp", withOrigin(source, { updatedAt: -1 })],
    ["string timestamp", withOrigin(source, { updatedAt: "1" })],
    ["ts differs from createdAt", nativeHeader(source, { ts: CREATED + 1 })],
    ["runtime differs from source", withData(source, { runtime: "codex" })],
    ["unknown source", withOrigin("claude", { source: "gemini" })],
    ["unknown group", withData(source, { group: { kind: "folder" } })],
    ["project group without id", withData(source, { group: { kind: "project" } })],
    ["missing group", withData(source, { group: undefined })],
    ["native thread is another session", nativeHeader(source, { native: { provider: source, thread: "other" } })],
    ["native provider is another runtime", nativeHeader(source, { native: { provider: "codex", thread: SESSION } })],
    ["session entry is another session", withData(source, { nativeSessions: [{ provider: source, id: "other", cwd: CWD, active: true }] })],
    ["session entry is another provider", withData(source, { nativeSessions: [{ provider: "codex", id: SESSION, cwd: CWD, active: true }] })],
    ["session entry is not active", withData(source, { nativeSessions: [{ provider: source, id: SESSION, cwd: CWD, active: false }] })],
    ["relative working directory", withData(source, { nativeSessions: [{ provider: source, id: SESSION, cwd: "work/pay", active: true }] })],
    ["missing working directory", withData(source, { nativeSessions: [{ provider: source, id: SESSION, cwd: null, active: true }] })],
    ["two session entries", withData(source, { nativeSessions: [
      { provider: source, id: SESSION, cwd: CWD, active: true }, { provider: source, id: SESSION, cwd: CWD, active: true }] })],
    ["binding without a session entry", withData(source, { nativeSessions: [] })],
    ["session entry without a binding", nativeHeader(source, { native: undefined })],
    ["sessions not a list", withData(source, { nativeSessions: "none" })],
    ["no machine", withData(source, { machine: "" })],
    ["not a thread record", nativeHeader(source, { kind: "user_message" })],
    ["not completed", nativeHeader(source, { status: "pending" })],
    ["T3 wire shape claiming a native source", withOrigin(source, { threadId: "t", projectId: "p" }, { data: { ...t3Header().data, importedFrom: { ...t3Header().data.importedFrom, source: "claude" } } })],
  ];
  for (const [name, header] of bad) expect([name, readImportedHeader(header)]).toEqual([name, null]);
  // A T3 header is not a native one and vice versa.
  expect(readImportedHeader(t3Header({ data: { ...t3Header().data, importedFrom: { source: "t3", sessionId: SESSION, createdAt: CREATED, updatedAt: UPDATED } } }))).toBeNull();
  expect(readImportedHeader({ ...nativeHeader("codex"), data: { ...nativeHeader("codex").data, importedFrom: { source: "t3", sessionId: SESSION, createdAt: CREATED, updatedAt: UPDATED } } })).toBeNull();
  expect(readImportedHeader(null)).toBeNull();
  expect(readImportedHeader("claude")).toBeNull();
});

test("a session id of exactly 128 characters is accepted", () => {
  const id = "s".repeat(128);
  const header = withOrigin("codex", { sessionId: id }, { native: { provider: "codex", thread: id } });
  const data = { ...header.data, nativeSessions: [{ provider: "codex", id, cwd: CWD, active: true }] };
  expect(readImportedHeader({ ...header, data })).not.toBeNull();
});

test("projectedImport leaves ordinary threads alone and marks malformed imports", () => {
  expect(projectedImport({ item: "itm_thread", kind: "thread", data: { title: "x" } })).toEqual({});
  expect(projectedImport(undefined)).toEqual({});
  const claude = nativeHeader("claude");
  expect(projectedImport(claude)).toEqual({ imported: claude });
  expect(projectedImport(withData("codex", { readOnly: false }))).toEqual({ imported: null });
  expect(projectedImport(t3Header({ ts: 1 }))).toEqual({ imported: null });
  // An older index kept just the data. That is complete for a T3 import; a native one needs its
  // record's own `native` binding, which that index never had.
  expect(projectedImport(t3Header().data, true).imported?.data.importedFrom.source).toBe("t3");
  expect(projectedImport(claude.data, true)).toEqual({ imported: null });
  expect(projectedImport(claude.data)).toEqual({});
});

test("an imported thread is read only even when its header is malformed", () => {
  expect(isImported(summaryOf(nativeHeader("codex")))).toBe(true);
  expect(isImported({ imported: null } as ThreadSummary)).toBe(true);
  expect(importSource({ imported: null } as ThreadSummary)).toBeNull();
  expect(importedAt({ imported: null } as ThreadSummary)).toBeNull();
  expect(isImported({} as ThreadSummary)).toBe(false);
  expect(isImported(undefined)).toBe(false);
  expect(importSource({} as ThreadSummary)).toBeNull();
});

test("marks and labels name the source", () => {
  expect(importLabels).toEqual({ t3: "T3", claude: "Claude Code", codex: "Codex" });
  expect(importMarks).toEqual({ t3: "T3", claude: "Claude", codex: "Codex" });
});

test("the original time is the last update, else the start, else unknown", () => {
  expect(importedAt(summaryOf(nativeHeader("claude")))).toBe(UPDATED);
  expect(importedAt(summaryOf(withOrigin("claude", { updatedAt: 0 })))).toBe(CREATED);
  expect(importedAt(summaryOf(withOrigin("codex", { updatedAt: 0, createdAt: 0 }, { ts: 0 })))).toBeNull();
  expect(importedAt(summaryOf(t3Header()))).toBe(UPDATED);
});

test("time labels drop the year only in the current year", () => {
  const now = new Date(2026, 10, 26, 12).getTime();
  const same = new Date(2026, 10, 13, 9).getTime();
  const older = new Date(2025, 0, 5, 9).getTime();
  expect(importedTimeLabel(same, "short", now)).toBe("11/13");
  expect(importedTimeLabel(same, "long", now)).toBe("11 月 13 日");
  expect(importedTimeLabel(older, "short", now)).toBe("2025/1/5");
  expect(importedTimeLabel(older, "long", now)).toBe("2025 年 1 月 5 日");
});

test("resumes only the session the header binds, with the session's working directory", () => {
  for (const source of ["claude", "codex"] as const) {
    expect(resolveImportedResume(nativeHeader(source))).toEqual({
      session: { machineId: "mac-mini", provider: source, nativeThreadId: SESSION, cwd: CWD, fork: true },
    });
    expect(resolveImportedResume(unbound(source))).toEqual({ reason: "unbound" });
    // A malformed header never resumes.
    expect(resolveImportedResume(withData(source, { readOnly: false }))).toEqual({ reason: "unbound" });
  }
  // T3: the active entry's directory wins over the header's, and a missing one blocks resume.
  const worktree = "/Users/demo/work/pay-gateway/.worktrees/retry";
  const t3 = t3Header();
  expect(resolveImportedResume({ ...t3, data: { ...t3.data, nativeSessions: [{ provider: "claude", id: SESSION, cwd: worktree, active: true }] } }))
    .toEqual({ session: { machineId: "mac-mini", provider: "claude", nativeThreadId: SESSION, cwd: worktree, fork: true } });
  expect(resolveImportedResume({ ...t3, data: { ...t3.data, nativeSessions: [{ provider: "claude", id: SESSION, cwd: null, active: true }] } }))
    .toEqual({ reason: "missing-cwd" });
  expect(resolveImportedResume({ ...t3, data: { ...t3.data, nativeSessions: [
    { provider: "claude", id: SESSION, cwd: CWD, active: true }, { provider: "codex", id: "b", cwd: CWD, active: true }] } }))
    .toEqual({ reason: "ambiguous" });
  expect(resolveImportedResume(undefined)).toEqual({ reason: "unbound" });
  // The name apps/bosund imports still works.
  expect(resolveT3Resume).toBe(resolveImportedResume);
});

test("relationships treat every import source as imported", () => {
  for (const header of [t3Header(), nativeHeader("claude"), nativeHeader("codex")]) {
    expect(relationshipHeader(header)?.imported).toBe(true);
  }
  expect(relationshipHeader({ ...t3Header(), data: { ...t3Header().data, importedFrom: undefined } })?.imported).toBe(false);
  expect(relationshipHeader(withOrigin("claude", { source: "gemini" }))?.imported).toBe(false);
});
