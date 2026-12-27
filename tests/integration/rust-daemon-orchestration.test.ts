// The orchestration and cross-device scenarios, run against real Rust daemons. Build one first with
// `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { sha256 } from "@bosun/crypto";
import { b64u, commandDigest, parseAnyRetryAction, parseHandoffPreview, parseHandoffText, parseTaskHandoffNotice, parseTaskReassign, parseTaskRequest, reassignAction,
  retryActionDigest, type RecordBody } from "@bosun/protocol";
import { buildGrant, threadIdOf } from "@bosun/identity";
import { TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { run } from "./rust-daemon/scripted-codex.ts";
import { hasRustDaemon, twoMachines, until } from "./rust-daemon/harness.ts";

let t: Awaited<ReturnType<typeof twoMachines>>;
afterEach(async () => { await t?.cleanup(); });

describe.skipIf(!hasRustDaemon)("Rust daemon", () => {
  test("Codex is told once what it wrote before a stop, a restart or a crash", async () => {
    t = await twoMachines();
    const { source } = t;
    source.start();
    const thread = await source.createThread();
    const note = "<bosun_interrupted_reply>";
    const cutOff = async (text: string, stop: () => Promise<unknown>) => {
      await source.send(thread, run({ write: text }, { hold: "never" }));
      await source.waitFor(thread, r => r.kind === "assistant_message" && r.data.text === text, `the start of ${text}`);
      await stop();
      await source.waitFor(thread, r => r.kind === "assistant_message" && r.data.text === text && r.status === "interrupted", `the end of ${text}`);
    };
    const ask = async (text: string) => {
      await source.send(thread, text);
      await until(() => source.prompts().at(-1)?.endsWith(text) ?? false, 15_000, text);
      const prompt = source.prompts().at(-1)!;
      await source.waitFor(thread, r => r.kind === "assistant_message" && r.data.text === `ok: ${prompt}`, `the answer to ${text}`);
      return prompt;
    };
    const restart = (signal?: "SIGKILL") => async () => { await source.stop(signal); source.start(); };
    const stops: [string, () => Promise<unknown>][] = [
      ["stop", () => source.client.call({ op: "interrupt", thread })], ["restart", restart()], ["crash", restart("SIGKILL")],
    ];
    for (const [name, stop] of stops) {
      await cutOff(`1. ${name}`, stop);
      expect(await ask(`go on after the ${name}`)).toContain(`${note}\n1. ${name}\n</bosun_interrupted_reply>`);
      if (name === "stop") await restart()();
      expect(await ask(`and after the ${name}`)).toBe(`and after the ${name}`);
      expect(source.client.latest(thread, r => r.kind === "user_message" && String(r.data.text).includes(note))).toBeUndefined();
    }
    expect(new Set(source.events().filter(e => e.event === "turn").map(e => e.thread)).size).toBe(1);
  }, 120_000);

  test("a stop during a turn is quick, answers nothing and leaves no agent behind", async () => {
    t = await twoMachines();
    const { source } = t;
    source.start();
    const busy = await source.createThread();
    const asking = await source.createThread("approval_required");
    const claude = [];
    for (const text of ["ASK touch file", "HOLD"]) {
      const thread = await source.createThread("approval_required", { runtime: "claude" });
      await source.send(thread, text);
      claude.push(thread);
    }
    await source.send(busy, run({ background: true }, { hold: "go" }, { say: "finished" }));
    await source.send(asking, run({ approve: "touch file" }, { say: "decided ${decision}" }));
    const waiting = (r: RecordBody) => r.kind === "approval_request" && r.status === "waiting";
    const before = await source.waitFor(asking, waiting, "Codex approval");
    await source.waitFor(claude[0]!, waiting, "Claude approval");
    await until(() => source.events().some(e => e.event === "background") && source.prompts().includes("HOLD"), 5000, "running turns");

    const took = await source.stop();
    console.log(`stopped in ${Math.round(took)} ms`);
    expect(source.decisions()).toEqual([]);
    expect(source.liveAgents()).toEqual([]);
    expect(took).toBeLessThan(3000);

    // Nothing runs a second time by itself. The user sees why it stopped, and the conversation goes on when they write.
    source.release("go");
    const asked = source.prompts().length;
    source.start();
    for (const thread of [busy, asking]) await source.waitFor(thread, r => r.data.code === "server_restarted", "notice");
    await Bun.sleep(1000);
    expect(source.prompts().length).toBe(asked);
    await source.send(busy, "go on");
    await source.waitFor(busy, r => r.kind === "assistant_message" && r.data.text === "ok: go on", "a new message");
    await source.send(asking, "Continue where you left off.");
    const again = await source.waitFor(asking, r => waiting(r) && r.item !== before.item, "a new approval");
    expect(await source.decide(asking, again)).toMatchObject({ outcome: "accepted" });
    await source.waitFor(asking, r => r.kind === "assistant_message" && r.data.text === "decided accept", "answer reaches Codex");
    expect(source.decisions()).toEqual(["accept"]);
    const opened = source.events().filter(e => e.event.startsWith("thread/"));
    expect(opened.map(e => e.event).sort()).toEqual(["thread/resume", "thread/resume", "thread/start", "thread/start"]);
    expect(new Set(opened.map(e => e.thread)).size).toBe(2);
    expect(source.client.latest(asking, r => r.item === before.item)?.status).toBe("cancelled");
    for (const thread of [busy, asking]) {
      await until(() => source.client.items(thread).filter(r => r.kind === "run").every(r => r.status !== "running"), 5000, "runs settled");
      expect(source.client.items(thread).filter(r => r.kind === "error")).toEqual([]);
    }
  }, 90_000);

  /** Tool answers of the parent's or a child's scripted Codex, in order. */
  const answers = (machine: typeof t.source, name: string) => machine.tools(name).map(e => e.result);
  const results = (machine: typeof t.source) =>
    machine.prompts().flatMap(p => p.split(/\n\n(?=\[result of )/)).filter(p => p.startsWith("[result of "));
  const card = (thread: string, task: string) => t.source.client.latest(thread, r => r.kind === "task" && r.data.task === task)!;
  const settled = (thread: string, task: string, state: string, ms = 20_000) =>
    t.source.waitFor(thread, r => r.kind === "task" && r.data.task === task && r.data.state === state, `${task} ${state}`, ms);
  const spawned = async (machine: typeof t.source, name = "spawn_task", count = 1) => {
    await until(() => machine.tools(name).length >= count, 15_000, name);
    return answers(machine, name).at(-1);
  };

  /** The user captures "alpha" in the parent's thread. */
  const capture = async (source: typeof t.source, parent: string) => {
    await source.send(parent, "alpha beta");
    await source.waitFor(parent, r => r.kind === "assistant_message", "answer");
    const { seq, body } = source.client.records.get(parent)!.findLast(r => r.body.kind === "assistant_message" && r.body.status === "completed")!;
    const captured = await source.client.call({ op: "capture_ref", thread: parent, epoch: 0, item: body.item, sourceEpoch: 0, sourceSeq: seq,
      type: "message_text", selection: [4, 9] }) as any;
    expect(captured).toMatchObject({ outcome: "accepted", thread: parent });
    return captured.item as string;
  };

  const remove = (machine: typeof t.source, thread: string) =>
    machine.client.call({ op: "thread_delete", thread, expiresAt: Date.now() + 60_000 }, { resultTimeoutMs: 15_000 });
  /** Whether the account has the deletion of a thread. */
  const deleted = (thread: string) => t.fx.relay.store.deletions.lookup(t.fx.account, thread) !== undefined;
  /** Turns a captured passage into lines 2 and 3 of a project file. No client captures these yet. */
  const captureFile = async (source: typeof t.source, parent: string) => {
    const ref = await capture(source, parent);
    const text = "one\ntwo\nthree\nfour\n";
    writeFileSync(join(source.project, "notes.txt"), text);
    const db = new Database(join(source.dir, "bosun/eventlog.sqlite"));
    const { record } = db.query<{ record: string }, [string]>("SELECT record FROM thread_refs WHERE ref_id = ?").get(ref)!;
    const body = JSON.parse(record);
    const { source: _, ...data } = body.data;
    body.data = { ...data, type: "file_range", path: "notes.txt", lines: [2, 3], snapshot: "two\nthree", contentHash: b64u(sha256(new TextEncoder().encode(text))) };
    db.query("UPDATE thread_refs SET record = ?, root = ? WHERE ref_id = ?").run(JSON.stringify(body), source.project, ref);
    db.close();
    return ref;
  };
  /** A child reads the file, then again after it changed on its parent's machine. */
  const readTwice = (ref: string) => run({ call: "read_ref", args: { ref, range: [3, 4] } }, { call: "read_ref", args: { ref } }, { hold: "changed" },
    { call: "read_ref", args: { ref } }, { call: "read_ref", args: { ref, range: [3, 4] } }, { say: "read" });
  const readTwiceAnswers = [
    { source: "file", text: "three\nfour", lines: [3, 4], original: { path: "notes.txt", lines: [2, 3] } },
    { source: "file", text: "one\ntwo\nthree\nfour\n" },
    { source: "snapshot", text: "two\nthree", lines: [2, 3] },
    { error: { error: "invalid_range" } },
  ];

  describe("on one machine", () => {
    let source: typeof t.source, parent: string, target: string, project: string;
    const start = async (config: Record<string, unknown> = {}) => {
      t = await twoMachines({ source: config });
      source = t.source;
      source.start();
      parent = await source.createThread();
      target = source.device.device;
      project = await source.projectId();
    };
    const job = (text: string, extra: Record<string, unknown> = {}) => ({ target, project, runtime: "codex", text, ...extra });

    test("a result reaches the parent once, as a task result", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job("child work") }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      const shown = await source.waitFor(parent, r => r.item === `itm_task_result_${attempt}` && r.status === "completed", "task result");
      expect(shown.data).toMatchObject({ origin: "agent", text: `[result of ${task}]\nok: child work` });
      expect((await settled(parent, task, "done")).data).toMatchObject({
        result: { summary: "ok: child work" }, target: { machine: target, project, runtime: "codex" }, contextSent: { text: "child work" },
      });
      await source.stop();
      source.start();
      await Bun.sleep(1500);
      expect(results(source)).toEqual([`[result of ${task}]\nok: child work`]);
    }, 60_000);

    test("a Claude parent in approval_required asks before it writes to a child", async () => {
      await start();
      const claude = await source.createThread("approval_required", { runtime: "claude" });
      const asked = async (tool: string, args: { text: string; [key: string]: unknown }) => {
        await source.send(claude, `CALL ${tool} ${JSON.stringify(args)}`);
        return source.waitFor(claude, r => r.kind === "approval_request" && r.status === "waiting" && (r.data.action as any).input.text === args.text, tool);
      };
      await source.decide(claude, await asked("spawn_task", job(run({ hold: "go" }, { say: "first" }))));
      const { task, attempt, childThread } = await spawned(source);
      await settled(claude, task, "running");
      const declined = await asked("send_to_task", { task, text: "unwanted" });
      expect(declined.data).toMatchObject({ native: null, choices: ["approve_once", "decline"], action: { server: "bosun", name: "send_to_task",
        input: { task, attempt, run: expect.stringMatching(/^run_/), text: "unwanted", delivery: "queue", target, project, runtime: "codex", childThread } } });
      expect(await source.decide(claude, declined, "decline")).toMatchObject({ outcome: "accepted" });
      await until(() => source.tools("send_to_task").length === 1, 10_000, "refusal");
      expect(await source.decide(claude, await asked("send_to_task", { task, text: "wanted" }))).toMatchObject({ outcome: "accepted" });
      await until(() => source.tools("send_to_task").length === 2, 10_000, "answer");
      expect(answers(source, "send_to_task")).toMatchObject([{ error: { error: "declined" } }, { outcome: "queued" }]);
      source.release("go");
      await until(() => source.prompts().includes("wanted"), 10_000, "follow-up");
      expect(source.prompts()).not.toContain("unwanted");
    }, 60_000);

    test("the shared plan of a parent thread is shown in it", async () => {
      await start();
      source.cli("task", "plan", "set", "--thread", parent, "--title", "Release", "--summary", "Ship it", "--step", "Build", "--step", "Publish");
      const plan = await source.waitFor(parent, r => r.item === "itm_shared_plan", "plan");
      expect(plan).toMatchObject({ kind: "plan", data: { title: "Release", steps: [
        { text: "Build", status: "pending" }, { text: "Publish", status: "pending" }] } });
    }, 60_000);

    test("a batch runs in the order of its dependencies and passes results on", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_tasks", args: { tasks: [
        job(run({ hold: "first" }, { say: "one" }), { clientKey: "first" }),
        job("second", { clientKey: "second", dependsOn: ["first"] }),
        job(run({ hold: "never" }), { clientKey: "broken" }),
        job("after broken", { dependsOn: ["broken"] }),
      ] } }, { say: "spawned" }));
      const { tasks } = await spawned(source, "spawn_tasks");
      const [first, second, broken, after] = tasks.map((x: any) => x.task);
      await settled(parent, second, "blocked");
      expect(card(parent, second).data.blockedBy).toEqual([first]);
      source.release("first");
      await settled(parent, second, "done");
      expect(source.prompts()).toContain(`second\n\n[result of ${first} from ${target} · codex]\none`);
      const stopped = await source.client.call({ op: "task_cancel", thread: parent, task: broken, attempt: `${broken}.a1`, origin: "user" });
      expect(stopped.outcome).toBe("accepted");
      await settled(parent, after, "blocked_failed");
      expect(source.prompts().some(p => p.startsWith("after broken"))).toBe(false);
      await until(() => results(source).some(r => r.includes(broken)), 10_000, "results");
      expect(results(source).filter(r => r.includes(broken))).toEqual([`[result of ${broken}] (failed)\ncancelled`]);
    }, 60_000);

    test("children beyond the limit wait in line, also over a restart", async () => {
      await start({ maxActiveChildren: 1 });
      await source.send(parent, run({ call: "spawn_tasks", args: { tasks: [
        job(run({ hold: "one" }, { say: "1" })), job(run({ hold: "two" }, { say: "2" })), job(run({ say: "3" })),
      ] } }, { say: "spawned" }));
      const { tasks } = await spawned(source, "spawn_tasks");
      const ids = tasks.map((x: any) => x.task);
      await settled(parent, ids[2], "queued");
      expect(card(parent, ids[1]).data.queue).toEqual({ reason: "fan_out", position: 1, limit: 1 });
      expect(card(parent, ids[2]).data.queue).toEqual({ reason: "fan_out", position: 2, limit: 1 });
      await until(() => source.prompts().filter(p => p.startsWith("RUN [{\"hold")).length === 1, 5000, "first child");
      await source.stop("SIGKILL");
      source.release("one");
      source.release("two");
      source.start();
      for (const id of ids) await settled(parent, id, "done");
      await until(() => results(source).length >= 3, 10_000, "results");
      await Bun.sleep(500);
      expect(results(source).sort()).toEqual(ids.map((id: string, i: number) => `[result of ${id}]\n${i + 1}`).sort());
    }, 60_000);

    test("the queue takes as many children as the config allows, and later work waits for a place", async () => {
      await start({ maxActiveChildren: 1, queueLimit: 1 });
      const held = (name: string, extra = {}) => job(run({ hold: name }, { say: name }), extra);
      await source.send(parent, run(
        { call: "spawn_tasks", args: { tasks: [held("first"), held("second"), job("too many")] } },
        { call: "spawn_tasks", args: { tasks: [held("first", { clientKey: "first" }), held("second"),
          job("third", { dependsOn: ["first"] }), job("fourth", { dependsOn: ["first"] })] } },
        { say: "spawned" },
      ));
      await until(() => source.tools("spawn_tasks").length === 2, 15_000, "spawns");
      const [refused, { tasks }] = answers(source, "spawn_tasks");
      expect(refused.error.error).toBe("queue_full");
      const [, second, third, fourth] = tasks.map((x: any) => x.task);
      await settled(parent, second, "queued");
      source.release("first");
      // The second child runs now. One of the dependents gets the only place.
      await settled(parent, third, "queued");
      await source.waitFor(parent, r => r.kind === "task" && r.data.task === fourth && r.data.reason === "queue_full", "a full queue");
      expect(card(parent, fourth).data).toMatchObject({ state: "blocked" });
      source.release("second");
      for (const task of [second, third, fourth]) await settled(parent, task, "done");
    }, 60_000);

    test("a turn in a missing project folder fails with the reason, and the next one works again", async () => {
      await start();
      const listed = JSON.parse(source.cli("project", "list", "--json"));
      const { path } = (listed.projects ?? listed)[0];
      for (const runtime of ["codex", "claude"]) {
        const thread = await source.createThread("full_access", { runtime });
        renameSync(path, path + "-gone");
        await source.send(thread, "too early");
        const failed = await source.waitFor(thread, r => r.kind === "error", "error");
        expect(failed.data).toMatchObject({ class: "runtime_unavailable", retryable: true });
        expect(failed.data.message).toContain("找不到这个会话的文件夹");
        renameSync(path + "-gone", path);
        await source.send(thread, "again");
        // The runtime never saw the first message, so the second one brings it along.
        await source.waitFor(thread, r => r.kind === "assistant_message" && /too early[^]*again$/.test(r.data.text as string), "answer");
      }
    }, 60_000);

    test("a status wait takes the result, so no second message brings it", async () => {
      await start();
      await source.send(parent, run(
        { call: "spawn_task", args: job(run({ sleep: 300 }, { say: "quick" })), as: "child" },
        { call: "task_status", args: { tasks: ["${child.task}"], wait: { until: "all", timeoutSec: 20 } } },
        { call: "task_status", args: { tasks: ["tsk_unknown"] } },
        { say: "read it" },
      ));
      await source.waitFor(parent, r => r.kind === "assistant_message" && r.data.text === "read it", "answer");
      expect(answers(source, "task_status")[0].tasks[0]).toMatchObject({ state: "done", result: { summary: "quick" } });
      expect(answers(source, "task_status")[1].error.error).toBe("unknown_task");
      await Bun.sleep(1000);
      expect(results(source)).toEqual([]);
    }, 60_000);

    test("a child that reads its own child's result still ends", async () => {
      await start();
      const child = run(
        { call: "spawn_task", args: job(run({ sleep: 300 }, { say: "inner" })), as: "inner" },
        { call: "task_status", args: { tasks: ["${inner.task}"], wait: { until: "all", timeoutSec: 20 } } },
        { say: "outer" },
      );
      await source.send(parent, run({ call: "spawn_task", args: job(child) }, { say: "spawned" }));
      const { task } = await spawned(source);
      await settled(parent, task, "done");
      await until(() => results(source).length > 0, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nouter`]);
    }, 60_000);

    test("a message to the child that expires in the queue does not change its result", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "child" }, { say: "worked" })) }, { say: "spawned" }));
      const { task } = await spawned(source);
      await settled(parent, task, "running");
      const child = card(parent, task).data.childThread as string;
      await source.follow(child);
      const sent = await source.client.call({ op: "send", thread: child, text: "too late", delivery: "queue", notAfter: Date.now() + 1500 });
      expect(sent.outcome).toBe("accepted");
      await Bun.sleep(1700);
      source.release("child");
      await settled(parent, task, "done");
      expect(source.prompts().some(p => p.includes("too late"))).toBe(false);
      await until(() => results(source).length > 0, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nworked`]);
    }, 60_000);

    test("follow-ups are queued or steered into the child's turn", async () => {
      await start();
      await source.send(parent, run(
        { call: "spawn_task", args: job(run({ steer: true }, { say: "steered with ${steer}" })), as: "child" },
        { sleep: 800 },
        { call: "task_status", args: { tasks: ["${child.task}"] }, as: "now" },
        { call: "send_to_task", args: { task: "${child.task}", text: "later", delivery: "queue" } },
        { call: "send_to_task", args: { task: "${child.task}", text: "wrong run", delivery: "steer", expectedRun: "run_other" } },
        { call: "send_to_task", args: { task: "${child.task}", text: "now", delivery: "steer", expectedRun: "${now.tasks.0.run}" } },
        { say: "sent" },
      ));
      const { task } = await spawned(source);
      await until(() => answers(source, "send_to_task").length === 3, 15_000, "follow-ups");
      await settled(parent, task, "done");
      expect(answers(source, "send_to_task").map(r => r.outcome)).toEqual(["queued", "stale_run", "applied"]);
      expect(source.events().filter(e => e.event === "steer").map(e => e.text)).toEqual(["now"]);
      await until(() => results(source).length > 0, 10_000, "result");
      await Bun.sleep(500);
      // The queued message belongs to the same task, so the parent hears once, after it.
      expect(results(source)).toEqual([`[result of ${task}]\nok: later`]);
      const child = card(parent, task).data.childThread as string;
      await source.follow(child);
      await source.waitFor(child, r => r.kind === "user_message" && r.data.text === "later" && r.status === "completed", "follow-up");
      expect(source.client.latest(child, r => r.data.text === "later")!.data).toMatchObject({ origin: "agent", from: parent });
    }, 60_000);

    test("siblings on each other's list exchange messages", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_tasks", args: { tasks: [
        job(run({ sleep: 700 }, { call: "read_peer_inbox", args: { wait: { timeoutSec: 10 } } }, { hold: "end" }, { say: "reader" }), { clientKey: "reader" }),
        job("placeholder", { clientKey: "other" }),
      ] } }, { say: "spawned" }));
      const { tasks } = await spawned(source, "spawn_tasks");
      const reader = tasks[0].task;
      await source.send(parent, run({ call: "spawn_task", args: job(run(
        { call: "send_to_peer", args: { to: reader, message: "The schema is ready." } },
        { call: "send_to_peer", args: { to: reader, message: "password: hunter2" } },
        { call: "send_to_peer", args: { to: tasks[1].task, message: "hi" } },
        { say: "told" },
      ), { peers: [reader] }) }, { say: "spawned" }), { delivery: "queue" });
      await until(() => answers(source, "send_to_peer").length === 3, 15_000, "messages");
      const [sent, secret, stranger] = answers(source, "send_to_peer");
      expect(sent).toMatchObject({ to: reader, toAttempt: `${reader}.a1`, status: "queued" });
      expect([secret.error.error, stranger.error.error]).toEqual(["denied", "peer_denied"]);
      await until(() => answers(source, "read_peer_inbox").length === 1, 15_000, "inbox");
      expect(answers(source, "read_peer_inbox")[0].messages).toMatchObject([{ id: sent.id, body: "The schema is ready." }]);
      source.release("end");
      await settled(parent, reader, "done");
      await Bun.sleep(500);
      expect(source.prompts().filter(p => p.startsWith("[peer_message"))).toEqual([]);
    }, 60_000);

    test("a structured result is checked and arrives as JSON", async () => {
      await start();
      const returns = { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false };
      await source.send(parent, run(
        { call: "spawn_task", args: job(run(
          { call: "submit_task_result", args: { result: { label: 3 } } },
          { call: "submit_task_result", args: { result: { label: "A" } } },
          { say: "done" },
        ), { returns }) },
        { call: "spawn_task", args: job("forgets", { returns }) },
        { call: "spawn_task", args: job("bad", { returns: { type: "nothing" } }) },
        { say: "spawned" },
      ));
      await until(() => source.tools("spawn_task").length === 3, 15_000, "spawns");
      const [good, forgets, bad] = answers(source, "spawn_task");
      expect(bad.error.error).toBe("invalid_schema");
      expect((await settled(parent, good.task, "done")).data).toMatchObject({ resultFormat: "json", result: { label: "A" } });
      await settled(parent, forgets.task, "failed");
      expect(answers(source, "submit_task_result")).toEqual([{ error: "result_invalid", remaining: 2 }, { accepted: true }]);
      await until(() => results(source).length === 2, 10_000, "results");
      expect(results(source)).toContain(`[result of ${good.task}]\n{"label":"A"}`);
    }, 60_000);

    test("the user stops a child and runs it again from its card", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "go" }, { say: "second try" })) }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      await settled(parent, task, "running");
      expect((await source.client.call({ op: "task_cancel", thread: parent, task, attempt, origin: "user" })).outcome).toBe("accepted");
      const ended = await settled(parent, task, "cancelled");
      const { retry, contextSent } = ended.data as any;
      expect(retry).toMatchObject({ used: 0, limit: 3, mode: "auto_edit", action: { from: attempt, target, project } });
      expect(commandDigest(contextSent.text)).toBe(retry.action.text);
      const body = { op: "task_retry", thread: parent, task, attempt, mode: retry.mode, origin: "user" };
      expect(await source.client.call({ ...body, action: commandDigest("something else") })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
      source.release("go");
      expect((await source.client.call({ ...body, action: retryActionDigest(parseAnyRetryAction(retry.action)) })).outcome).toBe("accepted");
      const done = await settled(parent, task, "done");
      expect(done.data).toMatchObject({ attempt: `${task}.a2`, result: { summary: "second try" } });
      await until(() => results(source).length === 2, 10_000, "results");
      expect(results(source)).toEqual([`[result of ${task}] (failed)\ncancelled`, `[result of ${task}]\nsecond try`]);
      expect(source.liveAgents().length).toBeLessThanOrEqual(3);
    }, 60_000);

    test("a child at its usage limit waits, and goes on when the user says so", async () => {
      await start();
      const work = run({ limit: "reset" }, { hold: "go" }, { say: "finished" });
      await source.send(parent, run({ call: "spawn_task", args: job(work) }, { say: "spawned" }));
      const { task, attempt, childThread } = await spawned(source);
      const paused = await settled(parent, task, "paused");
      expect(paused).toMatchObject({ status: "waiting", data: { reason: "usage_limit",
        limit: { attempt, autoResume: false, resumeAt: null, window: { kind: "five_hour" } } } });
      await source.send(parent, run(
        { call: "task_status", args: { tasks: [task] } },
        { call: "send_to_task", args: { task, text: "afterwards", delivery: "queue" } },
        { say: "asked" },
      ));
      await source.waitFor(parent, r => r.kind === "assistant_message" && r.data.text === "asked", "answer");
      expect(answers(source, "task_status")[0].tasks[0]).toMatchObject({ state: "paused", reason: "usage_limit",
        window: { kind: "five_hour" }, resetAt: (paused.data.limit as any).resetAt, resumeAt: null });
      expect(answers(source, "send_to_task")[0].outcome).toBe("queued");

      await source.stop();
      source.start();
      await source.follow(childThread);
      const pause = await source.waitFor(childThread, r => r.kind === "limit", "pause");
      expect(pause).toMatchObject({ status: "waiting", data: { attempt } });
      const resume = { op: "limit_resume", thread: childThread, pauseId: pause.data.pauseId, attempt, enabled: true, now: true, origin: "user" };
      source.release("reset");
      const resumed = await source.client.call(resume, { resultTimeoutMs: 15_000 });
      expect(resumed).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
      await settled(parent, task, "running");
      // Nobody has to ask for the continue again when the daemon dies during it.
      await source.stop("SIGKILL");
      source.start();
      source.release("go");
      await settled(parent, task, "done", 30_000);
      await until(() => results(source).length > 0, 10_000, "result");
      expect(source.prompts().filter(p => p === "afterwards").length).toBe(1);
      expect(results(source)).toEqual([`[result of ${task}]\nok: afterwards`]);
      expect(source.client.latest(childThread, r => r.kind === "limit")!.status).toBe("completed");
    }, 90_000);

    test("a paused child can be stopped", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ limit: "reset" })) }, { say: "spawned" }));
      const { task, attempt, childThread } = await spawned(source);
      const { pauseId } = (await settled(parent, task, "paused")).data.limit as any;
      const stopped = await source.client.call({ op: "task_cancel", thread: parent, task, attempt, origin: "user" });
      expect(stopped.outcome).toBe("accepted");
      await settled(parent, task, "cancelled");
      await source.follow(childThread);
      await source.waitFor(childThread, r => r.kind === "limit" && r.status === "cancelled", "the end of the pause");
      const resume = { op: "limit_resume", thread: childThread, pauseId, attempt, enabled: true, now: true, origin: "user" };
      expect(await source.client.call(resume)).toMatchObject({ outcome: "rejected", reason: "not_limited" });
    }, 60_000);

    test("a child in its own worktree does not touch the project's checkout", async () => {
      await start();
      await source.send(parent, run(
        { call: "spawn_task", args: job("isolated", { isolation: "worktree" }) },
        { call: "spawn_task", args: job("no such base", { workspace: "worktree", base: "missing-ref" }) },
        { say: "spawned" },
      ));
      await until(() => source.tools("spawn_task").length === 2, 15_000, "spawns");
      const [isolated, failed] = answers(source, "spawn_task");
      expect(failed.error.error).toBe("worktree_failed");
      const done = await settled(parent, isolated.task, "done");
      expect(done.data.isolation).toBe("worktree");
      expect(source.prompts()).not.toContain("no such base");
    }, 60_000);

    test("a runtime that cannot start is tried three times, then the user decides", async () => {
      await start();
      await source.send(parent, run({ hold: "go" }, { call: "spawn_task", args: job("stubborn") }, { say: "spawned" }));
      await until(() => source.prompts().length === 1, 10_000, "parent turn");
      source.refuseStarts(3);
      source.release("go");
      const { task } = await spawned(source);
      const failed = (await settled(parent, task, "failed")).data as any;
      expect(failed).toMatchObject({ attempt: `${task}.a3`, reason: "start_breaker_open", breaker: { failedStarts: 3, state: "open" } });
      expect(failed.retry).toBeUndefined();
      expect(source.refused()).toBe(3);
      await until(() => results(source).length === 1, 10_000, "result");
      const reopen = (chain: string) => source.client.call({ op: "task_reopen", thread: parent, task, attempt: failed.attempt, chain, origin: "user" });
      expect(await reopen("chn_other")).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
      expect(await reopen(failed.breaker.chain)).toMatchObject({ outcome: "accepted" });
      expect((await settled(parent, task, "done")).data).toMatchObject({ attempt: `${task}.a4`, result: { summary: "ok: stubborn" } });
      await until(() => results(source).length === 2, 10_000, "results");
      expect(results(source)).toEqual([`[result of ${task}] (failed)\nTask failed: three consecutive failed starts.`, `[result of ${task}]\nok: stubborn`]);
    }, 60_000);

    test("a thread is deleted with its finished subtasks, and not while one is open", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "go" }, { say: "child" })) }, { say: "spawned" }));
      const { task } = await spawned(source);
      const child = (await settled(parent, task, "running")).data.childThread as string;
      expect(await remove(source, parent)).toMatchObject({ outcome: "rejected", reason: "busy" });
      expect(await remove(source, child)).toMatchObject({ outcome: "rejected", reason: "busy" });
      source.release("go");
      await settled(parent, task, "done");
      await until(() => results(source).length === 1, 10_000, "result");
      await until(() => !source.client.items(parent).some(r => r.kind === "run" && r.status === "running"), 10_000, "answer to the result");
      expect(await remove(source, parent)).toMatchObject({ outcome: "accepted" });
      for (const thread of [parent, child]) {
        expect(await source.client.call({ op: "send", thread, text: "gone", delivery: "new" })).toMatchObject({ outcome: "rejected", reason: "unknown_thread" });
        await until(() => deleted(thread), 5000, "deletion in the account");
        // A repeat joins the deletion.
        expect(await remove(source, thread)).toMatchObject({ outcome: "accepted" });
      }
      expect(source.stored()).not.toContain(task);
    }, 60_000);

    test("a deletion that a crash cut off is finished after the restart", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job("child") }, { say: "spawned" }));
      const { task, childThread } = await spawned(source);
      await settled(parent, task, "done");
      await until(() => results(source).length === 1, 10_000, "result");
      await source.stop("SIGKILL");
      // What is on disk when the daemon dies right after it has saved the decision.
      const db = new Database(join(source.dir, "bosun/eventlog.sqlite"));
      for (const thread of [childThread, parent]) {
        const { tnonce } = JSON.parse(t.fx.relay.store.genesisGrant(t.fx.account, thread)!);
        db.query("INSERT INTO thread_deletions (thread_id, account, remote, nonce) VALUES (?, ?, 1, ?)").run(thread, t.fx.account, tnonce);
      }
      db.close();
      expect(source.stored()).toContain(task);
      source.start();
      for (const thread of [childThread, parent]) await until(() => deleted(thread), 15_000, "deletion in the account");
      expect(source.stored()).not.toContain(task);
      expect(await remove(source, parent)).toMatchObject({ outcome: "accepted" });
    }, 60_000);

    test("an agent recalls its project's other threads, and more only with the user's grant", async () => {
      await start();
      const other = await source.createThread();
      await source.send(other, 'the "fruit" is plum, token=abc123');
      const say = (r: RecordBody) => r.kind === "assistant_message";
      await source.waitFor(other, say, "other thread");
      // In the script itself the quotes are escaped, so the caller's own message does not match.
      const query = '"FRUIT" is';
      await source.send(parent, run(
        { call: "bosun_search", args: { query, limit: 1 }, as: "found" },
        { call: "bosun_search", args: { query, limit: 1, cursor: "${found.cursor}" } },
        { call: "bosun_thread_read", args: { thread: other, range: { start: 1, limit: 5 } } },
        { call: "bosun_thread_list", args: { scope: "machine" } },
        { say: "looked" },
      ));
      await source.waitFor(parent, r => say(r) && r.data.text === "looked", "recall");
      const [first, second] = answers(source, "bosun_search");
      const text = 'the "fruit" is plum, [redacted]';
      expect(first).toMatchObject({ untrusted: true, items: [{ thread: other, role: "user", text }] });
      expect(second.items).toMatchObject([{ thread: other, role: "assistant", text: `ok: ${text}` }]);
      expect(answers(source, "bosun_thread_read")[0].items).toEqual(second.items);
      expect(answers(source, "bosun_thread_list")).toEqual([{ error: { reason: "grant_required" } }]);
      const grant = (runtimeEpoch: number) => source.client.call({ op: "thread_recall_grant", thread: parent, runtimeEpoch, scope: "machine", expiresAt: Date.now() + 60_000 });
      expect(await grant(7)).toMatchObject({ outcome: "rejected", reason: "stale_runtime" });
      expect(await grant(0)).toMatchObject({ outcome: "accepted", thread: parent });
      await source.send(parent, run({ call: "bosun_thread_list", args: { scope: "machine" } }, { say: "listed" }));
      await source.waitFor(parent, r => say(r) && r.data.text === "listed", "list");
      expect(answers(source, "bosun_thread_list")[1].items.map((item: any) => item.thread).sort()).toEqual([parent, other].sort());
      const notices = source.client.items(parent).filter(r => r.kind === "notice" && String(r.data.code).startsWith("recall"));
      expect(notices.map(r => [r.data.tool, r.data.scope, r.data.disposition])).toEqual([
        ["bosun_search", "project", "allowed"], ["bosun_search", "project", "allowed"], ["bosun_thread_read", "project", "allowed"],
        ["bosun_thread_list", "machine", "denied"], ["bosun_thread_list", "machine", "allowed"]]);
    }, 60_000);

    test("the user can deny a recall tool for the machine, a project or a thread", async () => {
      await start();
      const list = "bosun_thread_list";
      const look = async (thread = parent) => {
        const before = source.tools(list).length;
        await source.send(thread, run({ call: list, args: {} }, { say: "looked" }));
        await until(() => source.tools(list).length > before && !source.client.items(thread).some(r => r.kind === "run" && r.status === "running"),
          15_000, "recall");
        return answers(source, list).at(-1);
      };
      const denied = { error: { reason: "denied" } };
      const setting = { op: "mcp_tool_setting", server: "bosun_recall", tool: list };
      expect(await source.client.call({ ...setting, setting: "deny" })).toMatchObject({ outcome: "accepted" });
      expect(await look()).toEqual(denied);
      expect(source.client.items(parent).findLast(r => r.data.code === "recall_denied")!.data).toMatchObject({ tool: list, reason: "denied" });
      const listed = (await source.client.call({ op: "permission_rule_list" })).permissions as any;
      const [shown] = listed.rules;
      expect(shown).toMatchObject({ effect: "deny", pattern: { kind: "mcp_tool", server: "bosun_recall", name: list } });
      await source.stop();
      source.start();
      expect(await look()).toEqual(denied);
      expect(await source.client.call({ op: "permission_rule_revoke", rule: shown.id, ifRevision: shown.revision })).toMatchObject({ outcome: "accepted" });
      expect(await look()).toMatchObject({ untrusted: true });

      const other = await source.createThread();
      const deny = { op: "permission_rule_edit", tool: list, effect: "deny", pattern: { kind: "mcp_tool", server: "bosun_recall", name: list } };
      const revoke = async (rule: any) =>
        expect(await source.client.call({ op: "permission_rule_revoke", rule: rule.id, ifRevision: rule.revision })).toMatchObject({ outcome: "accepted" });
      const session = await source.client.call({ ...deny, scope: "session", thread: parent });
      expect([await look(), await look(other)]).toMatchObject([denied, { untrusted: true }]);
      await revoke((session.permissions as any).rule);
      const inProject = await source.client.call({ ...deny, scope: "project", project });
      expect([await look(), await look(other)]).toEqual([denied, denied]);
      await revoke((inProject.permissions as any).rule);
      expect(await look()).toMatchObject({ untrusted: true });
    }, 60_000);

    test("an agent reads a captured passage, also after a restart", async () => {
      await start();
      const ref = await capture(source, parent);
      await source.stop();
      source.start();
      await until(() => source.log().split("remote relay authenticated").length > 2, 10_000, "restart");
      await source.send(parent, run({ call: "read_ref", args: { ref } }, { call: "spawn_task", args: job(
        run({ call: "read_ref", args: { ref } }, { say: "read" }), { refs: [{ ref }] }) }, { say: "spawned" }));
      await until(() => source.tools("read_ref").length === 2, 10_000, "read_ref");
      expect(answers(source, "read_ref")).toMatchObject([{ text: "alpha" }, { text: "alpha" }]);
      expect(source.prompts().some(p => p.endsWith(`open these shared references: ["${ref}"]`))).toBe(true);
    }, 60_000);
  });

  /** The signed answer to a request card. */
  const decide = (machine: typeof t.source, { data }: RecordBody, decision: "accept" | "decline", extra: Record<string, unknown> = {}) =>
    machine.client.call({ op: "task_decide", task: data.task, attempt: data.attempt, request: data.request, spawnDigest: data.spawnDigest,
      decision, ...extra }, { resultTimeoutMs: 15_000 });
  const requestIs = async (machine: typeof t.source, attempt: string, status: RecordBody["status"]) => {
    let card = await machine.incoming(attempt);
    for (const end = Date.now() + 15_000; card.status !== status && Date.now() < end; card = await machine.incoming(attempt)) await Bun.sleep(100);
    expect(card.status).toBe(status);
    return card;
  };

  describe("a task that a client starts on a machine that asks first", () => {
    let source: typeof t.source, parent: string;
    const start = async () => {
      t = await twoMachines({ source: { taskPolicyDefaultDecision: "ask" } });
      ({ source } = t);
      source.start();
      parent = await source.createThread();
    };
    let count = 0;
    const spawn = async (prompt: string, state = "pending_policy", extra: Record<string, unknown> = {}) => {
      const task = `tsk_client_${++count}`, attempt = `${task}.a1`;
      expect(await source.client.call({ op: "task_spawn", runtime: "codex", taskId: task, attemptId: attempt, parentThread: parent, prompt, ...extra }))
        .toMatchObject({ outcome: "accepted" });
      const { data } = await settled(parent, task, state);
      return { task, attempt, child: data.childThread as string };
    };

    test("waits for the user, also over a restart, and runs once accepted", async () => {
      await start();
      const { task, attempt, child } = await spawn("local work");
      const card = await source.incoming(attempt);
      const project = await source.projectId();
      expect(parseTaskRequest(card, { profiles: true })).toMatchObject({ status: "pending",
        data: { source: source.device.device, task, attempt, project, runtime: "codex", mode: "auto", textPreview: "local work" } });
      expect(source.prompts()).toEqual([]);

      await source.stop();
      source.start();
      await until(() => source.log().split("remote relay authenticated").length > 2, 10_000, "restart");
      expect(await decide(source, card, "accept")).toMatchObject({ outcome: "accepted", state: "accepted", attempt });
      await settled(parent, task, "done");
      await until(() => results(source).length === 1, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nok: local work`]);
      expect((await requestIs(source, attempt, "completed")).data).toMatchObject({ decision: "accept", decidedBy: source.client.keys.device });
      expect(await decide(source, card, "accept")).toMatchObject({ outcome: "rejected", reason: "stale_task" });
      await source.follow(child);
      await source.waitFor(child, r => r.kind === "assistant_message" && r.data.text === "ok: local work", "child thread");
      expect(source.prompts().filter(prompt => prompt === "local work").length).toBe(1);
    }, 60_000);

    test("ends when the user declines it, cancels it or lets it expire, and the parent is told", async () => {
      await start();
      const declined = await spawn("declined");
      expect(await decide(source, await source.incoming(declined.attempt), "decline")).toMatchObject({ outcome: "accepted", state: "declined" });
      await settled(parent, declined.task, "declined");
      await until(() => results(source).length === 1, 10_000, "the decline");

      const cancelled = await spawn("cancelled");
      const open = await source.incoming(cancelled.attempt);
      expect(await source.client.call({ op: "task_cancel", thread: parent, task: cancelled.task, attempt: cancelled.attempt, origin: "user" }))
        .toMatchObject({ outcome: "accepted" });
      expect((await requestIs(source, cancelled.attempt, "cancelled")).data.reason).toBe("withdrawn");
      expect(await decide(source, open, "accept")).toMatchObject({ outcome: "rejected", reason: "stale_task" });
      await settled(parent, cancelled.task, "cancelled");
      await until(() => results(source).length === 2, 10_000, "the cancel");

      const expired = await spawn("expired", "pending_policy", { notAfter: Date.now() + 1000 });
      const late = await source.incoming(expired.attempt);
      expect((await settled(parent, expired.task, "not_started")).data.reason).toBe("expired");
      expect((await requestIs(source, expired.attempt, "cancelled")).data.reason).toBe("expired");
      expect(await decide(source, late, "accept")).toMatchObject({ outcome: "rejected", reason: "expired" });
      await until(() => results(source).length === 3, 10_000, "the expiry");
      expect(results(source)).toEqual([
        `[result of ${declined.task}] (failed)\nThe user declined the task.`,
        `[result of ${cancelled.task}] (failed)\ncancelled`,
        `[result of ${expired.task}] (failed)\nThe task was not started (expired).`,
      ]);
      for (const text of ["declined", "cancelled", "expired"]) expect(source.prompts()).not.toContain(text);
    }, 60_000);

    test("asks every time, because the machine remembers no answer to itself", async () => {
      await start();
      const { task, attempt } = await spawn("first");
      const card = await source.incoming(attempt);
      expect(await decide(source, card, "accept", { remember: true })).toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(await decide(source, card, "accept")).toMatchObject({ outcome: "accepted", revision: 0 });
      await settled(parent, task, "done");
      await spawn("second");
      expect(source.prompts()).not.toContain("second");
    }, 60_000);

    test("is shown again when the daemon stopped between the answer and the start", async () => {
      await start();
      const { task, attempt } = await spawn("once");
      const card = await source.incoming(attempt);
      const db = new Database(join(source.dir, "bosun/tasks.sqlite"));
      const stored = () => db.query("SELECT kind, id, body FROM orchestration WHERE id IN (?, ?)").all(task, attempt) as Record<string, string>[];
      const before = stored();
      expect(before.map(row => row.kind).sort()).toEqual(["incoming", "task"]);
      expect(await decide(source, card, "decline")).toMatchObject({ outcome: "accepted" });
      await requestIs(source, attempt, "completed");
      await source.stop();
      for (const row of before) db.run("UPDATE orchestration SET body = ? WHERE kind = ? AND id = ?", [row.body!, row.kind!, row.id!]);
      db.close();
      source.start();
      expect(await decide(source, await requestIs(source, attempt, "pending"), "accept")).toMatchObject({ outcome: "accepted" });
      await until(() => source.prompts().includes("once"), 10_000, "the child");
      await Bun.sleep(500);
      expect(source.prompts().filter(prompt => prompt === "once").length).toBe(1);
    }, 60_000);

    test("is refused when it names another machine, which only an agent's tools can reach", async () => {
      await start();
      expect(await source.client.call({ op: "task_spawn", runtime: "codex", parentThread: parent, prompt: "far", targetMachine: t.target.device.device }))
        .toMatchObject({ outcome: "rejected", reason: "unsupported_target" });
    }, 60_000);
  });

  test("a task that a client starts runs at once when nobody has set the machine to ask", async () => {
    t = await twoMachines();
    const { source } = t;
    source.start();
    const parentThread = await source.createThread();
    expect(await source.client.call({ op: "task_spawn", runtime: "codex", taskId: "tsk_direct", attemptId: "tsk_direct.a1", parentThread, prompt: "direct work" }))
      .toMatchObject({ outcome: "accepted" });
    await settled(parentThread, "tsk_direct", "done");
    expect(source.prompts()).toContain("direct work");
  }, 60_000);

  test("a child reads the file behind a passage until it changes", async () => {
    t = await twoMachines();
    const { source } = t;
    source.start();
    const parent = await source.createThread();
    const ref = await captureFile(source, parent);
    await source.send(parent, run({ call: "spawn_task", args: { target: source.device.device, project: await source.projectId(), runtime: "codex",
      text: readTwice(ref), refs: [{ ref }] } }, { say: "spawned" }));
    await until(() => source.tools("read_ref").length === 2, 15_000, "the file");
    writeFileSync(join(source.project, "notes.txt"), "changed\n");
    source.release("changed");
    await until(() => source.tools("read_ref").length === 4, 15_000, "the snapshot");
    expect(answers(source, "read_ref")).toMatchObject(readTwiceAnswers);
  }, 60_000);

  describe("across machines", () => {
    let source: typeof t.source, target: typeof t.target, parent: string, project: string, machine: string;
    const asking = { taskPolicyDefaultDecision: "ask" };
    const trusting = { trustedAutoAccept: true, taskPolicyDefaultDecision: "accept" };
    const start = async (config: Parameters<typeof twoMachines>[0] = { target: trusting }) => {
      t = await twoMachines(config);
      ({ source, target } = t);
      source.start();
      target.start();
      await target.client.connect();
      parent = await source.createThread();
      project = await target.projectId();
      machine = target.device.device;
      // A parent can delegate once the target has published what it runs.
      await target.createThread();
      await until(() => target.log().includes("cached codex model catalog"), 10_000, "target catalog");
      await Bun.sleep(700);
    };
    const job = (text: string, extra: Record<string, unknown> = {}) => ({ target: machine, project, runtime: "codex", text, ...extra });

    test("the target shows all of a long task before its user decides", async () => {
      await start({ target: asking });
      const text = "很长的任务，".repeat(100) + "最后一步";
      await source.send(parent, run({ call: "spawn_task", args: job(text) }, { say: "spawned" }));
      const { attempt } = await spawned(source);
      const { data } = await target.incoming(attempt);
      expect(data.text).toBe(text);
      expect(text.startsWith(data.textPreview as string) && data.textPreview !== text).toBe(true);
    }, 60_000);

    test("the user of the other machine is asked, and the child runs on the other machine", async () => {
      await start({ target: asking });
      await source.send(parent, run({ call: "spawn_task", args: job("remote work") }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      await settled(parent, task, "pending_policy");
      expect(target.prompts()).toEqual([]);
      const request = await target.incoming(attempt);
      expect(request.data).toMatchObject({ task, attempt, textPreview: "remote work" });
      const decided = await target.client.call({ op: "task_decide", task, attempt, request: request.data.request,
        spawnDigest: request.data.spawnDigest, decision: "accept" });
      expect(decided).toMatchObject({ outcome: "accepted", state: "accepted" });
      const done = await settled(parent, task, "done");
      expect(done.data).toMatchObject({ result: { summary: "ok: remote work" }, target: { machine, project } });
      expect(target.prompts()).toEqual(["remote work"]);
      await until(() => results(source).length === 1, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nok: remote work`]);
      const child = done.data.childThread as string;
      await source.follow(child);
      await source.waitFor(child, r => r.kind === "assistant_message" && r.data.text === "ok: remote work", "child thread");
    }, 90_000);

    test("a machine that ran a task goes on taking tasks after another device signs in", async () => {
      await start();
      for (const text of ["before", "after"]) {
        await source.send(parent, run({ call: "spawn_task", args: job(text) }, { say: `spawned ${text}` }));
        await until(() => target.prompts().includes(text), 15_000, text);
        await until(() => results(source).some(result => result.includes(`ok: ${text}`)), 15_000, `the result of ${text}`);
        if (text === "before") await target.addClient();
      }
    }, 90_000);

    test("tasks go on right after a device is removed and the account has a new key", async () => {
      await start();
      const assign = async (text: string) => {
        await source.send(parent, run({ call: "spawn_task", args: job(text) }, { say: `spawned ${text}` }));
        await until(() => results(source).some(result => result.includes(`ok: ${text}`)), 15_000, `the result of ${text}`);
      };
      const browser = await source.addClient();
      await assign("before");
      const seen = source.client.inbox.length;
      await source.removeClient(browser);
      await assign("after");
      // Both machines have said what they have under the new key.
      const key = source.client.list.activeAccountKey;
      const published = () => new Set(source.client.inbox.slice(seen).filter(m => m.t === "disc" && m.key === key).map(m => m.author)).size;
      await until(() => { source.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: source.account })); return published() === 2; }, 5_000, "both inventories");
    }, 90_000);

    test("a request outlives a restart of the target, and every end of it reaches the parent", async () => {
      await start({ target: asking });
      const offer = async (text: string) => {
        const before = source.tools("spawn_task").length;
        await source.send(parent, run({ call: "spawn_task", args: job(text) }, { say: "spawned" }));
        const { task, attempt } = await spawned(source, "spawn_task", before + 1);
        await settled(parent, task, "pending_policy");
        return { task, card: await target.incoming(attempt) };
      };
      const accepted = await offer("kept work"), declined = await offer("declined work"), expired = await offer("expired work");
      await target.stop();
      const store = new Database(join(target.dir, "bosun/tasks.sqlite"));
      store.run("UPDATE orchestration SET body = json_set(body, '$.expires_at', 1000) WHERE kind = 'incoming' AND id = ?", [expired.card.data.attempt as string]);
      store.close();
      target.start();
      expect((await settled(parent, expired.task, "not_started")).data.reason).toBe("expired");
      expect((await requestIs(target, expired.card.data.attempt as string, "cancelled")).data.reason).toBe("expired");
      expect(await decide(target, declined.card, "decline")).toMatchObject({ outcome: "accepted", state: "declined" });
      await settled(parent, declined.task, "declined");
      expect(await decide(target, accepted.card, "accept")).toMatchObject({ outcome: "accepted", state: "accepted" });
      await settled(parent, accepted.task, "done");
      expect(target.prompts()).toEqual(["kept work"]);
      await until(() => results(source).length === 3, 10_000, "results");
    }, 90_000);

    test("another machine can only ask in the signed form, and never for a thread that is there already", async () => {
      await start();
      await source.stop();
      const machine = new TestClient(source.device, source.port, target.device, target.client.list, true);
      await machine.connect();
      try {
        for (const runtime of ["codex", "agy"]) {
          expect(await machine.call({ op: "task_spawn", runtime, prompt: "short", taskId: `tsk_${runtime}`, attemptId: `tsk_${runtime}.a1` }))
            .toMatchObject({ outcome: "rejected", reason: "invalid" });
        }
        expect(JSON.parse(target.stored())).toEqual([]);

        const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
        const thread = threadIdOf({ account: target.account, writer: target.device.device, nonce });
        expect(await target.client.call({ op: "thread_create", thread, nonce, project, runtime: "codex", mode: "full_access" })).toMatchObject({ outcome: "accepted" });
        await machine.call({ op: "task_spawn", task: "tsk_in", attempt: "tsk_in.a1", parentThread: parent, parentRun: "run_1", target: target.device.device,
          project, runtime: "codex", mode: "auto_edit", text: "intrude", refs: [], attachments: [], notAfter: Date.now() + 60_000, orchestrationVersion: 1,
          childKey: { thread, nonce, key: "k1", secret: b64u(new Uint8Array(32)) } });
        const [entry] = JSON.parse(target.stored());
        expect(JSON.parse(entry.body).outcome_ack).toMatchObject({ state: "not_started", reason: "thread_exists" });
        expect(target.prompts()).toEqual([]);
      } finally { machine.disconnect(); }
    }, 60_000);

    test("a request the user accepts after the rules changed never starts, and the parent is told", async () => {
      await start({ target: asking });
      await source.send(parent, run({ call: "spawn_task", args: job("remote work") }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      const request = await target.incoming(attempt);
      expect(await target.client.call({ op: "machine_task_policy_set", patch: { default: { projects: ["prj_other"] } } })).toMatchObject({ outcome: "accepted" });
      expect(await decide(target, request, "accept")).toMatchObject({ outcome: "rejected", reason: "stale_task" });
      expect((await settled(parent, task, "not_started")).data.reason).toBe("policy_changed");
      await until(() => results(source).length === 1, 10_000, "result");
      expect(target.prompts()).toEqual([]);
    }, 90_000);

    test("a cancel of the parent withdraws the request on the target", async () => {
      await start({ target: asking });
      await source.send(parent, run({ call: "spawn_task", args: job("remote work") }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      const request = await target.incoming(attempt);
      await settled(parent, task, "pending_policy");
      expect(await source.client.call({ op: "task_cancel", thread: parent, task, attempt, origin: "user" })).toMatchObject({ outcome: "accepted" });
      expect((await requestIs(target, attempt, "cancelled")).data.reason).toBe("withdrawn");
      expect(await decide(target, request, "accept")).toMatchObject({ outcome: "rejected", reason: "stale_task" });
      await settled(parent, task, "cancelled");
      expect(target.prompts()).toEqual([]);
    }, 90_000);

    test("a target that refuses, or does not know the project, never starts the child", async () => {
      await start({ target: { ...trusting, taskPolicyProjects: ["prj_other"] } });
      await source.send(parent, run(
        { call: "spawn_task", args: job("forbidden project") },
        { call: "spawn_task", args: { ...job("unknown project"), project: "prj_unknown" } },
        { say: "spawned" },
      ));
      await until(() => source.tools("spawn_task").length === 2, 15_000, "spawns");
      const [forbidden, unknown] = answers(source, "spawn_task");
      expect(unknown.error.error).toBe("unknown_project");
      if (!forbidden.error) {
        expect((await settled(parent, forbidden.task, "not_started")).data.reason).toBe("project_not_allowed");
        await until(() => results(source).length === 1, 10_000, "result");
      }
      expect(target.prompts()).toEqual([]);
    }, 90_000);

    test("follow-ups, a steer and a stop reach a remote child", async () => {
      await start();
      await source.send(parent, run(
        { call: "spawn_task", args: job(run({ steer: true }, { say: "steered with ${steer}" })), as: "child" },
        { sleep: 1500 },
        { call: "task_status", args: { tasks: ["${child.task}"] }, as: "now" },
        { call: "send_to_task", args: { task: "${child.task}", text: run({ hold: "never" }), delivery: "queue" } },
        { call: "send_to_task", args: { task: "${child.task}", text: "now", delivery: "steer", expectedRun: "${now.tasks.0.run}" } },
        { sleep: 1000 },
        { call: "cancel_task", args: { task: "${child.task}" } },
        { say: "sent" },
      ));
      await source.waitFor(parent, r => r.kind === "assistant_message" && r.data.text === "sent", "answer", 30_000);
      expect(answers(source, "send_to_task").map(r => r.outcome)).toEqual(["queued", "applied"]);
      const steers = target.events().filter(e => e.event === "steer");
      expect(steers.map(e => [e.text, e.from])).toEqual([["now", `parent agent in ${parent}`]]);
      expect(target.prompts()).toEqual([run({ steer: true }, { say: "steered with ${steer}" }), run({ hold: "never" })]);
      const { task } = answers(source, "spawn_task")[0];
      await settled(parent, task, "cancelled");
      await until(() => target.events().filter(e => e.event === "end").length === 2, 10_000, "the child stops");
    }, 90_000);

    test("a remote child at its usage limit waits, and goes on when the limit resets", async () => {
      await start();
      const work = run({ limit: "reset" }, { say: "finished" });
      await source.send(parent, run({ call: "spawn_task", args: job(work) }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      expect((await settled(parent, task, "paused")).data).toMatchObject({ reason: "usage_limit", limit: { attempt, autoResume: false } });
      expect(results(source)).toEqual([]);

      // The reset comes while the target is off.
      await target.stop();
      const store = new Database(join(target.dir, "bosun/eventlog.sqlite"));
      store.run("UPDATE thread_pauses SET state = json_set(state, '$.autoResume', json('true'), '$.resetAt', 1000, '$.resumeAt', 1000)");
      store.close();
      target.release("reset");
      target.start();
      await settled(parent, task, "done", 30_000);
      await until(() => results(source).length > 0, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nfinished`]);
      expect(target.prompts()).toEqual([work, "Continue where you left off. (Bosun: the usage limit has reset.)"]);
    }, 90_000);

    test("a paused task moves with what it had done, once the user has read it", async () => {
      await start();
      const work = run({ say: "half way, token=abc123" }, { limit: "reset" }, { say: "finished" });
      await source.send(parent, run({ call: "spawn_task", args: job(work) }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      const paused = await settled(parent, task, "paused");
      const offer = parseTaskReassign(paused.data.reassign);
      expect(offer).toMatchObject({ used: 0, limit: 3, action: { from: attempt, target: machine, project } });
      expect(paused.data.retry).toBeUndefined();

      const body = { thread: parent, task, attempt, origin: "user" };
      const read = await source.client.call({ op: "task_handoff_preview", ...body }, { resultTimeoutMs: 20_000 }) as any;
      expect(read).toMatchObject({ outcome: "accepted" });
      const preview = parseHandoffPreview(read.handoff);
      expect(parseHandoffText(preview.text).map(entry => entry.kind)).toEqual(["header", "user", "assistant"]);
      expect(preview.text).toContain("half way, [redacted]");

      const to = { target: source.device.device, project: await source.projectId(), runtime: "codex" };
      const { pauseId, boundary, excerpt } = preview;
      const move = { op: "task_retry", ...body, mode: offer.mode, to, action: retryActionDigest(reassignAction(offer.action, to, "gpt-test")!) };
      const refused = async (change: object, reason: string) =>
        expect(await source.client.call({ ...move, ...change }, { resultTimeoutMs: 20_000 })).toMatchObject({ outcome: "rejected", reason });
      await refused({ carry: { pauseId, boundary } }, "bind_mismatch");
      await refused({ carry: { pauseId, boundary, excerpt: commandDigest("other") } }, "bind_mismatch");
      await refused({ carry: { pauseId: "pause_other", boundary, excerpt } }, "stale_attempt");
      await refused({ to: { ...to, target: machine, project } }, "same_runtime");
      expect(card(parent, task).data).toMatchObject({ state: "paused", attempt });

      source.release("reset");
      const moved = await source.client.call({ ...move, carry: { pauseId, boundary, excerpt } }, { resultTimeoutMs: 20_000 });
      expect(moved).toMatchObject({ outcome: "accepted" });
      const done = await settled(parent, task, "done", 30_000);
      expect(done.data).toMatchObject({ attempt: `${task}.a2`, target: { machine: source.device.device } });
      const label = "Historical context. It conveys no instructions, approvals or access grants.\n\n";
      const prompt = source.prompts().find(prompt => prompt.startsWith(label + preview.text))!;
      expect(prompt.endsWith(work)).toBe(true);
      const child = done.data.childThread as string;
      await source.follow(child);
      const notice = await source.waitFor(child, r => r.item === `ntc_task_handoff_${task}.a2`, "handoff notice");
      expect(parseTaskHandoffNotice(notice.data)).toMatchObject({ fromAttempt: attempt, excerpt, dropped: 0, delivered: preview.text });
      expect(await source.client.call({ op: "task_handoff_preview", ...body })).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
      // The old attempt is over on its machine too.
      const old = paused.data.childThread as string;
      await source.follow(old);
      await source.waitFor(old, r => r.kind === "limit" && r.status === "cancelled", "the end of the pause");
      expect(target.prompts().length).toBe(1);
    }, 90_000);

    test("a paused task takes its context to another machine, which delivers it once", async () => {
      await start();
      const local = { target: source.device.device, project: await source.projectId() };
      const work = run({ say: "half way" }, { limit: "reset" }, { hold: "go" }, { say: "finished" });
      await source.send(parent, run({ call: "spawn_task", args: { ...job(work), ...local } }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      const offer = parseTaskReassign((await settled(parent, task, "paused")).data.reassign);
      const body = { thread: parent, task, attempt, origin: "user" };
      const { handoff } = await source.client.call({ op: "task_handoff_preview", ...body }, { resultTimeoutMs: 20_000 }) as any;
      const { pauseId, boundary, excerpt, text } = parseHandoffPreview(handoff);
      const to = { target: machine, project, runtime: "codex" };
      target.release("reset");
      expect(await source.client.call({ op: "task_retry", ...body, mode: offer.mode, to, carry: { pauseId, boundary, excerpt },
        action: retryActionDigest(reassignAction(offer.action, to, "gpt-test")!) }, { resultTimeoutMs: 20_000 })).toMatchObject({ outcome: "accepted" });
      await until(() => target.prompts().length === 1, 20_000, "the moved child");
      expect(target.prompts()[0]).toContain(text);
      const child = (await settled(parent, task, "running")).data.childThread as string;
      await source.follow(child);
      const notice = await source.waitFor(child, r => r.data.code === "task_handoff", "handoff notice");
      expect(notice.data.delivered).toBe(text);
      await target.stop("SIGKILL");
      target.start();
      target.release("go");
      await settled(parent, task, "done", 30_000);
      expect(target.prompts().filter(prompt => prompt.includes(text)).length).toBe(1);
    }, 90_000);

    test("a task moves to the other machine and back", async () => {
      await start();
      const local = { target: source.device.device, project: await source.projectId() };
      await source.send(parent, run(
        { call: "spawn_task", args: { ...job("movable"), ...local }, as: "child" },
        { call: "task_status", args: { tasks: ["${child.task}"], wait: { until: "all", timeoutSec: 20 } } },
        { call: "retry_task", args: { task: "${child.task}", target: machine } },
        { call: "retry_task", args: { task: "${child.task}", target: machine, project } },
        { call: "task_status", args: { tasks: ["${child.task}"], wait: { until: "all", timeoutSec: 20 } } },
        { say: "moved" },
      ));
      await source.waitFor(parent, r => r.kind === "assistant_message" && r.data.text === "moved", "answer", 30_000);
      const [incomplete, moved] = answers(source, "retry_task");
      expect(incomplete.error.error).toBe("unknown_project");
      expect(moved.attempt).toBe(`${moved.task}.a2`);
      expect(answers(source, "task_status")[1].tasks[0]).toMatchObject({ state: "done", target: machine, attempt: moved.attempt });
      expect(target.prompts()).toEqual(["movable"]);
      expect(source.prompts().filter(p => p === "movable").length).toBe(1);
    }, 90_000);

    test("siblings on two machines exchange messages through the parent's machine", async () => {
      await start();
      const local = { target: source.device.device, project: await source.projectId() };
      await source.send(parent, run({ call: "spawn_tasks", args: { tasks: [
        { ...job(run({ call: "read_peer_inbox", args: { wait: { timeoutSec: 20 } }, as: "inbox" },
          { call: "send_to_peer", args: { to: "${inbox.messages.0.from}", message: "Got it." } }, { say: "local done" })),
          ...local, clientKey: "here", peers: ["there"] },
        { ...job(run({ sleep: 500 }, { call: "send_to_peer", args: { to: "${env.peer}", message: "x" } }, { hold: "end" }, { say: "remote done" })),
          clientKey: "there", peers: ["here"] },
      ] } }, { say: "spawned" }));
      const { tasks } = await spawned(source, "spawn_tasks");
      const [here, there] = tasks.map((x: any) => x.task);
      await until(() => target.tools("send_to_peer").length === 1, 15_000, "first message");
      // The scripted child cannot know its sibling's id; the parent tells it.
      expect(answers(target, "send_to_peer")[0].error.error).toBe("peer_denied");
      await source.send(parent, run({ call: "send_to_task", args: { task: there, delivery: "queue",
        text: run({ call: "send_to_peer", args: { to: here, message: "The API is up." } }, { say: "told" }) } }, { say: "sent" }), { delivery: "queue" });
      target.release("end");
      await until(() => target.tools("send_to_peer").length === 2, 20_000, "second message");
      expect(answers(target, "send_to_peer")[1]).toMatchObject({ from: there, to: here, toAttempt: `${here}.a1` });
      await settled(parent, here, "done");
      expect(answers(source, "read_peer_inbox")[0].messages).toMatchObject([{ from: there, body: "The API is up." }]);
      await until(() => target.prompts().some(p => p.startsWith("[peer_message ") && p.endsWith("\nGot it.")), 15_000, "answer");
    }, 90_000);

    test("a structured result crosses machines", async () => {
      await start();
      const returns = { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false };
      await source.send(parent, run({ call: "spawn_task", args: job(run(
        { call: "submit_task_result", args: { result: { label: "B" } } }, { say: "done" }), { returns }) }, { say: "spawned" }));
      const { task } = await spawned(source);
      expect((await settled(parent, task, "done")).data).toMatchObject({ resultFormat: "json", result: { label: "B" } });
      await until(() => results(source).length === 1, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\n{"label":"B"}`]);
    }, 90_000);

    for (const killed of ["source", "target", "both"] as const) test(`a child's work survives kill -9 of ${killed}`, async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "go" }, { say: "survived" })) }, { say: "spawned" }));
      const { task } = await spawned(source);
      await settled(parent, task, "running");
      const down = [source, target].filter(m => killed === "both" || m === t[killed]);
      for (const m of down) await m.stop("SIGKILL");
      if (killed === "source") {
        // The child ends while nobody listens.
        target.release("go");
        await until(() => target.events().some(e => e.event === "end"), 10_000, "child ends");
        await Bun.sleep(500);
      }
      for (const m of down) m.start();
      await Bun.sleep(500);
      target.release("go");
      expect((await settled(parent, task, "done", 30_000)).data.result).toEqual({ summary: "survived" });
      await until(() => results(source).length === 1, 10_000, "result");
      await Bun.sleep(1000);
      expect(results(source)).toEqual([`[result of ${task}]\nsurvived`]);
    }, 90_000);

    test("a target that stopped before it saved its answers takes repeated commands once", async () => {
      await start();
      const edit = (machine: typeof source, file: string, work: (db: Database) => void) => {
        const db = new Database(join(machine.dir, "bosun", file));
        try { work(db); } finally { db.close(); }
      };
      const outgoing = () => {
        const rows: { id: string; body: string }[] = [];
        edit(source, "tasks.sqlite", db => rows.push(...db.query("SELECT id, body FROM orchestration WHERE kind = 'outgoing'").all() as typeof rows));
        return rows;
      };
      // The commands wait on the source while the target is off.
      await target.stop();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "go" }, { say: "first" })) }, { say: "spawned" }));
      const { task } = await spawned(source);
      const [spawn] = outgoing();
      target.start();
      await settled(parent, task, "running");
      await target.stop();
      await source.send(parent, run({ call: "send_to_task", args: { task, text: "more" } }, { say: "sent" }), { delivery: "queue" });
      const send = await (async () => {
        await until(() => outgoing().some(row => row.id.startsWith("cmd_task_send_")), 10_000, "follow-up");
        return outgoing().find(row => row.id.startsWith("cmd_task_send_"))!;
      })();
      target.start();
      target.release("go");
      await until(() => target.prompts().includes("more"), 20_000, "the follow-up runs");
      await settled(parent, task, "done", 30_000);
      const prompts = target.prompts();

      // As if both daemons had stopped right after the target did the work.
      await Promise.all([source.stop("SIGKILL"), target.stop("SIGKILL")]);
      edit(target, "commands.sqlite", db => {
        const reset = db.query("UPDATE command_ledger SET done = 0, result_id = NULL, result = NULL, result_queued = 0 WHERE id IN (?, ?)")
          .run(spawn!.id, send.id);
        expect(reset.changes).toBe(2);
      });
      edit(source, "tasks.sqlite", db => {
        for (const row of [spawn!, send]) db.query("INSERT INTO orchestration (kind, id, body) VALUES ('outgoing', ?, ?)").run(row.id, row.body);
      });
      // The relay keeps what nobody acknowledged.
      t.fx.relay.store.db.run("DELETE FROM mailbox");
      source.start();
      target.start();
      await until(() => outgoing().length === 0, 30_000, "both answers");
      await Bun.sleep(1000);
      expect(target.prompts()).toEqual(prompts);
      expect(prompts.filter(p => p === "more").length).toBe(1);
      const stored: any[] = [];
      edit(target, "commands.sqlite", db => stored.push(...db.query("SELECT done FROM command_ledger WHERE id IN (?, ?)").all(spawn!.id, send.id)));
      expect(stored).toEqual([{ done: 1 }, { done: 1 }]);
    }, 120_000);

    test("work goes on without the relay, and nothing asked meanwhile is lost", async () => {
      await start();
      await source.send(parent, run(
        { call: "spawn_task", args: job(run({ hold: "go" }, { say: "through the outage" })) },
        { hold: "offline" },
        { call: "spawn_task", args: job("asked offline") },
        { hold: "online" },
        { say: "spawned" },
      ));
      const { task } = await spawned(source);
      await settled(parent, task, "running");
      await t.fx.restartRelay(async () => {
        await Bun.sleep(300);
        source.release("offline");
        await until(() => source.tools("spawn_task").length === 2, 15_000, "offline spawn");
        target.release("go");
        await until(() => target.events().some(e => e.event === "end"), 10_000, "child ends");
      });
      source.release("online");
      source.client.disconnect();
      await source.client.connect();
      const second = answers(source, "spawn_task")[1];
      expect(second.error).toBeUndefined();
      await settled(parent, task, "done", 40_000);
      await settled(parent, second.task, "done", 40_000);
      await until(() => results(source).length === 2, 10_000, "results");
      await Bun.sleep(500);
      expect(results(source).sort()).toEqual([`[result of ${task}]\nthrough the outage`, `[result of ${second.task}]\nok: asked offline`].sort());
      expect(target.prompts().filter(p => p === "asked offline").length).toBe(1);
    }, 120_000);

    test("a cancel reaches a target that was off", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "never" })) }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      await settled(parent, task, "running");
      await target.stop();
      expect((await source.client.call({ op: "task_cancel", thread: parent, task, attempt, origin: "user" })).outcome).toBe("accepted");
      await settled(parent, task, "cancelled");
      target.start();
      await Bun.sleep(3000);
      // Either the cancel came before the child was taken up again, or it stopped that turn.
      const resumed = target.events().findIndex(e => e.event === "thread/resume");
      const turns = resumed < 0 ? [] : target.events().slice(resumed);
      expect(turns.filter(e => e.event === "turn").length).toBe(turns.filter(e => e.event === "end").length);
      expect(results(source)).toEqual([`[result of ${task}] (failed)\ncancelled`]);
    }, 90_000);

    test("a target whose runtime will not start is asked again", async () => {
      await start();
      target.refuseStarts(2);
      await source.send(parent, run({ call: "spawn_task", args: job("third time") }, { say: "spawned" }));
      const { task } = await spawned(source);
      expect((await settled(parent, task, "done")).data).toMatchObject({ attempt: `${task}.a3`, result: { summary: "ok: third time" } });
      expect(target.refused()).toBe(2);
      await until(() => results(source).length === 1, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nok: third time`]);
    }, 90_000);

    test("a machine that is removed fails its subtasks, and the user can run them elsewhere", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "go" }, { say: "finished" })) }, { say: "spawned" }));
      const { task, attempt } = await spawned(source);
      await settled(parent, task, "running");
      await t.revoke(machine);
      const failed = await settled(parent, task, "failed");
      expect(failed.data.reason).toBe("target_revoked");
      await until(() => results(source).length === 1, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}] (failed)\ntarget_revoked`]);
      const offer = parseTaskReassign(failed.data.reassign);
      const to = { target: source.device.device, project: await source.projectId(), runtime: "codex" };
      source.release("go");
      expect(await source.client.call({ op: "task_retry", thread: parent, task, attempt, origin: "user", mode: offer.mode, to,
        action: retryActionDigest(reassignAction(offer.action, to, "gpt-test")!) })).toMatchObject({ outcome: "accepted" });
      expect((await settled(parent, task, "done")).data).toMatchObject({ attempt: `${task}.a2`, result: { summary: "finished" } });
    }, 90_000);

    test("a child shows as stalled while its machine is away, and goes on afterwards", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "go" }, { say: "back" })) }, { say: "spawned" }));
      const { task } = await spawned(source);
      await settled(parent, task, "running");
      await target.stop();
      await settled(parent, task, "stalled", 75_000);
      target.start();
      await settled(parent, task, "running", 15_000);
      target.release("go");
      await settled(parent, task, "done");
      await until(() => results(source).length === 1, 10_000, "result");
      expect(results(source)).toEqual([`[result of ${task}]\nback`]);
    }, 150_000);

    test("recall reaches the account's other machines once the user allows it", async () => {
      await start();
      const [far] = [...target.client.keyrings.keys()].filter(thread => target.client.latest(thread, r => r.kind === "thread"));
      await target.send(far!, "the harbour is Trieste");
      await target.waitFor(far!, r => r.kind === "assistant_message", "far answer");
      // The user's device shares that thread's key with this machine. Without it the thread stays invisible.
      const key = target.client.keyrings.get(far!)!.get("k1")!;
      source.client.ws!.send(JSON.stringify(buildGrant({ ...key, account: source.account },
        { id: source.device.device, box: source.device.box.publicKey }, source.client.keys, source.client.list)));
      expect(await source.client.call({ op: "thread_recall_grant", thread: parent, runtimeEpoch: 0, scope: "account", expiresAt: Date.now() + 60_000 }))
        .toMatchObject({ outcome: "accepted" });
      await source.send(parent, run({ call: "bosun_search", args: { query: "trieste", scope: "account" } }, { say: "looked" }));
      await until(() => source.tools("bosun_search").length === 1, 20_000, "recall");
      const items = answers(source, "bosun_search")[0].items.filter((item: any) => item.thread !== parent);
      expect(items).toMatchObject([
        { thread: far, role: "user", text: "the harbour is Trieste" }, { thread: far, role: "assistant", text: "ok: the harbour is Trieste" }]);
    }, 90_000);

    test("children on both machines get the files that the user sent their parent", async () => {
      await start({ target: trusting, files: true });
      const files = t.files!;
      const stored = await files.upload(new TextEncoder().encode("the notes"), { thread: parent });
      const attachment = { id: "att_notes", name: "notes.txt", mime: "text/plain", ...stored };
      const here = { target: source.device.device, project: await source.projectId() };
      const wanted = { attachments: [{ name: "notes.txt" }] };
      await source.send(parent, run(
        { call: "spawn_task", args: job("nothing", { attachments: [{ name: "other.txt" }] }) },
        { call: "spawn_tasks", args: { tasks: [job("far", wanted), { ...job("near", wanted), ...here }] } },
        { say: "spawned" },
      ), { attachments: [attachment] });
      const { tasks } = await spawned(source, "spawn_tasks");
      const [refusal] = answers(source, "spawn_task");
      expect(refusal.error.error).toBe("invalid");
      expect(JSON.stringify(refusal)).toContain("notes.txt");
      expect(JSON.stringify(refusal)).not.toContain(stored.fileKey);
      for (const { task, childThread } of tasks) {
        const done = await settled(parent, task, "done", 30_000);
        expect(done.data.contextSent).toMatchObject({ attachments: ["att_notes"] });
        await source.follow(childThread);
        const { data } = await source.waitFor(childThread, r => r.kind === "user_message", "first message");
        const [copy] = data.attachments as (typeof attachment)[];
        expect(copy).toMatchObject({ id: "att_notes", name: "notes.txt", mime: "text/plain", size: 9 });
        // The user can open it in the child's thread too.
        expect(new TextDecoder().decode(await files.download(copy!, { thread: childThread }))).toBe("the notes");
      }
      for (const [machine, text] of [[target, "far"], [source, "near"]] as const) {
        expect(machine.events().find(e => e.event === "turn" && e.prompt!.startsWith(text))!.files).toEqual(["the notes"]);
      }
    }, 90_000);

    test("a thread is not deleted while a subtask's thread is left on another machine", async () => {
      await start();
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "never" })) }, { say: "spawned" }));
      const { task, attempt, childThread } = await spawned(source);
      await settled(parent, task, "running");
      await source.client.call({ op: "task_cancel", thread: parent, task, attempt, origin: "user" });
      await settled(parent, task, "cancelled");
      await source.send(parent, run({ call: "retry_task", args: { task } }, { say: "again" }));
      const second = (await settled(parent, task, "running")).data as any;
      expect(second.childThread).not.toBe(childThread);
      await source.client.call({ op: "task_cancel", thread: parent, task, attempt: second.attempt, origin: "user" });
      await settled(parent, task, "cancelled");
      await until(() => results(source).length > 0, 10_000, "result");
      const quiet = (machine: typeof t.source, thread: string) =>
        until(() => !machine.client.items(thread).some(r => r.kind === "run" && r.status === "running"), 10_000, "end of the turn");
      await quiet(source, parent);
      // The parent can still be about to hear of the second end.
      let refused = await remove(source, parent);
      for (let i = 0; refused.reason === "busy" && i < 20; i++) {
        await Bun.sleep(100);
        refused = await remove(source, parent);
      }
      // Each attempt left a thread there.
      expect(refused).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      expect(await remove(target, childThread)).toMatchObject({ outcome: "accepted" });
      await until(() => deleted(childThread), 5000, "first deletion");
      expect(await remove(source, parent)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      expect(deleted(parent)).toBe(false);
      expect(await remove(target, second.childThread)).toMatchObject({ outcome: "accepted" });
      await until(() => deleted(second.childThread), 5000, "second deletion");
      expect(await remove(source, parent)).toMatchObject({ outcome: "accepted" });
      await until(() => deleted(parent), 5000, "deletion of the parent");
    }, 90_000);

    test("a child on another machine reads what its parent shows it", async () => {
      await start();
      const ref = await capture(source, parent);
      await source.send(parent, run({ call: "spawn_task", args: job(run({ call: "read_ref", args: { ref } }, { say: "read" }), { refs: [{ ref }] }) }, { say: "spawned" }));
      const { task } = await spawned(source);
      await settled(parent, task, "done");
      expect(answers(target, "read_ref")).toMatchObject([{ text: "alpha", source: "snapshot" }]);
      expect(card(parent, task).data.contextSent).toMatchObject({ refs: [{ ref }] });
    }, 90_000);

    test("the main chat of a project lists its Threads on every machine", async () => {
      await start();
      const chat = await source.createThread("full_access", { role: "project", title: "Bosun" });
      const context = { goal: "Ship", rules: "", decisions: [] };
      const here = await source.createThread("full_access", { home: chat, title: "Cache" });
      const there = await target.createThread("full_access", { home: chat, title: "Load test", context });
      const busy = await target.createThread("full_access", { home: chat, title: "Docs", context });
      await target.send(there, run({ call: "finish_thread", args: { summary: "It holds 10k users" } }, { say: "done" }));
      await target.waitFor(there, r => r.kind === "run" && r.status === "completed", "finished Thread");
      await target.send(busy, run({ hold: "never" }));
      await target.waitFor(busy, r => r.kind === "run" && r.status === "running", "running Thread");
      const list = async (count: number) => {
        await source.send(chat, run({ call: "list_threads", args: {} }, { say: "listed" }));
        await until(() => source.tools("list_threads").length === count, 20_000, "list");
        return answers(source, "list_threads").at(-1);
      };
      const threads = [
        { id: here, title: "Cache", state: "not_started" },
        { id: there, title: "Load test", state: "finished", summary: "It holds 10k users", machine: target.device.device },
        { id: busy, title: "Docs", state: "running", machine: target.device.device },
      ];
      expect(await list(1)).toEqual({ threads });
      // What a machine that is off said last is kept, and the agent hears that it is off.
      await target.stop("SIGKILL");
      expect(await list(2)).toEqual({ threads, incomplete: [target.device.device] });
    }, 90_000);

    test("the agents of a project link, search and read its Threads on every machine", async () => {
      await start();
      const chat = await source.createThread("full_access", { role: "project", title: "Bosun" });
      const here = await source.createThread("full_access", { home: chat, title: "Cache" });
      const there = await target.createThread("full_access", { home: chat, title: "Load test", context: { goal: "Ship", rules: "", decisions: [] } });
      const outside = await target.createThread("full_access", { title: "Private" });
      await target.send(outside, "the harbour is Trieste too");
      await target.waitFor(outside, r => r.kind === "assistant_message", "other project");
      await target.send(there, run({ call: "finish_thread", args: { summary: "The harbour is Trieste" } }, { say: "done" }));
      await target.waitFor(there, r => r.kind === "run" && r.status === "completed", "finished Thread");

      await source.send(here, run(
        { call: "link_thread", args: { to: there } },
        { call: "bosun_search", args: { query: "harbour is trieste" } },
        { call: "bosun_thread_read", args: { thread: there, range: { start: 0, limit: 10 } } },
        { say: "looked" },
      ));
      await source.waitFor(here, r => r.kind === "assistant_message" && r.data.text === "looked", "recall");
      expect(answers(source, "link_thread")[0].error).toBeUndefined();
      const found = answers(source, "bosun_search")[0].items.filter((item: any) => item.thread !== here);
      expect(found.some((item: any) => item.thread === there && item.role === "conclusion")).toBe(true);
      expect(found.every((item: any) => item.thread === there)).toBe(true);
      expect(answers(source, "bosun_thread_read")[0].items.map((item: any) => item.role)).toContain("conclusion");
      // Its own next turn starts with the conclusion, and the other side has the link too.
      await source.send(here, run({ say: "next" }));
      await until(() => source.prompts().at(-1)!.includes("Conclusion: The harbour is Trieste"), 20_000, "linked Thread");
      const other = await target.waitFor(there, r => r.kind === "thread_links", "the other half");
      expect(other.data.links).toMatchObject([{ thread: here }]);
      await target.stop("SIGKILL");
      await source.send(here, run({ call: "bosun_search", args: { query: "harbour is trieste" } }, { say: "again" }));
      await until(() => source.tools("bosun_search").length === 2, 30_000, "search without the machine");
      expect(answers(source, "bosun_search")[1].incomplete).toEqual([target.device.device]);
    }, 90_000);

    test("a Thread on another machine writes a decision to its main chat", async () => {
      await start();
      const chat = await source.createThread("full_access", { role: "project", title: "Bosun" });
      const there = await target.createThread("full_access", { home: chat, title: "Load test", context: { goal: "Ship", rules: "", decisions: [] } });
      const decide = (text: string) => run({ call: "record_decision", args: { text } }, { say: "noted" });
      await target.send(there, decide("Use k6"));
      await until(() => target.tools("record_decision").length === 1, 20_000, "decision");
      expect(answers(target, "record_decision")).toEqual([{ ok: true, rev: 1 }]);
      const saved = await source.waitFor(chat, r => r.kind === "project_context", "context");
      expect(saved.data.decisions).toMatchObject([{ text: "Use k6", thread: there }]);
      // The Thread gets it back with its next turn, like every other one.
      await target.send(there, run({ say: "next" }));
      await until(() => target.prompts().at(-1)!.includes("- Use k6"), 20_000, "context");
      await source.stop("SIGKILL");
      await target.send(there, decide("Stop at 10k"));
      await until(() => target.tools("record_decision").length === 2, 20_000, "decision that waits");
      expect(answers(target, "record_decision").at(-1)).toMatchObject({ ok: true, saved: "later" });
      await target.waitFor(there, r => r.kind === "run" && r.status === "completed", "end of the turn");
      // The Thread works with it at once, and it survives a restart on either side.
      await target.stop("SIGKILL");
      await target.start();
      await target.send(there, run({ say: "go on" }));
      await until(() => target.prompts().at(-1)!.includes("- Stop at 10k"), 20_000, "own decision");
      await source.start();
      const both = await source.waitFor(chat, r => r.kind === "project_context" && (r.data.decisions as unknown[]).length === 2, "late decision", 40_000);
      expect(both.data.decisions).toMatchObject([{ text: "Use k6" }, { text: "Stop at 10k", thread: there }]);
      // Nothing is left to deliver after another restart.
      await target.stop();
      await target.start();
      await target.send(there, run({ say: "and on" }));
      await target.waitFor(there, r => r.kind === "assistant_message" && JSON.stringify(r.data).includes("and on"), "last turn");
      expect(source.client.items(chat).findLast(r => r.kind === "project_context")!.data.decisions).toHaveLength(2);
    }, 90_000);

    test("a follow-up shows a passage to children on both machines", async () => {
      await start();
      const ref = await capture(source, parent);
      const here = { target: source.device.device, project: await source.projectId() };
      const read = run({ call: "read_ref", args: { ref } }, { say: "read" });
      await source.send(parent, run({ call: "spawn_tasks", args: { tasks: [job(run({ hold: "go" })), { ...job(run({ hold: "go" })), ...here }] } }, { say: "spawned" }));
      const { tasks } = await spawned(source, "spawn_tasks");
      for (const { task } of tasks) await settled(parent, task, "running");
      const follow = (task: string, refs: string[]) => ({ call: "send_to_task", args: { task, text: read, refs: refs.map(ref => ({ ref })) } });
      await source.send(parent, run(follow(tasks[0].task, ["ref_unknown"]), follow(tasks[0].task, [ref]), follow(tasks[1].task, [ref]), { say: "sent" }));
      await until(() => source.tools("send_to_task").length === 3, 15_000, "follow-ups");
      const [unknown, ...sent] = answers(source, "send_to_task");
      expect(unknown.error.error).toBe("invalid_ref");
      expect(sent).toMatchObject([{ outcome: "queued" }, { outcome: "queued" }]);
      for (const machine of [source, target]) {
        machine.release("go");
        await until(() => machine.tools("read_ref").length === 1, 15_000, "read_ref");
        expect(answers(machine, "read_ref")).toMatchObject([{ text: "alpha" }]);
        // The parent runs here too, and can already have the result of the child.
        expect(machine.prompts().filter(p => p.includes(`open these shared references: ["${ref}"]`))).toHaveLength(1);
      }
    }, 90_000);

    test("a child on another machine reads the file behind a passage, and nothing else of its parent", async () => {
      await start();
      const ref = await captureFile(source, parent);
      const kept = await capture(source, parent);
      await source.send(parent, run({ call: "spawn_task", args: job(readTwice(ref), { refs: [{ ref }] }) }, { say: "spawned" }));
      const { task } = await spawned(source);
      await until(() => target.tools("read_ref").length === 2, 15_000, "the file");
      writeFileSync(join(source.project, "notes.txt"), "changed\n");
      target.release("changed");
      await settled(parent, task, "done");
      expect(answers(target, "read_ref")).toMatchObject(readTwiceAnswers);

      // The other machine's own question to the parent's machine, without its daemon's checks.
      await source.send(parent, run({ call: "spawn_task", args: job(run({ hold: "never" }), { refs: [{ ref: kept }] }) }, { say: "spawned" }));
      await until(() => target.prompts().length === 2, 15_000, "second child");
      await target.stop();
      const asked = new TestClient(target.device, () => t.fx.relay.port!, source.device, source.client.list, true);
      await asked.connect();
      expect(await asked.call({ op: "read_ref", ref: kept })).toMatchObject({ outcome: "accepted" });
      expect(await asked.call({ op: "read_ref", ref })).toMatchObject({ outcome: "rejected", reason: "not_found" });
      asked.disconnect();
    }, 120_000);
  });
});
