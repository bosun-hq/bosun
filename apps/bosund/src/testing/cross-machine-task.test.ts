import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { addEntry, createDevice, DeviceList, deviceSigner, joinRequest, Keyring, openDiscovery, readRuntimeSummaries } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import { openClaudeAdapter } from "../adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "../adapters/claude/fake-query.ts";
import { runtimeAdapterFactory } from "../adapters/factory.ts";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import type { RuntimeAdapter, SteerInput } from "../adapters/types.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { InventoryService } from "../inventory/index.ts";
import { readCodexQuota } from "../inventory/runtimes-probe.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import { serveTaskMcp } from "../subtasks/mcp.ts";
import type { TaskTarget } from "../subtasks/tools.ts";
import { fixture, TestClient, until } from "./e2e.ts";
import { installedRuntimes, runtimeCatalogs } from "../../../client/src/models.ts";

function inventory(id: RuntimeInventory["id"]): DiscoveryInventory {
  const runtimes: RuntimeInventory[] = [{
    id, name: id, installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  return {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  };
}

test("a full Codex quota stays visible while model selection and cross-machine delegation still work", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const childClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const childProject = { id: "prj_child", path: join(f.dir, "child-project") };
  const now = () => Date.parse("2026-11-30T10:51:00+09:00");
  const resetAt = Date.parse("2026-12-04T00:38:00+09:00");
  const childInventory = new InventoryService({
    paths: null, sources: {}, env: { HOME: f.dir, PATH: "" }, now,
    probe: {
      extraDirs: [], extraCandidates: { codex: [process.execPath] },
      run: async () => ({ exitCode: 0, stdout: "codex-cli 0.172.0", stderr: "", timedOut: false }),
      readCodexAccount: async () => ({
        account: { account: { type: "chatgpt" }, userId: "fixture", workspaceRouting: { chatgptAccountId: "fixture" } },
        rateLimits: { ordinaryUsageAllowed: false, rateLimits: { limitId: "codex",
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: resetAt / 1000 } } },
        models: [{ model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: true }],
      }),
    },
  });
  const childText = "hold synthetic child";
  const childResult = "finished\n\nRecorded edits: 1 file (+1 / −1).";
  const running = Promise.withResolvers<RecordBody | undefined>();
  const scriptDone = Promise.withResolvers<void>();
  // Preserve the underlying scripted assertion if the SDK stops yielding after an error.
  void scriptDone.promise.catch(() => {});
  const parent = fakeQueryFn(async (query, callIndex) => {
    try {
      expect(callIndex).toBe(0);
      const user = await query.nextInput();
      expect(user?.message.content).toBe("Delegate the synthetic task");
      const session = query.options.sessionId;
      if (!session) throw new Error("Missing the native session ID");
      const emit = (...messages: Parameters<typeof query.emit>) =>
        query.emit(...messages.map(message => ({ ...message, session_id: session })));
      emit(sdk.init(session));
      const server = query.options.mcpServers?.bosun;
      if (server?.type !== "sdk" || !("instance" in server)) throw new Error("Missing the session's Bosun MCP server");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "scripted-claude", version: "1" });
      await server.instance.connect(serverTransport);
      try {
        await mcp.connect(clientTransport);
        expect((await mcp.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
          "list_targets", "spawn_task", "task_status", "send_to_task", "cancel_task",
        ]));
        let nextId = 0;
        const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
          const id = "tool_" + ++nextId;
          const qualified = "mcp__bosun__" + name;
          emit(sdk.assistant("message_" + id, [sdk.toolUse(id, qualified, args)]));
          expect(await query.options.canUseTool?.(qualified, args, {
            toolUseID: id, requestId: id, signal: new AbortController().signal, mcpServer: { name: "bosun", source: "sdk" },
          })).toMatchObject({ behavior: "allow" });
          const reply = await mcp.callTool({ name, arguments: args });
          if (reply.isError || !Array.isArray(reply.content) || reply.content[0]?.type !== "text") {
            throw new Error("Unexpected result from the " + name + " tool");
          }
          emit(sdk.toolResult(id, reply.content));
          return JSON.parse(reply.content[0].text) as T;
        };
        const { machines } = await call<{ machines: TaskTarget[] }>("list_targets", {});
        const target = machines.find(machine => machine.name === "Target fixture");
        expect(target).toMatchObject({
          device: f.peer.device, online: true, policy: "ask",
          projects: [{ id: childProject.id }], runtimes: [{ id: "codex", loggedIn: true, limited: true }],
        });
        const { task, attempt } = await call<{ task: string; attempt: string }>("spawn_task", {
          target: target!.device, project: target!.projects[0]!.id, runtime: "codex", text: childText,
        });
        const card = await running.promise;
        if (!card) return;
        expect(card.data.task).toBe(task);
        expect(card.data.attempt).toBe(attempt);
        expect(card.data.run).toBeString();
        // Wait in the original parent turn while the child runs. The signed steer releases the child.
        const [result, steer] = await Promise.all([
          call<{ tasks: { result: string }[] }>("task_status", { tasks: [task], wait: { until: "all", timeoutSec: 5 } }),
          call("send_to_task", { task, text: "finish", delivery: "steer", expectedRun: card.data.run }),
        ]);
        expect(steer).toMatchObject({ task, attempt, outcome: "dispatched" });
        expect(result).toMatchObject({ tasks: [{ task, attempt, state: "done", result: childResult, delivered: false }] });
        emit(sdk.assistant("final", [sdk.text("Remote result: " + result.tasks[0]!.result)]),
          sdk.result({ uuids: [user!.uuid!] }));
      } finally {
        await mcp.close();
      }
      scriptDone.resolve();
    } catch (error) {
      scriptDone.reject(error);
      throw error;
    }
  });

  try {
    mkdirSync(childProject.path);
    const keys = new Keyring(f.account);
    keys.add(f.accountMaterial);
    // Start with a quota observation. The daemon's independent idle probe is exercised by the cadence tests.
    await childInventory.refreshRuntimes();
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    const child = await f.bosund({
      machine: f.peer, now,
      projects: { resolve: id => id === childProject.id ? childProject : undefined, list: () => [childProject] },
      discovery: { name: "Target fixture", inventory: childInventory },
      openAdapter: async (info, config) => {
        expect(info.runtime).toBe("codex");
        expect(config.cwd).toBe(childProject.path);
        expect(info.mode).toBe("approval_required");
        const adapter = await FakeRuntimeAdapter.open(config);
        const steer = adapter.steer.bind(adapter);
        return Object.assign(adapter, {
          runtime: "codex",
          async steer(input: SteerInput) {
            const outcome = await steer(input);
            if (outcome.ok && input.message.text === "finish") {
              config.sink.record({
                item: "itm_child_edit", kind: "file_change", status: "completed", run: input.expectedRun, ts: Date.now(),
                data: { changes: [{ path: "fixture.txt", kind: "update", diff: "@@ -1 +1 @@\n-before\n+after\n" }] },
              });
            }
            return outcome;
          },
        });
      },
    });
    const codexDiscovery = () => f.client.inbox.filter(row => row.t === "disc" && row.author === f.peer.device)
      .map(row => openDiscovery(row, { list: f.client.list, accountKeys: keys }).inventory)
      .findLast(row => row.runtimes?.some(runtime => runtime.id === "codex"));
    await until(() => !!codexDiscovery(), 3000, "Codex runtime discovery");
    const runtimes = readRuntimeSummaries(codexDiscovery()!.runtimes);
    expect(runtimes).toEqual([expect.objectContaining({ id: "codex", login: "logged_in", limits: [
      expect.objectContaining({ window: "weekly", limited: true, remaining: 0, resetAt }),
    ] })]);
    const machine = { id: f.peer.device, name: "Target fixture", online: true, lastSeen: "", runtimes };
    expect(runtimeCatalogs(machine, installedRuntimes(machine))).toEqual([
      expect.objectContaining({ runtime: "Codex", disabled: false, models: [{ id: "gpt-6.2-sol", name: "GPT-6.2-Sol" }] }),
    ]);
    await childClient.connect();
    const source = await f.bosund({
      now,
      discovery: { name: "Source fixture", inventory: inventory("claude") },
      openAdapter: (_info, config) => openClaudeAdapter({ ...config, mode: "approval_required",
        modeCap: "approval_required", query: parent.fn }),
    });
    await until(() => !!source.store.log.db.query("SELECT 1 FROM bosun_task_discovery WHERE author = ?").get(f.peer.device),
      3000, "verified target discovery");
    const thread = await f.createThread("claude");
    expect(await f.client.call({ op: "send", thread, text: "Delegate the synthetic task", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    const approve = async (tool: string) => {
      const card = await Promise.race([f.client.waitFor(thread, record =>
        record.kind === "approval_request" && record.status === "waiting" && record.data.tool === tool, tool), scriptDone.promise]);
      if (!card) throw new Error("Parent finished before approval for " + tool);
      expect(await f.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind,
        decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
      return card;
    };
    const spawn = await approve("spawn_task");
    const pending = await f.client.waitFor(thread, record => record.kind === "task" && record.data.state === "pending_policy",
      "target policy on parent card");
    const { task, attempt, childThread } = pending.data;
    expect(pending.run).toBe(spawn.run);
    expect(pending.data.target).toEqual({ machine: f.peer.device, project: childProject.id, runtime: "codex" });
    expect(child.store.thread(childThread as string)).toBeNull();
    await until(() => !!child.bosund.subtasks.journal.target(attempt as string)?.policyOffer, 3000, "target's policy offer");
    const offer = child.bosund.subtasks.journal.target(attempt as string)!.policyOffer!;
    expect(await childClient.call({ op: "task_decide", task, attempt, request: offer.data.request,
      spawnDigest: offer.data.spawnDigest, decision: "accept" })).toMatchObject({ outcome: "accepted" });
    await f.follow(childThread as string);
    const active = await f.client.waitFor(thread, record => record.item === task && record.data.state === "running", "running child");
    expect(await f.client.waitFor(childThread as string, record => record.kind === "user_message", "child transcript"))
      .toMatchObject({ data: { text: childText, from: thread, origin: "agent" } });
    running.resolve(active);
    await approve("send_to_task");
    const reply = await f.client.waitFor(thread, record => record.kind === "assistant_message" &&
      record.data.text === "Remote result: " + childResult, "parent's response to the remote result");
    expect(reply.run).toBe(spawn.run);
    expect(await f.client.waitFor(thread, record => record.item === task && record.data.state === "done", "completed parent card"))
      .toMatchObject({ run: spawn.run, data: { childThread, result: { summary: childResult },
        contextSent: { text: childText, refs: [], attachments: [], parentHistory: false } } });
    await until(() => source.bosund.subtasks.journal.resultDelivery(attempt as string) === "delivered", 3000, "native tool receipt");
    expect(f.client.bodies(thread).some(record => record.item === "itm_task_result_" + attempt)).toBe(false);
    expect(parent.calls).toHaveLength(1);
    await scriptDone.promise;
  } finally {
    running.resolve(undefined);
    childClient.disconnect();
    await f.cleanup();
    childInventory.close();
  }
}, 15_000);


test.each(["completed", "usage_limit"])("Codex spawn withdraws broker consent at native turn end (%s)", async outcome => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const childClient = new TestClient(f.client.keys, () => f.relay.port!, f.peer, f.client.list, true);
  const childProject = { id: "prj_codex_child", path: join(f.dir, "codex-child") };
  const input = { target: f.peer.device, project: childProject.id, runtime: "codex", mode: "auto",
    text: "Inspect the synthetic project" };
  let childStarts = 0;
  let quotaStarted = false;
  let sourceAdapter: RuntimeAdapter | undefined;
  const quota = Promise.withResolvers<void>();
  try {
    mkdirSync(childProject.path);
    const target = await f.bosund({
      machine: f.peer,
      projects: { resolve: id => id === childProject.id ? childProject : undefined, list: () => [childProject] },
      discovery: { name: "Codex target fixture", inventory: inventory("codex") },
      openAdapter: async (info, config) => {
        expect(config.cwd).toBe(childProject.path);
        expect(info.mode).toBe("approval_required");
        childStarts++;
        return Object.assign(await FakeRuntimeAdapter.open(config), { runtime: "codex" });
      },
    });
    await childClient.connect();
    const finishTurn = join(f.dir, "finish-codex-turn");
    const argv = [process.execPath, join(import.meta.dir, "../adapters/codex/fake-app-server.ts"), "spawn-consent",
      JSON.stringify(input), finishTurn, outcome];
    const openSourceAdapter = runtimeAdapterFactory({ discover: async () => [], codex: {
      argv, ...(outcome === "usage_limit" && { readQuota: async server => {
        quotaStarted = true;
        await quota.promise;
        return readCodexQuota(server);
      } }),
    } });
    const source = await f.bosund({
      discovery: { name: "Codex source fixture", inventory: inventory("codex") },
      openAdapter: async (info, config) => {
        sourceAdapter = await openSourceAdapter(info, config);
        return sourceAdapter;
      },
    });
    await until(() => !!source.store.log.db.query("SELECT 1 FROM bosun_task_discovery WHERE author = ?").get(f.peer.device),
      3000, "verified Codex target discovery");
    const thread = await f.createThread("codex");
    const start = async (turn: number) => {
      expect(await f.client.call({ op: "send", thread, text: "Delegate the synthetic inspection", delivery: "new" }))
        .toMatchObject({ outcome: "accepted" });
      return f.client.waitFor(thread, record => record.kind === "approval_request" && record.status === "waiting" &&
        record.native?.requestId === turn - 1, "native spawn consent");
    };
    const approval = (card: RecordBody, decision = "approve_once") => ({
      op: "approve", thread, request: card.data.request, bind: card.data.bind, decision, scope: "once",
    });
    const waitForBroker = (native: RecordBody) => f.client.waitFor(thread, record =>
      record.kind === "approval_request" && record.run === native.run && record.status === "waiting" &&
      record.data.tool === "spawn_task" && record.native === undefined, "independent broker consent");
    const first = await start(1);
    expect(first).toMatchObject({
      native: { provider: "codex", thread: "thread-fixture", turn: "turn-fixture-1", item: "spawn-fixture", requestId: 0 },
      data: { type: "tool", action: { server: "bosun", name: "spawn_task", input },
        runtimeGen: expect.any(String), choices: ["approve_once", "decline"], scope: ["once"] },
    });
    const machine = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await machine.connect();
    try {
      expect(await machine.call(approval(first))).toMatchObject({ outcome: "rejected", reason: "not_client" });
    } finally {
      machine.disconnect();
    }
    expect(await f.client.call(approval(first, "decline"))).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, record => record.item === first.item && record.status === "declined", "signed native decline");
    await f.client.waitFor(thread, record => record.kind === "run" && record.run === first.run &&
      record.status === "completed", "declined turn ended");
    expect(source.bosund.subtasks.journal.parents()).toHaveLength(0);

    const second = await start(2);
    expect(await f.client.call({ ...approval(second), bind: first.data.bind }))
      .toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(await f.client.call({ ...approval(second, "approve_session"), scope: "session" }))
      .toMatchObject({ outcome: "rejected", reason: "choice_not_offered" });
    expect(await f.client.call(approval(second))).toMatchObject({ outcome: "accepted" });
    const withdrawn = await waitForBroker(second);
    await Bun.write(finishTurn, "finish");
    const parentRun = (record: RecordBody) => record.kind === "run" && record.run === second.run;
    if (outcome === "usage_limit") {
      await until(() => quotaStarted, 3000, "quota enrichment held after native turn completion");
      expect(f.client.latest(thread, parentRun)?.status).toBe("running");
    } else {
      await f.client.waitFor(thread, record => parentRun(record) && record.status === "completed", "parent turn ended during broker consent");
    }
    expect(await f.client.call(approval(withdrawn))).toMatchObject({ outcome: "rejected", reason: "unknown_request" });
    const cancelled = await f.client.waitFor(thread, record => record.item === withdrawn.item &&
      record.status === "cancelled", "signed broker cancellation");
    expect(cancelled.data).toMatchObject({ request: withdrawn.data.request, bind: withdrawn.data.bind, reason: "turn_ended" });
    expect(cancelled.data.resolution).toBeUndefined();
    expect(source.bosund.subtasks.journal.parents()).toHaveLength(0);
    expect(target.bosund.subtasks.journal.targets()).toHaveLength(0);
    expect(childStarts).toBe(0);
    if (outcome === "usage_limit") {
      expect(sourceAdapter?.activeRunId).toBe(second.run);
      quota.resolve();
      const finished = await f.client.waitFor(thread, record => parentRun(record) && record.status === "failed", "enriched terminal run");
      expect(finished.data.failure).toMatchObject({ class: "usage_limit", resetAt: 2_000_000_000_000, window: { bucket: "codex" } });
      return;
    }

    const third = await start(3);
    expect(await f.client.call(approval(third))).toMatchObject({ outcome: "accepted" });
    const broker = await waitForBroker(third);
    expect(broker.data.action).toMatchObject({ name: "spawn_task",
      input: { target: input.target, project: input.project, mode: "approval_required", text: input.text } });
    expect(source.bosund.subtasks.journal.parents()).toHaveLength(0);
    expect(childStarts).toBe(0);
    expect(await f.client.call({ ...approval(broker), bind: third.data.bind }))
      .toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(await f.client.call(approval(broker))).toMatchObject({ outcome: "accepted" });

    const pending = await f.client.waitFor(thread, record => record.kind === "task" && record.data.state === "pending_policy",
      "target policy offer on parent");
    const { task, attempt, childThread } = pending.data as { task: string; attempt: string; childThread: string };
    expect(childStarts).toBe(0);
    expect(target.store.thread(childThread)).toBeNull();
    const row = target.bosund.subtasks.journal.target(attempt);
    expect(row?.policyOffer).toBeDefined();
    const offer = row!.policyOffer!;
    const decision = { op: "task_decide", task, attempt, request: offer.data.request,
      spawnDigest: offer.data.spawnDigest, decision: "accept" };
    expect(await childClient.call({ ...decision, spawnDigest: "stale" })).toMatchObject({ outcome: "rejected" });
    expect(childStarts).toBe(0);
    expect(await childClient.call(decision)).toMatchObject({ outcome: "accepted" });
    await f.follow(childThread);
    expect(await f.client.waitFor(childThread, record => record.kind === "user_message", "target's synthetic task"))
      .toMatchObject({ data: { text: input.text, from: thread, origin: "agent" } });
    await f.client.waitFor(thread, record => record.item === task && record.data.state === "done", "completed child");
    const output = await f.client.waitFor(thread, record => record.kind === "tool_call" && record.status === "completed" &&
      record.data.name === "spawn_task", "successful spawn summary");
    expect(output.data.output).toEqual({ content: [{ type: "text", text: JSON.stringify({ task, attempt, state: "requested" }) }] });
    expect(childStarts).toBe(1);
    expect(source.bosund.subtasks.journal.parents()).toHaveLength(1);
  } finally {
    quota.resolve();
    childClient.disconnect();
    await f.cleanup();
  }
}, 15_000);

test.each(["invalid-arguments", "invalid-schema", "oversized-schema", "closed", "raced", "revised", "forked"])(
  "Codex spawn review regression over signed loopback with %s",
  async scenario => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const open = runtimeAdapterFactory({ discover: async () => [], codex: {
      argv: [process.execPath, join(import.meta.dir, "../adapters/codex/fake-app-server.ts"), "spawn-consent-" + scenario],
    } });
    let endpoint: ReturnType<typeof serveTaskMcp> | undefined;
    let toolCalls = 0;
    let catalogChecks = 0;
    let freezeDeviceList: (() => void) | undefined;
    try {
      const source = await f.bosund({
        taskMcp: { targets: () => [], cap: () => "approval_required" },
        openAdapter: (info, config) => {
          const taskMcp = config.taskMcp;
          if (!taskMcp) throw new Error("Missing task broker");
          const owned = endpoint = serveTaskMcp((...args) => {
            toolCalls++;
            return taskMcp.call(...args);
          });
          const http = { ...owned.http, async checkCatalog() {
            const valid = await owned.http.checkCatalog();
            if (++catalogChecks === 2) {
              if (scenario === "raced") await owned.close();
              if (scenario === "forked") freezeDeviceList!();
            }
            return valid;
          } };
          return open(info, { ...config, taskMcp: { ...taskMcp, http } });
        },
      });
      if (scenario === "forked") {
        const fork = DeviceList.verify(f.client.list.entries.slice(0, -1), { account: f.account });
        fork.append(addEntry(fork, deviceSigner(f.client.keys),
          joinRequest(createDevice("client"), f.account), Date.now()));
        freezeDeviceList = () => {
          expect(() => source.identity.list.acceptCheckpoint(fork.checkpoint())).toThrow();
          expect(source.identity.list.frozen).toBe(true);
        };
      }
      const thread = await f.createThread("codex");
      expect(await f.client.call({ op: "send", thread, text: "Inspect the synthetic fixture", delivery: "new" }))
        .toMatchObject({ outcome: "accepted" });
      const validationError = scenario === "invalid-arguments" ? "Bosun task spawn failed"
        : scenario === "invalid-schema" ? "Child result schema is invalid. Use a JSON Schema object or boolean in returns."
        : scenario === "oversized-schema" ? "The task request exceeds the size limit." : undefined;
      if (!validationError) {
        const card = await f.client.waitFor(thread, record => record.kind === "approval_request" &&
          record.status === "waiting", "native spawn card");
        expect(catalogChecks).toBe(1);
        if (scenario === "closed") await endpoint!.close();
        expect(await f.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind,
          decision: "approve_once", scope: "once" })).toMatchObject({
          outcome: "rejected", reason: scenario === "forked" ? "fork" : "unknown_request",
        });
        if (scenario === "forked") {
          expect(catalogChecks).toBe(2);
          expect(endpoint?.http.isOpen()).toBe(true);
          expect(f.client.latest(thread, record => record.item === card.item)?.status).toBe("waiting");
          expect(toolCalls).toBe(0);
          expect(source.bosund.subtasks.journal.parents()).toHaveLength(0);
          return;
        }
        await f.client.waitFor(thread, record => record.item === card.item && record.status === "cancelled",
          "native approval cancelled");
        if (scenario === "raced") expect(catalogChecks).toBe(2);
      }
      await f.client.waitFor(thread, record => record.kind === "run" && record.status === "completed", "native turn ended");
      const records = f.client.bodies(thread);
      expect(records.filter(record => record.kind === "approval_request" && (!record.native || record.status === "completed")))
        .toHaveLength(0);
      expect(toolCalls).toBe(0);
      expect(source.bosund.subtasks.journal.parents()).toHaveLength(0);
      if (validationError) {
        expect(records.filter(record => record.kind === "approval_request")).toHaveLength(0);
        expect(records.filter(record => record.kind === "tool_call")).toMatchObject([
          { status: "running", data: { input: { omitted: "invalid_spawn_arguments" }, output: null, error: null } },
          { status: "failed", data: { input: { omitted: "invalid_spawn_arguments" }, output: null,
            error: { message: validationError } } },
        ]);
        for (const bodies of [records, source.store.items(thread, "tool_call")]) {
          expect(JSON.stringify(bodies)).not.toContain("[synthetic attachment marker]");
          expect(JSON.stringify(bodies)).not.toContain("[synthetic argument marker]");
          expect(JSON.stringify(bodies)).not.toContain("[synthetic schema marker]");
        }
      }
    } finally {
      if (endpoint?.http.isOpen()) await endpoint.close();
      await f.cleanup();
    }
  }, 10_000,
);

test("Codex spawn result records contain only validated summaries and safe failures across restart", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const openAdapter = runtimeAdapterFactory({ discover: async () => [], codex: {
    argv: [process.execPath, join(import.meta.dir, "../adapters/codex/fake-app-server.ts"), "spawn-consent-result-records"],
  } });
  try {
    const source = await f.bosund({ taskMcp: { targets: () => [], cap: () => "approval_required" }, openAdapter });
    const thread = await f.createThread("codex");
    expect(await f.client.call({ op: "send", thread, text: "Project the synthetic results", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, record => record.kind === "run" && record.status === "completed", "test turn ended");
    const calls = f.client.bodies(thread).filter(record => record.kind === "tool_call");
    const safeTask = "tsk_00000000-0000-4000-8000-000000000000";
    const summary = { content: [{ type: "text", text: JSON.stringify({
      task: safeTask, attempt: safeTask + ".a1", state: "requested",
    }) }] };
    const failed = { message: "Bosun task spawn failed" };
    const invalidSchema = { message: "Child result schema is invalid. Use a JSON Schema object or boolean in returns." };
    const unknownProject = { message: "The selected project is unavailable on the target machine." };
    expect(calls.map(({ native, status, data }) => [native?.item, status, data.output, data.error])).toEqual([
      ["unknown-status", "running", null, null],
      ["unknown-status", "failed", null, failed],
      ["unknown-status-summary", "failed", null, failed],
      ["failed-result", "failed", null, failed],
      ["invalid-schema", "failed", null, invalidSchema],
      ["unknown-project", "failed", null, unknownProject],
      ["inconsistent-error", "failed", null, failed],
      ["error-with-extra-data", "failed", null, failed],
      ["unknown-error-code", "failed", null, failed],
      ["foreign-error", "failed", null, failed],
      ["foreign-invalid-schema", "failed", null, failed],
      ["malformed-result", "completed", null, null],
      ["invalid-id", "completed", null, null],
      ["unexpected-error", "failed", null, failed],
      ["valid-result", "completed", summary, null],
    ]);
    expect(calls[0]?.data.input).toMatchObject({ attachments: [{ id: "attachment", name: "fixture.txt" }] });
    expect(JSON.stringify(calls)).not.toContain("[synthetic attachment marker]");
    expect(JSON.stringify(calls)).not.toContain("[synthetic result marker]");
    await source.bosund.stop();
    source.store.close();
    const restarted = await f.bosund();
    const persisted = restarted.store.items(thread, "tool_call");
    expect(persisted).toHaveLength(calls.length - 1);
    for (const record of persisted) {
      expect(record.data.output).toEqual(record.native?.item === "valid-result" ? summary : null);
    }
    expect(persisted.find(record => record.native?.item === "invalid-schema")?.data.error).toEqual(invalidSchema);
    expect(persisted.find(record => record.native?.item === "unknown-project")?.data.error).toEqual(unknownProject);
    expect(JSON.stringify(persisted)).not.toContain("[synthetic attachment marker]");
    expect(JSON.stringify(persisted)).not.toContain("[synthetic result marker]");
  } finally {
    await f.cleanup();
  }
}, 10_000);
