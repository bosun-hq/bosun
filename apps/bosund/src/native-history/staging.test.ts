import { expect, test } from "bun:test";
import { parseRecordBody } from "@bosun/protocol";
import { appendFile, mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventLog } from "../eventlog.ts";
import { DaemonStore } from "../store.ts";
import { T3PublicationQueue } from "../t3/publication.ts";
import { nativeHistoryScope } from "./index.ts";
import { stageNativeHistory } from "./staging.ts";

test("stages each native history once across interrupted and incremental scans", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-history-staging-"));
  const state = join(home, "state.db");
  const cwd = join(home, "work");
  const projects = join(home, ".claude", "projects", "work");
  const timestamp = "2026-11-02T09:00:00.000Z";
  const createdAt = Date.parse(timestamp);
  const env = { HOME: home };
  const account = "account-fixture";
  const machine = "machine-fixture";
  const options = { account, machine, env, now: createdAt + 15 * 60_000,
    accountKey: { key: "fixture-key", secret: new Uint8Array(32) }, projects: {
    resolve: () => undefined, list: () => [{ id: "prj_work", path: cwd }],
  } };
  const line = (sessionId: string, directory: string, text: string) =>
    JSON.stringify({ type: "user", sessionId, cwd: directory, timestamp, message: { role: "user", content: text } }) + "\n";
  const source = async (name: string, sessionId: string, directory: string, text: string, append = false) => {
    const file = join(projects, name + ".jsonl");
    if (append) await appendFile(file, line(sessionId, directory, text));
    else await Bun.write(file, line(sessionId, directory, text));
    await utimes(file, createdAt / 1000, createdAt / 1000);
  };
  let store = new DaemonStore(new SqliteEventLog(state));
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(projects, { recursive: true });
    await source("first", "native-id", cwd, "Original prompt");
    const initialQueue = new T3PublicationQueue(store.log.db);
    expect(await stageNativeHistory(store, { ...options, eligible: () => initialQueue.pending().length === 0 }))
      .toEqual({ sessions: 1, records: 2, complete: false });

    store.close();
    store = new DaemonStore(new SqliteEventLog(state));
    await source("first", "native-id", cwd, "Appended prompt", true);
    await source("second", "missing-cwd", join(home, "missing"), "Second prompt");
    expect(await stageNativeHistory(store, { ...options, eligible: () => true }))
      .toMatchObject({ sessions: 1, records: 3, complete: true,
        summary: { groups: [{ project: null, sessions: 1 }, { project: "prj_work", sessions: 1 }] } });
    await source("first", "native-id", cwd, "Rewritten prefix");
    expect(await stageNativeHistory(store, { ...options, eligible: () => true }))
      .toMatchObject({ sessions: 0, records: 0, complete: true,
        summary: { errors: 1, groups: [{ project: null, sessions: 1 }, { project: "prj_work", sessions: 1 }] } });
    store.close();
    store = new DaemonStore(new SqliteEventLog(state));
    await source("third", "later", cwd, "Later prompt");
    expect(await stageNativeHistory(store, { ...options, eligible: () => true }))
      .toMatchObject({ sessions: 1, records: 2, complete: true,
        summary: { groups: [{ project: null, sessions: 1 }, { project: "prj_work", sessions: 2 }] } });
    const queue = new T3PublicationQueue(store.log.db);
    const pending = queue.pending();
    expect(pending).toHaveLength(3);
    expect(pending.every(request => request.staged_thread.startsWith(nativeHistoryScope(account, machine)))).toBe(true);
    const decoder = new TextDecoder();
    const records = pending.map(({ staged_thread }) => queue.records(staged_thread, 0, 3)
      .map(({ payload }) => parseRecordBody(JSON.parse(decoder.decode(payload)))));
    const bound = records.find(([header]) => header?.native?.thread === "native-id");
    expect(bound?.[0]).toMatchObject({
      ts: createdAt,
      native: { provider: "claude", thread: "native-id" },
      data: {
        mode: "read_only",
        importedFrom: { source: "claude", sessionId: "native-id", createdAt },
        nativeSessions: [{ provider: "claude", id: "native-id", active: true }],
      },
    });
    expect(bound?.[1]?.data.text).toBe("Original prompt");
    expect(bound?.[2]).toMatchObject({ item: "itm_history_2", data: { text: "Appended prompt" } });
    expect(records.find(([header]) => header?.native?.thread === "later")?.[1]?.data.text).toBe("Later prompt");
    const unbound = records.find(([header]) => !header?.native);
    expect(unbound?.[0]?.data.nativeSessions).toEqual([]);
    expect(unbound?.[1]?.data.text).toBe("Second prompt");
    expect(await stageNativeHistory(store, { ...options, account: "other-account", eligible: () => true }))
      .toMatchObject({ sessions: 3, records: 6, complete: true });
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("resumes bounded batches and updates the group without rewriting the historical header", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-history-candidate-"));
  const cwd = join(home, "candidate");
  const dir = join(home, ".claude", "projects", "candidate");
  const tick = Date.parse("2026-11-22T09:00:00.000Z");
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  let registered: { id: string; path: string }[] = [];
  const options = {
    account: "fixture", machine: "fixture", env: { HOME: home }, now: tick + 11 * 60_000,
    accountKey: { key: "fixture-key", secret: new Uint8Array(32) },
    projects: { resolve: () => undefined, list: () => registered },
    grouping: { candidates: [{ candidate: "cand_fixture", path: cwd }] },
    eligible: () => true,
  };
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(dir, { recursive: true });
    const file = join(dir, "session.jsonl");
    const lines = Array.from({ length: 1002 }, (_, index) => JSON.stringify({
      type: "user", sessionId: "candidate-session", cwd, timestamp: new Date(tick).toISOString(),
      message: { role: "user", content: `Message ${index + 1}` },
    }));
    await Bun.write(file, lines.join("\n") + "\n");
    await utimes(file, tick / 1_000, tick / 1_000);
    expect(await stageNativeHistory(store, options)).toMatchObject({
      sessions: 1, records: 1001, summary: { candidateMatched: 1, groups: [] },
    });
    registered = [{ id: "prj_candidate", path: cwd }];
    expect(await stageNativeHistory(store, { ...options, regroupOnly: true })).toMatchObject({
      sessions: 0, records: 1,
      summary: { candidateMatched: 0, groups: [{ project: "prj_candidate", sessions: 1 }], skipped: 0, errors: 0 },
    });
    expect(await stageNativeHistory(store, options)).toMatchObject({ sessions: 0, records: 2 });
    expect(await stageNativeHistory(store, options)).toMatchObject({ sessions: 0, records: 0 });
    const queue = new T3PublicationQueue(store.log.db);
    const [pending] = queue.pending();
    expect(pending?.through_seq).toBe(1004);
    const decode = ({ payload }: { payload: Uint8Array }) => parseRecordBody(JSON.parse(new TextDecoder().decode(payload)));
    expect(queue.records(pending!.staged_thread, 0, 1).map(decode)[0]?.data.group).toEqual({
      kind: "candidate", candidate: "cand_fixture",
    });
    expect(queue.records(pending!.staged_thread, 1001, 3).map(decode)).toMatchObject([
      { kind: "notice", data: { code: "import_project_changed", project: "prj_candidate" } },
      { item: "itm_history_1001" },
      { item: "itm_history_1002" },
    ]);
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("regroups staged imports with a saved cwd without counting them as candidates", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-history-ungrouped-"));
  const project = join(home, "working-copy");
  const cwd = join(project, "nested");
  const missing = join(project, "missing");
  const dir = join(home, ".claude", "projects", "working-copy");
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  const tick = Date.parse("2026-11-22T09:00:00.000Z");
  const queue = new T3PublicationQueue(store.log.db);
  let registered: { id: string; path: string }[] = [];
  const options = {
    account: "fixture", machine: "machine", env: { HOME: home }, now: tick + 11 * 60_000,
    accountKey: { key: "fixture-key", secret: new Uint8Array(32) },
    projects: { resolve: () => undefined, list: () => registered },
    eligible: () => true,
  };
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(dir, { recursive: true });
    const write = async (name: string, path: string) => {
      const file = join(dir, name + ".jsonl");
      await Bun.write(file, JSON.stringify({
        type: "user", sessionId: name, cwd: path, timestamp: new Date(tick).toISOString(),
        message: { role: "user", content: "Fixture message" },
      }) + "\n");
      await utimes(file, tick / 1_000, tick / 1_000);
      return file;
    };
    const transcript = await write("saved-cwd", cwd);
    await write("missing-cwd", missing);
    expect(await stageNativeHistory(store, options)).toMatchObject({
      sessions: 2, records: 4, summary: { candidateMatched: 0, groups: [{ project: null, sessions: 2 }] },
    });
    expect(await stageNativeHistory(store, { ...options, account: "other-account" })).toMatchObject({
      sessions: 2, records: 4,
    });
    const decode = ({ payload }: { payload: Uint8Array }) => parseRecordBody(JSON.parse(new TextDecoder().decode(payload)));
    const scoped = queue.pending().filter(row => row.staged_thread.startsWith(nativeHistoryScope(options.account, options.machine)));
    const original = scoped.map(row => ({
      staged: row.staged_thread, header: decode(queue.records(row.staged_thread, 0, 1)[0]!),
    }));
    expect(original.every(({ header }) => header.data.project === null)).toBe(true);
    expect(original.map(({ header }) => header.data.group)).toEqual([{ kind: "none" }, { kind: "none" }]);
    await rm(transcript);
    registered = [{ id: "prj_working-copy", path: project }];
    const regroup = { ...options, regroupOnly: true, regroupUnassociated: true };
    expect(await stageNativeHistory(store, { ...regroup, eligible: () => false })).toEqual({
      sessions: 0, records: 0, complete: false,
    });
    expect(await stageNativeHistory(store, regroup)).toMatchObject({
      sessions: 0, records: 1, summary: {
        candidateMatched: 0, groups: [{ project: null, sessions: 1 }, { project: "prj_working-copy", sessions: 1 }],
      },
    });
    expect(await stageNativeHistory(store, regroup)).toMatchObject({ records: 0 });
    for (const { staged, header } of original) {
      expect(decode(queue.records(staged, 0, 1)[0]!)).toEqual(header);
      const appended = queue.records(staged, 2, 1).map(decode);
      expect(appended).toEqual(header.native ? [{
        item: "itm_import_project_changed", kind: "notice", status: "completed", ts: options.now,
        data: { code: "import_project_changed", project: "prj_working-copy" },
      }] : []);
    }
    const other = queue.pending().filter(row => row.staged_thread.startsWith(nativeHistoryScope("other-account", options.machine)));
    expect(other.map(row => row.through_seq)).toEqual([2, 2]);
    const published = other.map(({ staged_thread }) => ({
      staged: staged_thread, header: decode(queue.records(staged_thread, 0, 1)[0]!),
    })).find(({ header }) => header.native)!;
    const writerThread = "thr_published_fixture";
    queue.advance(published.staged, writerThread, 2, 2, 0);
    let opens = 0;
    const otherOptions = { ...options, account: "other-account", openPublishedHeader: (thread: string) => {
      expect(thread).toBe(writerThread);
      opens++;
      return published.header;
    } };
    expect(await stageNativeHistory(store, otherOptions)).toMatchObject({ sessions: 0, records: 0 });
    expect(opens).toBe(0);
    expect(await stageNativeHistory(store, { ...otherOptions, regroupOnly: true, regroupUnassociated: true }))
      .toMatchObject({ records: 1 });
    expect(opens).toBe(1);
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("stops at the cumulative record cap and reports one error per scan", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-history-cap-"));
  const cwd = join(home, "project");
  const dir = join(home, ".claude", "projects", "project");
  const now = Date.now();
  const quiet = (now - 11 * 60_000) / 1_000;
  const store = new DaemonStore(new SqliteEventLog(join(home, "state.db")));
  const diagnostics: string[] = [];
  const options = {
    account: "fixture", machine: "fixture", env: { HOME: home }, now,
    accountKey: { key: "fixture-key", secret: new Uint8Array(32) },
    onDiagnostic: (code: string) => diagnostics.push(code),
    eligible: () => true,
  };
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(dir, { recursive: true });
    const file = join(dir, "session.jsonl");
    const line = JSON.stringify({ type: "user", sessionId: "large-session", cwd,
      message: { role: "user", content: "Message" } }) + "\n";
    await Bun.write(file, line.repeat(10_001));
    await utimes(file, quiet, quiet);
    for (let scan = 0; scan < 9; scan++) await stageNativeHistory(store, options);
    expect(await stageNativeHistory(store, options)).toMatchObject({ records: 999, summary: { errors: 1 } });
    expect(await stageNativeHistory(store, options)).toMatchObject({ records: 0, summary: { errors: 1 } });
    expect(diagnostics).toEqual(["record_cap", "record_cap"]);
    expect(new T3PublicationQueue(store.log.db).pending()[0]?.through_seq).toBe(10_000);
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});
