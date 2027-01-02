import { describe, expect, test } from "bun:test";
import { b64u, ProtocolError } from "@bosun/protocol";
import { DesktopBridgeDataSource, type BridgeSnapshotPayload } from "./desktop-bridge.ts";
import type { ArtifactItem, DataEvent } from "./types.ts";

const THREAD = "thr_art";

/** An artifact card exactly as the Rust core serializes `TimelineItemView::ArtifactCard`. */
const card = (artifactId: string, fields: Record<string, unknown> = {}) => ({
  kind: "artifact_card",
  id: artifactId,
  artifact_id: artifactId,
  title: `Title of ${artifactId}`,
  artifact_kind: "html",
  entry: null,
  byte_len: 120,
  preview_url: null,
  version: 1,
  deleted: false,
  ts_ms: 1_765_000_000_000,
  ...fields,
});

const snapshot = (
  timeline: Record<string, unknown>[],
  extra: { signedOut?: boolean; artifactPreviews?: Record<string, string> } = {},
): BridgeSnapshotPayload => {
  const summary = {
    id: THREAD,
    title: "Artifact thread",
    machineId: "dev_m1",
    machineName: "Mac Studio",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    permissionMode: "auto_edit",
    workspaceMode: "worktree",
    badge: "done",
    unreadCount: 0,
    pendingAttentionCount: 0,
    pinned: false,
    archived: false,
    preview: "",
    updatedAtMs: 1_765_000_000_000,
  };
  return {
    state: {
      connectionState: "connected",
      authState: extra.signedOut ? "signed_out" : { accountId: "acc_1", deviceId: "dev_1" },
      machines: [],
      projects: [],
      threads: [summary],
    },
    threadDetails: { [THREAD]: { summary, timeline, isRunning: false, queuedMessages: [] } },
    ...(extra.artifactPreviews ? { artifactPreviews: extra.artifactPreviews } : {}),
  } as never;
};

type Reply = { outcome?: Record<string, unknown>; snapshot?: BridgeSnapshotPayload; look?: number } | Error;

const makeBridge = (initial: BridgeSnapshotPayload, reply: (action: Record<string, unknown>) => Reply | Promise<Reply>) => {
  const actions: Record<string, unknown>[] = [];
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "test_token", client: "bosun-desktop", artifactExternalBrowser: true },
    initial,
    {
      fetchImpl: async (_input, init) => {
        const action = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        actions.push(action);
        const answer = await reply(action);
        if (answer instanceof Error) {
          return new Response(JSON.stringify({ ok: false, error: answer.message }), { status: 400 });
        }
        return new Response(JSON.stringify({ ok: true, outcome: answer.outcome ?? { kind: "ok" }, snapshot: answer.snapshot, look: answer.look }), { status: 200 });
      },
    },
  );
  const artifact = (id: string) =>
    bridge.thread(THREAD)?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === id);
  return { bridge, actions, artifact };
};

describe("desktop bridge artifacts", () => {
  test("unchanged tool rows are reused but new results with the same id replace the old view", () => {
    const row = (status: string, output: string) => ({
      id: "itm_status", kind: "tool_call", ts_ms: 5,
      record: { kind: "tool_call", status, data: { server: "chrome-devtools", name: "click", output } },
    });
    const { bridge } = makeBridge(snapshot([row("running", "")]), () => ({}));
    const first = bridge.thread(THREAD)?.items[0];
    expect(first).toMatchObject({ kind: "tool_run", steps: [{ status: "running" }] });
    expect(bridge.thread(THREAD)?.items[0]).toBe(first);
    const updated = snapshot([row("completed", "done")]);
    (bridge as unknown as { applySnapshot(value: BridgeSnapshotPayload): void }).applySnapshot(updated);
    const last = bridge.thread(THREAD)?.items[0];
    expect(last).not.toBe(first);
    expect(last).toMatchObject({ kind: "tool_run", steps: [{ status: "ok", output: "done" }] });
    bridge.close();
  });

  test("the diff of an unchanged edit is read once, and again when the edit or its project changes", () => {
    const edit = (line: string) => ({ kind: "file_edit", id: "itm_edit", path: "/work/app/a.txt", diff: `@@ -1 +1 @@\n-old\n+${line}\n`, ts_ms: 5 });
    const at = (row: Record<string, unknown>, projectPath: string) => {
      const next = snapshot([row]);
      Object.assign(next.threadDetails![THREAD]!.summary, { projectId: "prj_1" });
      Object.assign(next.state, { projects: [{ id: "prj_1", machineId: "dev_m1", name: "app", path: projectPath }] });
      return next;
    };
    const row = edit("new");
    const { bridge } = makeBridge(at(row, "/work/app"), () => ({}));
    const apply = (value: BridgeSnapshotPayload) => (bridge as unknown as { applySnapshot(value: BridgeSnapshotPayload): void }).applySnapshot(value);
    const diff = () => {
      const item = bridge.thread(THREAD)?.items[0];
      return item?.kind === "tool_run" ? item.steps[0]?.diff : undefined;
    };
    const first = diff();
    expect(first).toBeDefined();
    expect(JSON.stringify(first)).toContain("new");
    expect(diff()).toBe(first!);
    apply(at(edit("newer"), "/work/app"));
    expect(JSON.stringify(diff())).toContain("newer");
    apply(at(row, "/work"));
    expect(diff()).not.toBe(first!);
    bridge.close();
  });

  test("a page's message and a deletion go to the thread's machine, and count only when it says so", async () => {
    const start = snapshot([card("art_html", { replies: true }), { kind: "user_message", id: "itm_1", text: "ok", ts_ms: 1, via: { artifact: "art_html", version: 2 } }]);
    Object.assign(start.state, { machines: [{ id: "dev_m1", name: "Mac Studio", platform: "macos", online: true, runtimes: [] }] });
    let answer: Record<string, unknown> = { thread: THREAD, disposition: "queued" };
    const { bridge, actions, artifact } = makeBridge(start, () => ({ outcome: { kind: "changed", answer } }));
    expect(artifact("art_html")?.replies).toBe(true);
    expect(bridge.thread(THREAD)?.items.find(item => item.kind === "user")).toMatchObject({ via: { artifact: "art_html", version: 2 } });

    expect(await bridge.replyArtifact(THREAD, { artifact: "art_html", version: 1, data: { ok: true } })).toEqual({ disposition: "queued" });
    const failure = await bridge.deleteArtifact(THREAD, "art_html").catch(err => err);
    expect((failure as ProtocolError).code).toBe("delivery_unknown");
    answer = { thread: THREAD, disposition: "applied" };
    await bridge.deleteArtifact(THREAD, "art_html");
    expect(actions.map(action => [action.kind, action.machineId, action.command])).toEqual([
      ["changeMachine", "dev_m1", { op: "artifact_reply", thread: THREAD, artifact: "art_html", version: 1, data: { ok: true }, origin: "user" }],
      ["changeMachine", "dev_m1", { op: "artifact_delete", thread: THREAD, artifact: "art_html", origin: "user" }],
      ["changeMachine", "dev_m1", { op: "artifact_delete", thread: THREAD, artifact: "art_html", origin: "user" }],
    ]);
    bridge.close();
  });

  test("reads and saves the pictures of messages through the desktop app", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const { bridge, actions } = makeBridge(snapshot([]), action =>
      action.attachmentId === "att_gone"
        ? new Error("no")
        : { outcome: { file: { format: "blob", data: b64u(bytes), truncated: false } } });
    expect(await bridge.readAttachment(THREAD, "itm_1", "att_1")).toEqual(bytes);
    expect(await bridge.readProjectImage(THREAD, "a.png")).toEqual(bytes);
    await bridge.saveFile("a.png", bytes);
    expect(actions).toEqual([
      { kind: "readAttachment", threadId: THREAD, itemId: "itm_1", attachmentId: "att_1" },
      { kind: "readProjectFile", threadId: THREAD, path: "a.png", list: false, whole: true },
      { kind: "saveFile", name: "a.png", data: b64u(bytes) },
    ]);
    await expect(bridge.readAttachment(THREAD, "itm_1", "att_gone")).rejects.toMatchObject({ code: "attachment_not_synced" });
  });

  test("maps kind, version, size, mime and deletion from the Rust card", () => {
    const { bridge, artifact } = makeBridge(
      snapshot([
        card("art_html", { version: 3, byte_len: 4096 }),
        card("art_site", { artifact_kind: "site", entry: "index.html", byte_len: 2048 }),
        card("art_md", { artifact_kind: "markdown" }),
        card("art_txt", { artifact_kind: "text" }),
        card("art_pdf", { artifact_kind: "pdf" }),
        card("art_gone", { artifact_kind: "markdown", version: 5, deleted: true, byte_len: 0 }),
        { kind: "artifact_card", id: "art_bare", artifactId: "art_bare", title: "Bare", byteLen: 7, tsMs: 5 },
      ]),
      () => ({}),
    );

    expect(artifact("art_html")).toEqual({
      kind: "artifact",
      id: "art_html",
      title: "Title of art_html",
      artifactKind: "html",
      version: 3,
      bytes: 4096,
      mime: "text/html",
      state: "active",
      ts: 1_765_000_000_000,
    });
    expect(artifact("art_site")).toMatchObject({ artifactKind: "site", mime: "application/zip", bytes: 2048, state: "active" });
    expect(artifact("art_md")).toMatchObject({ artifactKind: "markdown", mime: "text/markdown" });
    expect(artifact("art_txt")).toMatchObject({ artifactKind: "text", mime: "text/plain" });
    // A kind this UI does not know is shown as text, never interpreted as markup.
    expect(artifact("art_pdf")).toMatchObject({ artifactKind: "text", mime: "text/plain" });
    expect(artifact("art_gone")).toMatchObject({ artifactKind: "markdown", version: 5, bytes: 0, state: "deleted" });
    expect(artifact("art_bare")).toMatchObject({ artifactKind: "text", version: 1, bytes: 7, state: "active" });
    bridge.close();
  });

  test("demo previews still come with the snapshot", () => {
    const { bridge, artifact } = makeBridge(
      snapshot([card("art_demo")], { artifactPreviews: { art_demo: "<h1>demo</h1>" } }),
      () => ({}),
    );
    expect(artifact("art_demo")?.previewHtml).toBe("<h1>demo</h1>");
    bridge.close();
  });

  test("loadArtifactPreview fetches once, attaches verified content and notifies listeners", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { bridge, actions, artifact } = makeBridge(
      snapshot([card("art_html", { version: 2 }), card("art_md", { artifact_kind: "markdown" })]),
      async action => {
        if (action.artifactId === "art_html") {
          await gate;
          return { outcome: { kind: "artifactPreview", artifactId: "art_html", version: 2, html: "<h1>verified</h1>" } };
        }
        return { outcome: { kind: "artifactPreview", artifactId: "art_md", version: 1, text: "# verified" } };
      },
    );
    const events: DataEvent[] = [];
    bridge.subscribe(event => events.push(event));

    // Two panes asking at once share one request.
    const first = bridge.loadArtifactPreview(THREAD, "art_html");
    const second = bridge.loadArtifactPreview(THREAD, "art_html");
    expect(artifact("art_html")?.previewHtml).toBeUndefined();
    release!();
    await Promise.all([first, second]);
    expect(actions).toEqual([{ kind: "loadArtifactPreview", threadId: THREAD, artifactId: "art_html" }]);
    expect(artifact("art_html")).toMatchObject({ previewHtml: "<h1>verified</h1>", version: 2 });
    expect(artifact("art_html")?.previewText).toBeUndefined();
    expect(events).toContainEqual({ type: "thread", threadId: THREAD });

    // Already loaded: no second round trip.
    await bridge.loadArtifactPreview(THREAD, "art_html");
    expect(actions).toHaveLength(1);

    await bridge.loadArtifactPreview(THREAD, "art_md");
    expect(artifact("art_md")).toMatchObject({ previewText: "# verified" });
    expect(artifact("art_md")?.previewHtml).toBeUndefined();
    expect(actions).toHaveLength(2);
    bridge.close();
  });

  test("a preview only counts for the version it was verified for", async () => {
    let next: Reply = { outcome: { kind: "artifactPreview", artifactId: "art_html", version: 1, html: "<h1>v1</h1>" } };
    const { bridge, actions, artifact } = makeBridge(snapshot([card("art_html")]), () => next);
    await bridge.loadArtifactPreview(THREAD, "art_html");
    expect(artifact("art_html")?.previewHtml).toBe("<h1>v1</h1>");

    // A new version arrives with the next snapshot: the old content is not shown for it.
    next = { snapshot: snapshot([card("art_html", { version: 2 })]) };
    await bridge.interrupt(THREAD); // any answer may carry the next snapshot
    expect(artifact("art_html")).toMatchObject({ version: 2 });
    expect(artifact("art_html")?.previewHtml).toBeUndefined();

    // The core answered for a version the card no longer shows: nothing is attached.
    next = { outcome: { kind: "artifactPreview", artifactId: "art_html", version: 1, html: "<h1>stale</h1>" } };
    await bridge.loadArtifactPreview(THREAD, "art_html");
    expect(artifact("art_html")?.previewHtml).toBeUndefined();
    next = { outcome: { kind: "artifactPreview", artifactId: "art_html", version: 2, html: "<h1>v2</h1>" } };
    await bridge.loadArtifactPreview(THREAD, "art_html");
    expect(artifact("art_html")?.previewHtml).toBe("<h1>v2</h1>");

    // Deleted: the content goes away and is not requested again.
    next = { snapshot: snapshot([card("art_html", { version: 3, deleted: true, byte_len: 0 })]) };
    await bridge.interrupt(THREAD); // any answer may carry the next snapshot
    expect(artifact("art_html")).toMatchObject({ state: "deleted", bytes: 0 });
    expect(artifact("art_html")?.previewHtml).toBeUndefined();
    const before = actions.length;
    const refused = await bridge.loadArtifactPreview(THREAD, "art_html").catch(err => err);
    expect(refused).toBeInstanceOf(ProtocolError);
    expect((refused as ProtocolError).code).toBe("not_found");
    expect(await bridge.loadArtifactPreview(THREAD, "art_missing").catch(err => (err as ProtocolError).code)).toBe("not_found");
    expect(actions).toHaveLength(before);
    bridge.close();
  });

  test("a new version does not join the load of the one before, and content does not wait for the rest of the app", async () => {
    const answers: ((reply: Reply) => void)[] = [];
    let latest: BridgeSnapshotPayload | undefined;
    const { bridge, actions, artifact } = makeBridge(snapshot([card("art_html")]), action =>
      action.kind === "loadArtifactPreview" ? new Promise(resolve => answers.push(resolve)) : { snapshot: latest! });
    const content = (version: number): Reply => ({ outcome: { kind: "artifactPreview", artifactId: "art_html", version, html: `<h1>v${version}</h1>` }, look: 9_999 });
    const first = bridge.loadArtifactPreview(THREAD, "art_html");
    latest = snapshot([card("art_html", { version: 2 })]);
    await bridge.interrupt(THREAD);
    const second = bridge.loadArtifactPreview(THREAD, "art_html");
    expect(actions.filter(action => action.kind === "loadArtifactPreview")).toHaveLength(2);
    const started = performance.now();
    answers[1]!(content(2));
    await second;
    expect(artifact("art_html")?.previewHtml).toBe("<h1>v2</h1>");
    answers[0]!(content(1));
    await first;
    expect(artifact("art_html")?.previewHtml).toBe("<h1>v2</h1>");
    expect(performance.now() - started).toBeLessThan(1_000);
    bridge.close();
  });

  test("signing out drops loaded previews", async () => {
    let next: Reply = { outcome: { kind: "artifactPreview", artifactId: "art_html", version: 1, html: "<h1>private</h1>" } };
    const { bridge, artifact } = makeBridge(snapshot([card("art_html")]), () => next);
    await bridge.loadArtifactPreview(THREAD, "art_html");
    expect(artifact("art_html")?.previewHtml).toBe("<h1>private</h1>");
    next = { snapshot: snapshot([card("art_html")], { signedOut: true }) };
    await bridge.interrupt(THREAD); // any answer may carry the next snapshot
    expect(artifact("art_html")?.previewHtml).toBeUndefined();
    bridge.close();
  });

  test("Rust artifact errors become the sentences the web client shows", async () => {
    let failure = "";
    const { bridge } = makeBridge(
      snapshot([card("art_html"), card("art_site", { artifact_kind: "site", entry: "index.html" })]),
      () => new Error(failure),
    );
    const load = async (artifactId: string, message: string) => {
      failure = message;
      const err = await bridge.loadArtifactPreview(THREAD, artifactId).catch(e => e);
      expect(err).toBeInstanceOf(ProtocolError);
      return { code: (err as ProtocolError).code, message: (err as ProtocolError).message };
    };

    expect(await load("art_html", "Artifact unavailable (integrity): the content does not match the signed record")).toEqual({
      code: "integrity",
      message: "产物内容完整性校验失败，已阻止显示",
    });
    expect(await load("art_html", "Artifact unavailable (not_found): the stored object no longer exists")).toEqual({
      code: "not_found",
      message: "没有找到产物文件，它可能还没上传。请让生成它的电脑保持在线，再重试",
    });
    expect(await load("art_html", "Artifact unavailable (offline): artifacts need a connection to the account relay")).toEqual({
      code: "disconnected",
      message: "未连接中继，恢复连接后可加载产物",
    });
    expect(await load("art_html", "Artifact unavailable (not_synced): no verified record")).toEqual({
      code: "unavailable",
      message: "该产物的正文尚未同步到此客户端，暂无法在此预览",
    });
    for (const code of ["storage_unavailable", "transfer"]) {
      expect(await load("art_html", `Artifact unavailable (${code}): x`)).toEqual({
        code: "unavailable",
        message: "暂无法从中继存储下载该产物，请稍后重试",
      });
    }
    expect((await load("art_html", "Artifact unavailable (timeout): x")).message).toBe("从中继存储下载该产物超时，请稍后重试");
    expect((await load("art_html", "Artifact unavailable (too_large): x")).code).toBe("too_large");
    expect((await load("art_html", "Artifact unavailable (brand_new_code): x")).message).toBe("产物下载失败");
    expect(await load("art_html", "Artifact unavailable (unsupported): x")).toEqual({
      code: "unsupported",
      message: "该产物存放在账号现在没有配置的 S3 存储中，无法读取",
    });
    // Anything else is passed through untouched.
    expect((await load("art_html", "Thread not found: thr_art")).message).toBe("Thread not found: thr_art");

    // Opening in the browser reports the same failures the same way.
    failure = "Artifact unavailable (integrity): x";
    const opened = await bridge.openArtifactExternal(THREAD, "art_site").catch(e => e);
    expect((opened as ProtocolError).message).toBe("产物内容完整性校验失败，已阻止显示");
    failure = "Artifact unavailable (unsupported): x";
    const byos = await bridge.openArtifactExternal(THREAD, "art_site").catch(e => e);
    expect((byos as ProtocolError).message).toBe("该产物存放在账号现在没有配置的 S3 存储中，无法读取");
    bridge.close();
  });
});

test("answers and approvals keep the agent that made them, and a subtask card shows its work", () => {
  const approval = (id: string, fields: Record<string, unknown>) => ({
    kind: "approval_request", id, request_id: id, bind: "b", tool: "tool", title: "t", status: "pending", ts_ms: 1, ...fields,
  });
  const initial = snapshot([
    { kind: "assistant_message", id: "a1", markdown: "old", streaming: false, ts_ms: 1 },
    { kind: "assistant_message", id: "a2", markdown: "new", streaming: false, ts_ms: 2 },
    approval("ap1", {
      approval_type: "tool", once_only: true,
      action: { server: "bosun", name: "spawn_task", input: { target: "dev_x", runtime: "agy", text: "看一下" } },
    }),
    approval("ap2", { approval_type: "command", command: "make", once_only: false }),
    // Reading names a path, as an edit does.
    approval("ap3", {
      approval_type: "tool", tool: "Read", path: "/etc/x", changes: [{ path: "/etc/x", kind: "update", diff: "" }],
      action: { server: "claude", name: "Read", input: { file_path: "/etc/x" } },
    }),
  ]);
  (initial as unknown as { threadDetails: Record<string, object> }).threadDetails[THREAD] = {
    ...initial.threadDetails![THREAD], itemRuntimes: { a1: "codex", ap1: "codex" },
  };
  const bridge = makeBridge(initial, () => ({})).bridge;
  const [a1, a2, ap1, ap2, ap3] = bridge.thread(THREAD)!.items;
  expect(a1).toMatchObject({ runtime: "Codex" });
  expect(a2).toMatchObject({ runtime: "Claude Code" });
  expect(ap1).toMatchObject({ who: "Codex · Mac Studio", onceOnly: true, tasks: [{ text: "看一下", where: ["未知机器", "Antigravity"] }] });
  expect(ap2).toMatchObject({ who: "Claude Code · Mac Studio" });
  expect(ap2).not.toHaveProperty("onceOnly");
  expect(ap3).toMatchObject({ type: "tool", tool: { server: "claude", name: "Read" } });
  expect(ap3).not.toHaveProperty("diffs");
  bridge.close();
});
