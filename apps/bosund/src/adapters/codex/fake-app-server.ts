/** Scripted stdio app-server used by codex.test.ts. It never starts Codex or calls a model. */
import { appendFileSync } from "node:fs";

interface Params {
  summary?: string;
  model?: string;
  effort?: string;
  serviceTier?: string;
  collaborationMode?: unknown;
  capabilities?: { experimentalApi?: boolean };
  clientInfo?: { name?: string; title?: string };
  cwd?: string;
  threadId?: string;
  expectedTurnId?: string;
  turnId?: string;
  includeTurns?: boolean;
  includeLayers?: boolean;
  excludeTurns?: boolean;
  approvalPolicy?: string;
  developerInstructions?: string;
  config?: Record<string, { url: string; http_headers: Record<string, string>; tools?: Record<string, { approval_mode: string }> } | string>;
  excludeResetCreditDetails?: boolean;
  supportsLunaReserve?: boolean;
  clientUserMessageId?: string;
  input?: { type: string; text?: string; path?: string }[];
  additionalContext?: Record<string, { kind: string; value: string }>;
  items?: unknown[];
  serverName?: string;
  detail?: string;
}

interface Reply {
  action?: string;
  content?: unknown;
  _meta?: unknown;
  decision?: string;
  scope?: string;
  permissions?: { network?: { enabled?: boolean } };
  answers?: Record<string, { answers: string[] }>;
}

interface Frame {
  id?: string | number | undefined;
  method?: string;
  params?: Params;
  result?: Reply;
  error?: { code: number; message?: string; data?: object };
}

type Output = Omit<Frame, "params" | "result"> & { params?: object; result?: object };

if (import.meta.main) {
  const scenario = process.argv[2];
  const resumeWithAccountChurn = scenario === "account-resume-churn";
  const guidance = scenario?.startsWith("task-guidance-")
    ? (await import("../task-guidance.ts")).taskGuidance() : undefined;
  const childStop = scenario === "child-transcripts" && process.argv[3]?.startsWith("stop");
  const staleChildStatus = childStop && process.argv[3] === "stop-stale";
  const crossParentStop = childStop && process.argv[3] === "stop-cross-parent";
  const childApproval = scenario === "child-transcripts" && (process.argv[3] === "approve" || childStop);
  const sessionPatch = scenario === "approvals" && process.argv[3] === "session-patch";
  const usesBun = scenario === "bun-test" || scenario === "bun-test-resume";
  const threadId = "thread-fixture";
  let turnId = "turn-fixture";
  let count = 0;
  let accountReads = 0;
  let warmAccountReads = 0;
  let detached = false;
  let resumeAttempts = 0;
  let replyCount = 0;
  let bufferedChildRead: Frame["id"];
  let portFixtureCwd: string | undefined;
  let stopPortFixture: (() => Promise<number>) | undefined;
  let taskMcp: { url: string; http_headers: Record<string, string> } | undefined;
  let bunFixture: { cwd: string; path: string | undefined } | undefined;

  const line = (frame: Output) => JSON.stringify(frame) + "\n";
  const send = (frame: Output) => process.stdout.write(line(frame));
  const reply = (id: Frame["id"], result: object = {}) => send({ id, result });
  const event = (method: string, params: object = {}) => send({ method, params: { threadId, turnId, ...params } });
  const item = (value: object, completed = true) => event(completed ? "item/completed" : "item/started", { item: value });
  const request = (id: Frame["id"], method: string, itemId: string, params: object = {}) =>
    send({ id, method, params: { threadId, turnId, itemId, ...params } });
  const turn = (status: string, error: object | null = null) => ({ id: turnId, status, error });
  const childEvent = (child: string, method: string, params: object = {}) =>
    event(method, { threadId: child, turnId: "child-turn", ...params });
  const childTurn = (child: string, status: string) => childEvent(child,
    status === "inProgress" ? "turn/started" : "turn/completed",
    { turn: { id: "child-turn", rootTurnId: turnId, status } });
  const childMessage = (child: string, id: string, text: string, extra: object = {}) =>
    childEvent(child, "item/completed", { item: { type: "agentMessage", id, text }, ...extra });
  const requestChildApproval = (child: string, suffix = "", turnId = "child-turn") =>
    request(child + "-approval" + suffix, "item/commandExecution/requestApproval", "command", {
      threadId: child, turnId, command: "touch worker-fixture.txt", cwd: "/fixture",
      availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
    });
  const change = (version: number) => ({
    path: "fixture.txt", kind: { type: "update", move_path: null },
    diff: "@@ -1 +1 @@\n-before\n+after-" + version,
  });
  const usage = (input: number) => ({ inputTokens: input, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: input + 3 });
  const reportedUsage = (total: number, last: number) => event("thread/tokenUsage/updated", {
    tokenUsage: { last: usage(last), total: usage(total), modelContextWindow: 200_000 },
  });
  const echo = (params: Params, withClientId = true) => item({
    type: "userMessage", id: "user-" + params.clientUserMessageId,
    clientId: withClientId ? params.clientUserMessageId : null, content: params.input,
  });
  const fault = (reason: string): never => { throw new Error("Fake app-server assertion: " + reason); };
  const targetDiscoveryItem = { type: "mcpToolCall", id: "target-list", server: "bosun", tool: "list_targets",
    environmentId: null, pluginId: null, arguments: {}, status: "inProgress" };
  const spawnScenario = scenario?.startsWith("spawn-consent");
  const outsideScenario = /^outside-command-(cancel|decline|verified)-(.+)$/.exec(scenario ?? "");
  const outsideDecision = outsideScenario ? outsideScenario[1] === "cancel" ? "cancel" : "decline" : undefined;
  const verifiedOutsideDecline = outsideScenario?.[1] === "verified";
  const taskAction = scenario?.match(/^spawn-consent-action-(spawn_tasks|send_to_task|task_status|cancel_task|send_to_peer|read_peer_inbox)(-mismatch)?$/);
  const consentTool = taskAction?.[1] ?? "spawn_task";
  const spawnArgs = spawnScenario && process.argv[3] ? JSON.parse(process.argv[3])
    : { target: "dev_fixture", project: "prj_fixture", runtime: "codex", text: "Inspect the fixture" };
  const malformedSpawn = scenario === "spawn-consent-invalid-arguments";
  const invalidSchema = scenario === "spawn-consent-invalid-schema";
  const oversizedSchema = scenario === "spawn-consent-oversized-schema";
  if (malformedSpawn || invalidSchema || oversizedSchema || scenario === "spawn-consent-switched" || scenario === "spawn-consent-result-records") {
    spawnArgs.attachments = [{ id: "attachment", name: "fixture.txt", mime: "text/plain", size: 1,
      fileKey: "[synthetic attachment marker]" }];
  }
  if (malformedSpawn) spawnArgs.unsupported = "[synthetic argument marker]";
  if (invalidSchema) spawnArgs.returns = "[synthetic schema marker]";
  if (oversizedSchema) spawnArgs.returns = { description: "x".repeat(32_001) };
  const spawnItem = { ...targetDiscoveryItem, id: "spawn-fixture", tool: consentTool, arguments: spawnArgs };
  let statusReads = 0;
  const taskRpc = async (method: string, params?: object) => {
    const endpoint = taskMcp ?? fault("missing task MCP configuration");
    const response = await fetch(endpoint.url, {
      method: "POST", proxy: false, headers: { ...endpoint.http_headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: method + "-" + count, method, params }),
    });
    const { result } = await response.json() as { result?: { isError?: boolean; tools?: { name: string }[]; _meta?: object } };
    if (!response.ok || !result) fault("task broker did not answer");
    return result!;
  };
  let cachedSpawnCatalog: Awaited<ReturnType<typeof taskRpc>> | undefined;
  const execParams = {
    kind: "command", command: "printf 'fixture'", cwd: "/fixture",
    additionalPermissions: { network: null, fileSystem: null }, env: { FIXTURE: "1" },
    proposedExecpolicyAmendment: { command: ["printf"] }, reason: "Synthetic fixture", environmentId: "local",
    availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
  };

  let sharedCount = 0;
  const loaded = new Map<string, { turnId?: string; interrupted?: boolean; pendingInput?: string }>();
  const unloaded = new Set<string>();
  const turnsStarted = new Map<string, number>();
  const startupWarning = { summary: "Deprecated option", details: "Use the replacement option." };
  const sharedWarningText = "An unrecognized configuration setting was ignored.";

  function handleShared(frame: Frame, params: Params) {
    if (frame.method === "account/read") {
      reply(frame.id, { account: null });
      return;
    }
    if (frame.method === "config/read") {
      reply(frame.id, { config: { developer_instructions: null } });
      return;
    }
    if (frame.method === undefined) {
      const pending = [...loaded.values()].find(state => state.pendingInput && state.pendingInput === frame.id);
      if (!pending || frame.error?.code !== -32601) fault("expected the failed thread's reverse request to be rejected");
      delete pending!.pendingInput;
      return;
    }
    if (frame.method === "thread/start") {
      if (!params.cwd?.startsWith("/")) fault("shared thread cwd");
      const id = "thread-" + process.pid + "-" + ++sharedCount;
      loaded.set(id, {});
      if (scenario === "shared-warnings") {
        send({ method: "configWarning", params: { details: startupWarning.details, summary: startupWarning.summary } });
        send({ method: "configWarning", params: { ...startupWarning, details: "Remove a different option." } });
        send({ method: "warning", params: { text: sharedWarningText } });
        send({ method: "warning", params: { text: "An experimental feature is enabled." } });
      }
      reply(frame.id, { thread: { id } });
      return;
    }
    const threadId = params.threadId ?? fault("shared thread id");
    if (frame.method === "thread/resume") {
      if (loaded.has(threadId) || !params.excludeTurns) fault("shared resume identity");
      if (unloaded.delete(threadId)) {
        loaded.set(threadId, {});
        reply(frame.id, { thread: { id: threadId } });
        return;
      }
      const writerError = threadId === "thread-locked"
        ? "failed to resume: thread thread-locked already has an active writer"
        : "thread is open in another Codex client";
      send({ id: frame.id, error: { code: -32600, message: writerError + " (/private/secret-fixture)" } });
      return;
    }
    const state = loaded.get(threadId) ?? fault("shared thread was not loaded");
    switch (frame.method) {
      case "turn/start": {
        // Use the same turn ID on both threads to exercise thread routing.
        const next = (turnsStarted.get(threadId) ?? 0) + 1;
        turnsStarted.set(threadId, next);
        const turn = { id: "shared-turn-" + next, status: "inProgress" };
        state.turnId = turn.id;
        event("turn/started", { threadId, turnId: turn.id, turn });
        if (params.clientUserMessageId) {
          event("item/completed", { threadId, turnId: turn.id, item: {
            type: "userMessage", id: "user-" + params.clientUserMessageId,
            clientId: params.clientUserMessageId, content: params.input,
          } });
        }
        reply(frame.id, { turn });
        return;
      }
      case "turn/steer": {
        if (params.expectedTurnId !== state.turnId) fault("shared steer identity");
        reply(frame.id, { turnId: state.turnId });
        const input = params.input?.[0]?.text;
        if (input === "finish") {
          event("turn/completed", { threadId, turnId: state.turnId, turn: { id: state.turnId, status: "completed" } });
          delete state.turnId;
        } else if (input === "warn") {
          send({ method: "configWarning", params: { summary: "One shared configuration warning" } });
        } else if (input === "request-input") {
          state.pendingInput = "shared-input-" + threadId;
          request(state.pendingInput, "item/tool/requestUserInput", "question", {
            threadId, turnId: state.turnId, questions: [{ id: "fixture", question: "Which one?" }],
          });
        }
        return;
      }
      case "turn/interrupt":
        if (!state.turnId) {
          send({ id: frame.id, error: { code: -32600, message: "turn completed" } });
          return;
        }
        if (params.turnId !== state.turnId) fault("shared interrupt identity");
        state.interrupted = true;
        reply(frame.id);
        return;
      case "thread/unsubscribe":
        if (state.turnId && !state.interrupted) fault("unsubscribe before interrupt");
        if (state.pendingInput) fault("unsubscribe before pending input rejection");
        loaded.delete(threadId);
        unloaded.add(threadId);
        if (scenario === "shared" && process.argv[3]) appendFileSync(process.argv[3], threadId + "\n");
        reply(frame.id, { status: "unsubscribed" });
        return;
      default:
        fault("unexpected shared request");
    }
  }

  async function handle(frame: Frame) {
    const params = frame.params ?? {};
    if ((scenario === "shared" || scenario === "shared-warnings") &&
        frame.method !== "initialize" && frame.method !== "initialized") {
      handleShared(frame, params);
      return;
    }
    switch (frame.method) {
      case "initialize":
        if (params.capabilities?.experimentalApi !== true) fault("experimental capabilities");
        if (params.clientInfo?.name !== "Bosun" || params.clientInfo.title !== "Bosun") fault("client identity");
        if (scenario === "launch") {
          const report = process.env.BOSUN_CODEX_FIXTURE_REPORT ?? fault("child environment report");
          const keys = process.env.BOSUN_CODEX_FIXTURE_KEYS?.split(",") ?? [];
          await Bun.write(report, JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key]]))));
        }
        if (scenario === "shared-warnings") {
          send({ method: "configWarning", params: startupWarning });
          send({ method: "configWarning", params: { summary: sharedWarningText, details: null } });
        }
        reply(frame.id, outsideScenario ? { userAgent: `Bosun/${outsideScenario[2]} (fixture)` } : {});
        return;
      case "initialized":
        return;
      case "config/read":
        if (!params.cwd || params.includeLayers !== false) fault("effective developer config read");
        reply(frame.id, { config: {
          developer_instructions: scenario?.startsWith("task-guidance-") ? "Existing developer instruction." : null,
        }, origins: {}, layers: null });
        return;
      case "account/read": {
        if (scenario === "account-exit-on-read") process.exit(0);
        accountReads++;
        const startup = scenario === "account-startup";
        const resumeSwitch = scenario === "account-resume-switch";
        if (count > 0) warmAccountReads++;
        const lateSwitch = scenario === "account-late-switch" && warmAccountReads >= 2;
        const changed = (startup && count > 0) || (resumeSwitch && accountReads > 1) || lateSwitch;
        if (scenario === "account-churn" || resumeWithAccountChurn || (scenario === "account-warm-churn" && count > 0) ||
            ((startup || resumeSwitch) && accountReads === 1) || (lateSwitch && warmAccountReads === 2)) {
          send({ method: "account/updated", params: { authMode: "chatgpt" } });
        }
        if (changed && process.argv[3] === "logout") {
          reply(frame.id, { account: null });
        } else {
          reply(frame.id, { account: { type: "chatgpt" },
            userId: changed ? "fixture-user-other" : "fixture-user",
            workspaceRouting: { chatgptAccountId: "fixture-account" },
          });
        }
        return;
      }
      case "account/rateLimits/read":
        if (params.excludeResetCreditDetails !== true || params.supportsLunaReserve !== false) fault("quota read capabilities");
        reply(frame.id, {
          accountId: "fixture-account", ordinaryUsageAllowed: false,
          rateLimits: { limitId: "codex" },
          rateLimitsByLimitId: {
            codex: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000_000_000 } },
          },
        });
        return;
      case "thread/start": case "thread/resume":
        if (scenario === "reader-replaced") {
          const attached = Object.keys(params.config ?? {}).some(key => key.startsWith("mcp_servers.bosun_project_read_"));
          if (attached !== (frame.method === "thread/start") || params.approvalPolicy !== "untrusted" ||
              !params.config?.["shell_environment_policy.set.PATH"]) fault("unexpected project reader or shell policy");
        }
        if (detached && frame.method === "thread/resume" && params.threadId === threadId && params.excludeTurns) {
          if (scenario?.startsWith("writer-close-") && ++resumeAttempts === 1) {
            const target = scenario === "writer-close-foreign" ? "other-thread" : threadId;
            const rejection = { id: frame.id, error: { code: -32600,
              message: `thread ${target} is closing; retry thread/resume after the thread is closed` } };
            const closed = { method: "thread/closed", params: { threadId } };
            const frames = scenario === "writer-close-first" ? [closed, rejection] : [rejection, closed];
            process.stdout.write(frames.map(line).join(""));
            return;
          }
          detached = false;
          if (scenario === "target-discovery") {
            const endpoint = params.config?.["mcp_servers.bosun"];
            if (typeof endpoint !== "object") fault("missing task MCP on idle resume");
          }
          reply(frame.id, { thread: { id: threadId }, model: "fixture-model" });
          return;
        }
        if (scenario?.startsWith("task-guidance-")) {
          const endpoint = params.config?.["mcp_servers.bosun"];
          if (scenario === "task-guidance-disabled") {
            if (endpoint !== undefined || params.developerInstructions !== undefined) fault("guidance without task MCP");
          } else {
            if (typeof endpoint !== "object" ||
                params.developerInstructions !== "Existing developer instruction.\n\n" + guidance ||
                JSON.stringify(endpoint.tools) !== '{"submit_task_result":{"approval_mode":"approve"}}') fault("task guidance composition");
          }
        }
        if (scenario === "target-discovery" || spawnScenario) {
          if (params.approvalPolicy !== "untrusted") fault("default approval policy");
          const endpoint = params.config?.["mcp_servers.bosun"];
          taskMcp = typeof endpoint === "object" ? endpoint : fault("missing built-in task MCP endpoint");
        }
        if (usesBun) {
          if (params.approvalPolicy !== "untrusted") fault("default approval policy");
          const path = params.config?.["shell_environment_policy.set.PATH"];
          bunFixture = { cwd: params.cwd ?? fault("missing project cwd"), path: typeof path === "string" ? path : undefined };
          const report = process.env.BOSUN_CODEX_FIXTURE_REPORT ?? fault("missing PATH report");
          await Bun.write(report, JSON.stringify(bunFixture));
        }
        if (scenario === "development-port") portFixtureCwd = params.cwd ?? fault("missing project cwd");
        if (scenario === "missing-session" && frame.method === "thread/resume") {
          send({ id: frame.id, error: { code: -32602, message: "No rollout found for the fixture session" } });
          return;
        }
        if ((frame.method === "thread/resume") !== (scenario === "resume" || scenario === "resume-with-usage" || scenario === "history" ||
            scenario === "child-card-resume" || scenario === "account-resume-switch" ||
            scenario === "bun-test-resume" || scenario === "task-guidance-resume" || resumeWithAccountChurn)) fault("thread command");
        if ((scenario === "resume" || scenario === "bun-test-resume" || scenario === "task-guidance-resume" || resumeWithAccountChurn) &&
            (params.threadId !== threadId || params.excludeTurns !== true)) fault("resume identity");
        reply(frame.id, { thread: { id: threadId, turns: [{ id: "old-turn" }] }, model: "fixture-model" });
        if (scenario === "resume-with-usage") event("thread/tokenUsage/updated", {
          turnId: "old-turn", tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40,
            cacheWriteInputTokens: 10, outputTokens: 20, reasoningOutputTokens: 3, totalTokens: 120 } },
        });
        return;
      case "thread/unsubscribe":
        if (params.threadId !== threadId) fault("unsubscribe identity");
        detached = true;
        reply(frame.id, { status: "unsubscribed" });
        return;
      case "thread/inject_items": {
        if (params.threadId !== threadId || JSON.stringify(params.items) !== JSON.stringify([
          { type: "message", role: "user", content: [{ type: "input_text", text: "<bosun_runtime_handoff>fixture</bosun_runtime_handoff>" }] },
        ])) fault("native injection shape");
        if (scenario === "inject-unsupported" || scenario === "inject-uncertain") {
          send({ id: frame.id, error: { code: scenario === "inject-unsupported" ? -32601 : -32603 } });
        } else if (scenario === "inject-accepted") reply(frame.id);
        else fault("unexpected native injection");
        return;
      }
      case "thread/read":
        if (scenario === "child-transcripts") {
          const child = params.threadId;
          if (params.includeTurns !== false || !["worker-a", "worker-b", "worker-c", "wrong-parent", "wrong-id"].includes(child ?? "")) {
            fault("unbound child history read");
          }
          if (crossParentStop && child === "worker-c" && count === 1) {
            bufferedChildRead = frame.id;
            return;
          }
          reply(frame.id, { thread: { id: child === "wrong-id" ? "worker-b" : child,
            parentThreadId: child === "wrong-parent" ? "foreign-parent" : threadId } });
          return;
        }
        if (scenario !== "history" || params.threadId !== threadId) fault("wrong history request");
        reply(frame.id, { thread: { id: threadId, turns: [
          { id: "other-turn", status: "completed", items: [{
            type: "userMessage", clientId: "another-bosun-client-id",
            content: [{ type: "text", text: "Continue where you left off. (Bosun: the usage limit has reset.)" }],
          }] },
          { id: "matching-turn", status: "completed", items: [{
            type: "userMessage", clientId: "continue-client-id",
            content: [{ type: "text", text: "Continue where you left off. (Bosun: the usage limit has reset.)" }],
          }] },
        ] } });
        return;
      case "mcpServerStatus/list": {
        if (!spawnScenario || params.threadId !== threadId || params.serverName !== "bosun" ||
            params.detail !== "toolsAndAuthOnly" || !taskMcp) fault("MCP status must be scoped to the source thread");
        const catalog = cachedSpawnCatalog ??= await taskRpc("tools/list");
        statusReads++;
        if (scenario === "spawn-consent-revised" && statusReads === 2) {
          item({ ...spawnItem, arguments: { ...spawnArgs, text: "Revised synthetic task" } }, false);
        }
        const foreign = scenario === "spawn-consent-foreign" ||
          (scenario === "spawn-consent-switched" && statusReads === 2);
        reply(frame.id, {
          data: [{ name: "bosun", environmentId: null, pluginId: null, runtimeStatus: "connected", authStatus: "bearerToken",
            httpOrigin: foreign ? "https://fixture.invalid" : new URL(taskMcp!.url).origin,
            toolListMeta: scenario === "spawn-consent-unproven" ? null : catalog._meta,
            tools: Object.fromEntries((catalog.tools ?? []).map(tool => [tool.name, tool])), toolsError: null }],
          nextCursor: null,
        });
        return;
      }
      case "turn/start": {
        if (scenario === "history") fault("recovery sent a new turn");
        count++;
        turnId = "turn-fixture-" + count;
        if (params.threadId !== threadId || typeof params.clientUserMessageId !== "string") fault("start identity");
        if (scenario === "rejected-start") {
          send({ id: frame.id, error: { code: -32602, message: "synthetic startup rejection" } });
          return;
        }
        if (scenario === "settings" && (params.model !== (count === 1 ? "first-model" : "second-model") ||
            params.effort !== (count === 1 ? "high" : "low") ||
            params.serviceTier !== (count === 1 ? "priority" : "default"))) fault("turn settings");
        if (scenario === "unconfirmed-start") process.exit(12);
        if (scenario === "steer" && params.input?.[0]?.text !== "hello") fault("top-level provenance");
        if (scenario?.startsWith("task-result-turn-")) {
          const child = scenario !== "task-result-turn-parent";
          const prompt = "Complete the QA check and submit its result.";
          const original = child ? "[from the parent agent in parent-fixture]\n" + prompt : prompt;
          if (params.input?.length !== 1 || params.input[0]?.text !== original) fault("task input changed");
          const context = params.additionalContext?.bosun_task_result;
          if (scenario === "task-result-turn-structured") {
            if (context?.kind !== "application" || !context.value.includes("process session ID") ||
                !context.value.includes("mcp__bosun__submit_task_result") ||
                !context.value.includes("accepted: true")) {
              send({ id: frame.id, error: { code: -32602, message: "missing structured child completion guidance" } });
              return;
            }
          } else if (params.additionalContext !== undefined) fault("unexpected structured child guidance");
          event("turn/started", { turn: turn("inProgress") });
          echo(params);
          reply(frame.id, { turn: turn("inProgress") });
          event("turn/completed", { turn: turn("completed") });
          return;
        }
        event("turn/started", { turn: turn("inProgress") });
        echo(params, scenario !== "mapping");
        if (scenario === "task-approval-replacement" || (scenario === "task-card-workflow" && count === 1)) {
          const signal = Bun.file(process.argv[3] ?? fault("missing patch replacement signal"));
          request("task-patch", "item/fileChange/requestApproval", "file", { reason: "Synthetic task patch" });
          item({ type: "fileChange", id: "file", changes: [change(1)], status: "inProgress" }, false);
          // Emit the first approval before the daemon can register the accepted child run.
          reply(frame.id, { turn: turn("inProgress") });
          const deadline = Date.now() + 5000;
          while (!await signal.exists() && Date.now() < deadline) await Bun.sleep(10);
          if (!await signal.exists()) fault("missing patch replacement signal");
          event("item/fileChange/patchUpdated", { itemId: "file", changes: [change(2)] });
          return;
        }
        if (scenario === "lost-start-result") {
          event("turn/completed", { turn: turn("completed") });
          // Flush the terminal notification before exiting without a JSON-RPC result.
          setTimeout(() => process.exit(12), 10);
          return;
        }
        reply(frame.id, { turn: turn("inProgress") });
        if (scenario === "reader-replaced" && !!params.additionalContext?.bosun_project_read !== (count === 1)) {
          fault("project reader hint does not match availability");
        }
        if (scenario?.startsWith("writer-close-") || scenario === "reader-replaced") {
          event("turn/completed", { turn: turn("completed") });
          return;
        }
        if (scenario === "development-port") {
          const action = params.input?.[0]?.text;
          if (action === "start fixture" && !stopPortFixture) {
            const script = process.argv[3] ?? fault("missing HTTP fixture script");
            const child = Bun.spawn([process.execPath, script], {
              cwd: portFixtureCwd ?? fault("missing HTTP fixture cwd"),
              stdin: "pipe", stdout: "ignore", stderr: "inherit",
            });
            // Closing this pipe (including on unexpected app-server exit) shuts down the fixture.
            stopPortFixture = async () => {
              child.stdin.end();
              return child.exited;
            };
          } else if (action === "stop fixture" && stopPortFixture) {
            if (await stopPortFixture() !== 0) fault("HTTP fixture exit");
            stopPortFixture = undefined;
          } else fault("unexpected HTTP fixture action");
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "child-transcripts") {
          if (crossParentStop && count === 2) {
            childEvent("worker-b", "turn/completed", {
              turn: { id: "child-turn", rootTurnId: "turn-fixture-1", status: "failed" },
            });
            item({ type: "collabAgentToolCall", id: "send-b-stale", tool: "sendInput", status: "completed",
              senderThreadId: threadId, receiverThreadIds: ["worker-b"], agentsStates: { "worker-b": { status: "running" } } });
            item({ type: "collabAgentToolCall", id: "resume-a", tool: "sendInput", status: "completed",
              senderThreadId: threadId, receiverThreadIds: ["worker-a"], agentsStates: { "worker-a": { status: "running" } } });
            childEvent("worker-a", "turn/completed", {
              turn: { id: "child-turn", rootTurnId: "turn-fixture-1", status: "completed" },
            });
            childEvent("worker-a", "turn/started", {
              turnId: "child-turn-next", turn: { id: "child-turn-next", rootTurnId: turnId, status: "inProgress" },
            });
            childMessage("worker-a", "resumed", "child-a-cross-parent", { turnId: "child-turn-next" });

            // Both worker turns arrive before ownership verification can drain the original feed.
            childMessage("worker-c", "first", "child-c-first");
            childEvent("worker-c", "turn/completed", {
              turn: { id: "child-turn", rootTurnId: "turn-fixture-1", status: "completed" },
            });
            childEvent("worker-c", "turn/started", {
              turnId: "child-turn-next", turn: { id: "child-turn-next", rootTurnId: turnId, status: "inProgress" },
            });
            item({ type: "collabAgentToolCall", id: "resume-c", tool: "sendInput", status: "completed",
              senderThreadId: threadId, receiverThreadIds: ["worker-c"], agentsStates: { "worker-c": { status: "running" } } });
            childMessage("worker-c", "resumed", "child-c-cross-parent", { turnId: "child-turn-next" });
            requestChildApproval("worker-c", "-next", "child-turn-next");
            reply(bufferedChildRead ?? fault("missing worker ownership read"), { thread: { id: "worker-c", parentThreadId: threadId } });
            return;
          }
          // The first child can deliver work before the parent names it.
          childTurn("worker-a", "inProgress");
          childMessage("worker-a", "commentary", "child-a-live");
          if (childApproval) requestChildApproval("worker-a");
          item({ type: "collabAgentToolCall", id: "spawn-a", tool: "spawnAgent", status: "completed",
            senderThreadId: threadId, receiverThreadIds: ["worker-a"], agentsStates: { "worker-a": { status: "running" } } });
          for (const child of ["worker-b", "wrong-parent", "wrong-id"]) {
            item({ type: "subAgentActivity", id: "spawn-" + child, kind: "started", agentThreadId: child });
            childTurn(child, "inProgress");
            childMessage(child, "commentary", child === "worker-b" ? "child-b-live" : child + "-private");
            if (childApproval) requestChildApproval(child);
          }
          if (crossParentStop) {
            item({ type: "subAgentActivity", id: "spawn-worker-c", kind: "started", agentThreadId: "worker-c" });
            childTurn("worker-c", "inProgress");
          }
          childTurn("foreign", "inProgress");
          childMessage("foreign", "commentary", "foreign-private");
          childMessage("worker-a", "stale", "stale-turn-private", { turnId: "old-turn" });
          if (childApproval) requestChildApproval("worker-a", "-stale", "old-turn");
          item({ type: "agentMessage", id: "commentary", text: "parent-live" });
        } else if (scenario === "textless-reasoning-timing") {
          const promptAt = Date.parse("2026-11-30T02:07:00.263Z");
          event("turn/started", { turn: { ...turn("inProgress"), startedAt: Math.floor(promptAt / 1000) } });
          for (const [index, offset] of [10_405, 19_810, 29_251, 31_880].entries()) {
            const completedAtMs = promptAt + offset;
            // Preserve the incident's completion times and replay the 1 ms
            // notification gap from the Mac app-server capture.
            const startedAtMs = completedAtMs - 1;
            const item = { type: "reasoning", id: "empty-" + index, summary: [], content: [], startedAtMs };
            event("item/started", { item, startedAtMs });
            event("item/completed", { item: { ...item, completedAtMs }, completedAtMs });
          }
          item({ type: "agentMessage", id: "answer", text: "Fixture answer", completedAtMs: promptAt + 32_248 });
          event("turn/completed", { turn: { ...turn("completed"), durationMs: 32_556 } });
        } else if (scenario === "reasoning-observations") {
          if (params.summary !== "auto") fault("expected automatic reasoning summaries");
          const reasoning = { type: "reasoning", id: "thought", summary: [], content: [] };
          item({ ...reasoning, summary: ["First "] }, false);
          event("item/reasoning/summaryTextDelta", { itemId: "thought", summaryIndex: 1, delta: "Second section" });
          event("item/reasoning/summaryTextDelta", { itemId: "thought", summaryIndex: 0, delta: "section" });
          item(reasoning);
          event("item/reasoning/summaryTextDelta", { itemId: "thought", summaryIndex: 0, delta: "Late delta" });
          item(reasoning);
          item({ ...reasoning, id: "summary-only", summary: ["Completed summary"] });
          item({ ...reasoning, id: "textless" });
          event("item/reasoning/textDelta", { itemId: "last", contentIndex: 0, delta: "Text without item/completed" });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "live-stream") {
          await Bun.write(process.argv[3]!, String(Date.now()));
          event("item/reasoning/summaryTextDelta", { itemId: "reason", summaryIndex: 0, delta: "think " });
          event("item/agentMessage/delta", { itemId: "agent", delta: "Hi " });
          await Bun.sleep(100);
          event("item/reasoning/summaryTextDelta", { itemId: "reason", summaryIndex: 0, delta: "first" });
          event("item/agentMessage/delta", { itemId: "agent", delta: "there" });
          item({ type: "reasoning", id: "reason", summary: [], content: [] });
          item({ type: "agentMessage", id: "agent", text: "Hi there", phase: "final" });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "question-delivery") {
          if (params.collaborationMode !== undefined) fault("unexpected collaboration mode override");
          if (count === 1) {
            event("turn/plan/updated", { explanation: null, plan: [
              { step: "Check the arithmetic fixture", status: "inProgress" },
              { step: "Verify the result", status: "pending" },
            ] });
            const question = { type: "agentMessage", id: "async-input", phase: "final_answer", delivery: "async",
              text: "Which operation?\n- Addition\n- Multiplication",
              questions: [{ title: "Which operation?", options: ["Addition", "Multiplication"] }] };
            item(question, false);
            item(question);
            event("turn/completed", { turn: turn("completed") });
          } else if (count === 2) {
            request(479, "item/tool/requestUserInput", "native-input", {
              isBlocking: false, autoResolutionMs: null,
              questions: [{ id: "operation", header: "Operation", question: "Which native operation?",
                isOther: true, isSecret: false, options: [{ label: "Addition", description: "Add the operands" },
                  { label: "Multiplication", description: "Multiply the operands" }] }],
            });
          } else fault("question caused an unexpected follow-up turn");
        } else if (scenario === "child-card-wait") {
          item({ type: "subAgentActivity", id: "worker-start", agentThreadId: "worker", kind: "started",
            agentPath: "/root/worker", model: "child-model", reasoningEffort: "low" });
          const wait = { type: "collabAgentToolCall", id: "wait", tool: "wait",
            senderThreadId: threadId, receiverThreadIds: [], agentsStates: {} };
          item({ ...wait, status: "inProgress" }, false);
          item({ type: "subAgentActivity", id: "worker-end", agentThreadId: "worker", kind: "completed" });
          item({ ...wait, status: "completed" });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "child-card-not-found") {
          item({ type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed",
            senderThreadId: threadId, receiverThreadIds: ["worker"], agentsStates: { worker: { status: "pendingInit" } } });
          item({ type: "collabAgentToolCall", id: "wait", tool: "wait", status: "completed", senderThreadId: threadId,
            receiverThreadIds: ["worker", "other"], agentsStates: { worker: { status: "notFound" }, other: { status: "notFound" } } });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "child-card-resume") {
          const wait = { type: "collabAgentToolCall", id: "wait", tool: "wait", senderThreadId: threadId };
          item({ ...wait, status: "inProgress", receiverThreadIds: ["worker"], agentsStates: {} }, false);
          item({ ...wait, status: "completed", receiverThreadIds: [],
            agentsStates: { worker: { status: "completed", message: "Fixture result" } } });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "progress") {
          item({ type: "collabAgentToolCall", id: "spawn", status: "inProgress", tool: "spawnAgent",
            receiverThreadIds: [], prompt: "Inspect the fixture", model: "child-model", reasoningEffort: "low" }, false);
          item({ type: "collabAgentToolCall", id: "spawn", status: "completed", tool: "spawnAgent",
            receiverThreadIds: ["a", "b", "a"], agentsStates: { a: { status: "pendingInit" }, b: { status: "pendingInit" } } });
          item({ type: "collabAgentToolCall", id: "wait", status: "completed", tool: "wait",
            receiverThreadIds: ["a", "b", "unknown", "unobserved"], agentsStates: {
              a: { status: "running", message: "fixture content" }, b: { status: "errored", message: "fixture error" },
              unknown: { status: "notFound" }, unobserved: { status: "completed" },
            } });
          item({ type: "collabAgentToolCall", id: "update", status: "completed", tool: "sendInput", prompt: "Follow up",
            receiverThreadIds: ["a"], agentsStates: { a: { status: "running" } } });
          const terminalWait = { type: "collabAgentToolCall", id: "a-done", tool: "wait", senderThreadId: threadId };
          item({ ...terminalWait, status: "inProgress", receiverThreadIds: ["a"], agentsStates: {} }, false);
          item({ ...terminalWait, status: "completed", receiverThreadIds: [], agentsStates: {
            a: { status: "completed", message: "fixture content" },
          } });
          item({ type: "subAgentActivity", id: "other-action", kind: "interacted", agentThreadId: "unknown" });
          item({ type: "commandExecution", id: "command", status: "completed", command: "fixture command" });
          event("process/exited", { processId: "uncorrelated" });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "mapping") {
          if (params.input?.[0]?.text !== ('[from the parent agent in parent-fixture]\nhello\n' +
              'Use the Bosun read_ref tool to open these shared references: ["ref_fixture"]')
            || params.input?.[1]?.type !== "localImage" || params.input[1].path !== "/fixture/image.png") fault("provenance or image");
          send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "fixture",
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2_000_000_000 },
            secondary: { usedPercent: 100, windowDurationMins: 10_080 } } } });
          send({ method: "account/updated", params: { authMode: "chatgpt", planType: "pro" } });
          send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "fixture",
            primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 2_000_000_000 } } } });
          const delta = line({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "agent", delta: "你" } });
          const data = new TextEncoder().encode(delta);
          const split = new TextEncoder().encode(delta.slice(0, delta.indexOf("你"))).length + 1;
          process.stdout.write(data.subarray(0, split));
          await Bun.sleep(10);
          process.stdout.write(data.subarray(split));
          event("item/agentMessage/delta", { itemId: "agent", delta: "好" });
          item({ type: "agentMessage", id: "agent", text: "你好", phase: "final", questions: [{ title: "Next step?", options: ["Continue"] }] });
          item({ type: "reasoning", id: "reason", summary: ["fixture summary"], content: [] });
          item({ type: "commandExecution", id: "cmd", status: "completed", command: "printf 'fixture'", cwd: "/fixture",
            aggregatedOutput: "é".repeat(40_000), exitCode: 0, source: "agent" });
          item({ type: "fileChange", id: "file", changes: [change(1)], status: "completed" });
          item({ type: "mcpToolCall", id: "mcp", status: "completed", server: "fixture", tool: "read", arguments: { n: 1 }, result: { ok: true } });
          item({ type: "mcpToolCall", id: "mcp-bosun", status: "completed", server: "bosun", tool: "task_status",
            arguments: { tasks: ["tsk_fixture"] }, result: { content: [
              { type: "text", text: "{}" }, { type: "text", text: "bosun-result-receipt:aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa" },
            ] } });
          item({ type: "dynamicToolCall", id: "dynamic", status: "completed", tool: "read", arguments: { n: 2 }, contentItems: [] });
          event("turn/plan/updated", { plan: [{ step: "Check", status: "inProgress" }] });
          event("turn/plan/updated", { plan: [{ step: "Check", status: "completed" }] });
          item({ type: "plan", id: "plan", text: "Check" });
          item({ type: "collabAgentToolCall", id: "v1", status: "completed", tool: "spawnAgent",
            receiverThreadIds: ["child-v1"], agentsStates: { "child-v1": { status: "pendingInit" } } });
          item({ type: "subAgentActivity", id: "v2-start", kind: "started", agentThreadId: "child-v2", model: "child-model" });
          item({ type: "subAgentActivity", id: "v2-end", kind: "completed", agentThreadId: "child-v2" });
          event("thread/status/changed", { status: { type: "active" } });
          event("thread/compacted");
          item({ type: "contextCompaction", id: "compacted" });
          reportedUsage(20, 10);
          reportedUsage(20, 10);
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "account-startup" && count === 1) {
          send({ method: "account/updated", params: { authMode: process.argv[3] === "logout" ? null : "chatgpt" } });
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "settings" || scenario === "task-card-workflow" || scenario === "account-startup" ||
            scenario === "account-warm-churn" || scenario === "account-late-switch" || resumeWithAccountChurn) {
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "task-approval-question") {
          if (count === 1) request("task-shell", "item/commandExecution/requestApproval", "cmd", execParams);
          else event("turn/completed", { turn: turn("completed") });
        } else if (usesBun) {
          request("bun-once-" + count, "item/commandExecution/requestApproval", "bun-command-" + count, {
            command: "bun test", cwd: bunFixture?.cwd, availableDecisions: ["accept", "decline", "cancel"],
          });
        } else if (scenario === "approvals") {
          request("shell-1", "item/commandExecution/requestApproval", "cmd", execParams);
        } else if (scenario === "remember-verified-argv") {
          const targetCwd = process.argv[3] ?? process.cwd();
          request("argv-1", "item/commandExecution/requestApproval", "cmd-1", {
            command: ["/usr/bin/git", "status"], cwd: targetCwd, availableDecisions: ["accept", "decline", "cancel"],
          });
        } else if (scenario === "add-approval") {
          const variant = process.argv[3];
          const addition = { path: "new-fixture.txt", kind: { type: "add" },
            diff: variant === "oversize" ? "x".repeat(860_000) + "\n"
              : variant === "no-eol" ? "synthetic addition" : "synthetic addition\n" };
          const changes = [
            ...(variant === "mixed" ? [{ path: "old-fixture.txt", kind: { type: "update" },
              diff: "@@ -1 +1 @@\n-old\n+new\n" }] : []),
            addition,
            ...(variant === "two" ? [{ path: "escaping.txt", kind: { type: "add" },
              diff: "literal \\u{9}\nactual \t\n" }] : []),
          ];
          request("add-file", "item/fileChange/requestApproval", "file", { reason: "Synthetic new file" });
          item({ type: "fileChange", id: "file", status: "inProgress", changes }, false);
        } else if (scenario === "auto-edit-file-change") {
          const spec = JSON.parse(process.argv[3] ?? "{}") as {
            changes: Array<{ path: string; kind: { type: string; move_path?: string } | string; diff: string }>;
            grantRoot?: unknown;
            reason?: unknown;
            cwd?: unknown;
            order?: "item-first" | "request-first";
          };
          const reqParams: Record<string, unknown> = {
            grantRoot: spec.grantRoot === undefined ? null : spec.grantRoot,
            reason: spec.reason === undefined ? null : spec.reason,
            ...(spec.cwd !== undefined && { cwd: spec.cwd }),
          };
          if (spec.order === "request-first") {
            request("fc-auto", "item/fileChange/requestApproval", "fc-item", reqParams);
            item({ type: "fileChange", id: "fc-item", status: "inProgress", changes: spec.changes }, false);
          } else {
            item({ type: "fileChange", id: "fc-item", status: "inProgress", changes: spec.changes }, false);
            request("fc-auto", "item/fileChange/requestApproval", "fc-item", reqParams);
          }
        } else if (scenario === "resume-with-usage") {
          event("model/rerouted", { fromModel: "fixture-model", toModel: "fixture-served-model" });
          const total = { inputTokens: 140, cachedInputTokens: 55, cacheWriteInputTokens: 14,
            outputTokens: 28, reasoningOutputTokens: 4, totalTokens: 168 };
          const last = { inputTokens: 20, cachedInputTokens: 10, cacheWriteInputTokens: 2,
            outputTokens: 3, reasoningOutputTokens: 0, totalTokens: 23 };
          const update = { tokenUsage: { total, last, modelContextWindow: 200_000 } };
          event("thread/tokenUsage/updated", update);
          event("turn/completed", { turn: turn("completed") });
          event("thread/tokenUsage/updated", update);
        } else if (scenario === "resume") {
          reportedUsage(count === 1 ? 100 : 109, count === 1 ? 7 : 9);
          event("turn/completed", { turn: turn("completed") });
        } else if (scenario === "policy") {
          request("policy-shell", "item/commandExecution/requestApproval", "cmd", execParams);
        } else if (scenario === "failure") {
          const error = { codexErrorInfo: "usageLimitExceeded", message: "secret-fixture", resetAt: 3_000_000_000_000 };
          event("error", { error: { codexErrorInfo: "serverOverloaded" }, willRetry: true });
          event("turn/completed", { turn: turn("failed", error) });
        } else if (scenario === "spawn-consent-result-records") {
          const marker = "[synthetic result marker]";
          const task = "tsk_00000000-0000-4000-8000-000000000000";
          const summary = { task, attempt: task + ".a1", state: "requested" };
          const valid = { content: [{ type: "text", text: JSON.stringify(summary), _meta: { marker } }],
            structuredContent: { marker }, _meta: { marker } };
          const echo = { content: [{ type: "text", text: JSON.stringify({ ...summary, marker,
            arguments: spawnArgs }) }] };
          const summaryWithBadId = { content: [{ type: "text", text: JSON.stringify({ ...summary, attempt: marker }) }] };
          const invalidSchema = { isError: true, content: [{ type: "text", text: '{"error":"invalid_schema"}' }] };
          item({ ...spawnItem, id: "unknown-status", status: "inProgress", result: valid }, false);
          item({ ...spawnItem, id: "unknown-status", status: marker, result: echo, error: { message: marker } });
          item({ ...spawnItem, id: "unknown-status-summary", status: marker, result: valid });
          item({ ...spawnItem, id: "failed-result", status: "failed", result: echo, error: { message: marker } });
          item({ ...spawnItem, id: "invalid-schema", status: "failed",
            arguments: { ...spawnArgs, isolation: "worktree", returns: { label: "string" } }, result: invalidSchema });
          // The Codex app-server projection omits MCP's isError flag.
          const unknownProject = { content: [{ type: "text", text: '{"error":"unknown_project"}' }] };
          item({ ...spawnItem, id: "unknown-project", status: "failed", result: unknownProject });
          item({ ...spawnItem, id: "inconsistent-error", status: "failed", result: { ...unknownProject, isError: false } });
          item({ ...spawnItem, id: "error-with-extra-data", status: "failed", result: { isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "invalid_schema", message: marker }) }] } });
          item({ ...spawnItem, id: "unknown-error-code", status: "failed", result: { isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: marker }) }] } });
          item({ ...spawnItem, id: "foreign-error", status: "failed", result: invalidSchema, pluginId: "foreign-plugin" });
          item({ ...spawnItem, id: "foreign-invalid-schema", status: "failed", pluginId: "foreign-plugin",
            arguments: { ...spawnArgs, returns: marker }, error: { message: marker } });
          item({ ...spawnItem, id: "malformed-result", status: "completed", result: echo });
          item({ ...spawnItem, id: "invalid-id", status: "completed", result: summaryWithBadId });
          item({ ...spawnItem, id: "unexpected-error", status: "completed", result: valid, error: marker });
          item({ ...spawnItem, id: "valid-result", status: "completed", result: valid });
          event("turn/completed", { turn: turn("completed") });
        } else if (spawnScenario) {
          if (scenario !== "spawn-consent-orphan") item({ ...spawnItem,
            ...(scenario === "spawn-consent-plugin" && { pluginId: "foreign-plugin" }) }, false);
          if (scenario === "spawn-consent-ambiguous") item({ ...spawnItem, id: "other-spawn" }, false);
          send({ id: count - 1, method: "mcpServer/elicitation/request", params: {
            threadId: scenario === "spawn-consent-wrong-thread" ? "other-thread" : threadId,
            turnId: scenario === "spawn-consent-wrong-turn" ? "old-turn" : turnId,
            environmentId: null, mode: "form", serverName: "bosun",
            message: `Allow the bosun MCP server to run tool "${consentTool}"?`,
            requestedSchema: { type: "object", properties: {} },
            _meta: { codex_approval_kind: "mcp_tool_call", persist: "session",
              tool_name: scenario === "spawn-consent-unrelated" ? "retry_task" : consentTool,
              tool_params: scenario === "spawn-consent-mismatch" ? { ...spawnArgs, project: "prj_other" }
                : scenario === "spawn-consent-malformed" ? { ...spawnArgs, injected: true }
                : taskAction?.[2] ? { ...spawnArgs, task: "tsk_other" } : spawnArgs,
            },
          } });
          if (scenario === "spawn-consent-ended") item({ ...spawnItem, status: "failed" });
        } else if (scenario?.startsWith("target-discovery")) {
          const tool = scenario === "target-discovery-write" ? "spawn_task" : "list_targets";
          if (scenario !== "target-discovery-orphan") item({ ...targetDiscoveryItem, tool }, false);
          if (scenario === "target-discovery-ambiguous") item({ ...targetDiscoveryItem, id: "second-target-list" }, false);
          send({ id: "target-consent-" + count, method: "mcpServer/elicitation/request", params: {
            threadId: scenario === "target-discovery-wrong-thread" ? "other-thread" : threadId,
            turnId: scenario === "target-discovery-wrong-turn" ? "old-turn" : turnId,
            environmentId: null, mode: "form", serverName: "bosun",
            message: "Allow the bosun MCP server to run a fixture tool?",
            requestedSchema: { type: "object", properties: {} },
            _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"],
              tool_name: tool,
              tool_params: scenario === "target-discovery-arguments" ? { unexpected: true } : {},
            },
          } });
        } else if (scenario === "mcp-elicitation") {
          send({ id: "mcp-input-1", method: "mcpServer/elicitation/request", params: {
            threadId, turnId, mode: "form", serverName: "fixture-mcp-server", message: "Fixture form prompt",
            requestedSchema: { type: "object", properties: { fixtureField: { type: "string", default: "fixture form value" } } },
          } });
        } else if (outsideDecision) {
          request("outside-command", "item/commandExecution/requestApproval", "outside-command-item", {
            kind: "command", command: "cat ../outside.txt", cwd: "/fixture/worktree",
            proposedExecpolicyAmendment: { command: ["cat"] },
            availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["cat"] } },
              ...(outsideDecision === "decline" && !verifiedOutsideDecline ? ["decline"] : []), "cancel"],
          });
        } else if (scenario === "native-secret") {
          request("secret-1", "item/tool/requestUserInput", "tool-q", {
            questions: [{ id: "secret", header: "Secret", question: "Synthetic credential?", isSecret: true }],
          });
        } else if (scenario === "crash") {
          request("shell-1", "item/commandExecution/requestApproval", "cmd", execParams);
          request("question-crash", "item/tool/requestUserInput", "tool-q", {
            questions: [{ id: "environment", question: "Which environment?", options: [{ label: "staging" }] }],
          });
          process.stderr.write("secret-fixture\n");
          setTimeout(() => process.exit(12), 50);
        }
        return;
      }
      case "turn/steer":
        if (scenario === "question-delivery") fault("question caused an unexpected steer");
        if (params.expectedTurnId !== turnId) fault("expectedTurnId");
        if (scenario === "child-transcripts") {
          echo(params);
          reply(frame.id, { turnId });
          if (params.input?.[0]?.text === "stream") {
            childEvent("worker-a", "item/agentMessage/delta", { itemId: "final", delta: "child-a-stream" });
          } else if (params.input?.[0]?.text === "resume worker") {
            childMessage("worker-a", "final", "child-a-first");
            item({ type: "subAgentActivity", id: "restart-a", kind: "started", agentThreadId: "worker-a" });
            childTurn("worker-a", "failed");
            childTurn("worker-a", "inProgress");
            childEvent("worker-a", "turn/started", {
              turnId: "child-turn-next", turn: { id: "child-turn-next", rootTurnId: turnId, status: "inProgress" },
            });
            childMessage("worker-a", "restarted", "child-a-restarted", { turnId: "child-turn-next" });
          } else if (crossParentStop && params.input?.[0]?.text === "finish parent") {
            event("turn/completed", { turn: turn("completed") });
          } else if (params.input?.[0]?.text === "finish") {
            childMessage("worker-a", "next-final", "child-a-done", { turnId: "child-turn-next" });
            childEvent("worker-a", "turn/completed", {
              turnId: "child-turn-next", turn: { id: "child-turn-next", rootTurnId: turnId, status: "completed" },
            });
            item({ type: "agentMessage", id: "final", text: "parent-done" });
            event("turn/completed", { turn: turn("completed") });
            childMessage("worker-b", "final", "child-b-done");
            childTurn("worker-b", "completed");
          } else fault("unexpected child fixture input");
        } else if (params.input?.[0]?.text?.endsWith("race")) {
          echo(params);
          send({ id: frame.id, error: { code: -32600, message: "expected turn id does not match the active turn" } });
        } else if (params.input?.[0]?.text === "not-steerable") {
          send({ id: frame.id, error: { code: -32000, message: "synthetic non-steerable turn",
            data: { codexErrorInfo: { activeTurnNotSteerable: {} } } } });
        } else {
          echo(params);
          reply(frame.id, { turnId });
        }
        return;
      case "turn/interrupt":
        if (params.turnId !== turnId) fault("interrupt turn");
        if (scenario === "interrupt-race") {
          event("turn/completed", { turn: turn("completed") });
          send({ id: frame.id, error: { code: -32600, message: "synthetic completed turn" } });
          return;
        }
        reply(frame.id);
        if (childStop && !crossParentStop) {
          childTurn("worker-b", "failed");
          if (staleChildStatus) {
            item({ type: "collabAgentToolCall", id: "wait-b-stale", tool: "wait", status: "completed", senderThreadId: threadId,
              receiverThreadIds: ["worker-b"], agentsStates: { "worker-b": { status: "running" } } });
            item({ type: "subAgentActivity", id: "repeat-start-b", kind: "started", agentThreadId: "worker-b" });
            childTurn("worker-b", "inProgress");
          }
          item({ type: "collabAgentToolCall", id: "wait-b", tool: "wait", status: "completed", senderThreadId: threadId,
            receiverThreadIds: ["worker-b"], agentsStates: { "worker-b": { status: "notFound" } } });
        }
        if (scenario !== "force") setTimeout(() => event("turn/completed", { turn: turn("interrupted") }), 100);
        return;
    }

    if (scenario === "question-delivery" && frame.id === 479) {
      if (replyCount++ !== 0 || JSON.stringify(frame.result) !== '{"answers":{"operation":{"answers":["Multiplication"]}}}') {
        fault("expected exactly one native answer");
      }
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else if (outsideDecision && frame.id === "outside-command") {
      if (frame.result?.decision !== outsideDecision) fault("unexpected outside command decision");
      event("serverRequest/resolved", { requestId: frame.id });
      if (outsideDecision === "decline") {
        item({ type: "agentMessage", id: "after-decline", text: "Continued after tool refusal", phase: "final_answer" });
      }
      event("turn/completed", { turn: turn(outsideDecision === "decline" ? "completed" : "interrupted") });
    } else if (childApproval && frame.id === "worker-a-approval") {
      if (frame.result?.decision !== (childStop ? "decline" : "accept")) fault("unexpected worker-a decision");
      childEvent("worker-a", "serverRequest/resolved", { requestId: frame.id });
      if (childStop) {
        childEvent("worker-a", "turn/completed", {
          turn: { id: "child-turn", rootTurnId: "foreign-root", status: "completed" },
        });
        childEvent("worker-a", "turn/completed", {
          turn: { id: "child-turn", rootTurnId: turnId, status: "inProgress" },
        });
        childEvent("worker-a", "item/completed", {
          item: { type: "commandExecution", id: "command", command: "touch worker-fixture.txt", status: "declined" },
        });
        item({ type: "subAgentActivity", id: "interact-a", kind: "interacted", agentThreadId: "worker-a" });
      } else childMessage("worker-a", "approved", "worker-action-accepted");
    } else if (crossParentStop && frame.id === "worker-c-approval-next") {
      if (frame.result?.decision !== "decline") fault("unexpected worker-c decision");
      childEvent("worker-c", "serverRequest/resolved", { requestId: frame.id, turnId: "child-turn-next" });
    } else if (childApproval && ["worker-b-approval", "wrong-parent-approval", "wrong-id-approval",
      "worker-a-approval-stale"].includes(String(frame.id))) {
      if (frame.error?.code !== -32601) fault("unexpected worker approval decision");
    } else if ((frame.id === "task-shell" || (frame.id === "task-patch" && scenario === "task-card-workflow")) &&
        frame.result?.decision === "accept") {
      // Emit ordinary ordered events in one read, before the daemon's approval reconciliation runs.
      process.stdout.write(line({ method: "serverRequest/resolved", params: { threadId, turnId, requestId: frame.id } }) +
        line({ id: "task-question", method: "item/tool/requestUserInput", params: {
          threadId, turnId, itemId: "question",
          questions: [{ id: "env", question: "Which environment?", options: [{ label: "staging", description: "Synthetic" }] }],
        } }));
    } else if (frame.id === "task-question" && frame.result?.answers?.env?.answers?.[0] === "staging") {
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else if (scenario === "remember-verified-argv" && frame.id === "argv-1") {
      if (frame.result?.decision !== "accept") fault("remembered approval must answer one-time accept");
      event("serverRequest/resolved", { requestId: frame.id });
      const targetCwd = process.argv[3] ?? process.cwd();
      request("argv-2", "item/commandExecution/requestApproval", "cmd-2", {
        command: ["/usr/bin/git", "status"], cwd: targetCwd, availableDecisions: ["accept", "decline", "cancel"],
      });
    } else if (scenario === "remember-verified-argv" && frame.id === "argv-2") {
      if (frame.result?.decision !== "accept") fault("remembered auto-match must answer one-time accept");
      event("serverRequest/resolved", { requestId: frame.id });
      const targetCwd = process.argv[3] ?? process.cwd();
      request("shell-wrapper-3", "item/commandExecution/requestApproval", "cmd-3", {
        command: ["/bin/sh", "-c", "git status && id"], cwd: targetCwd, availableDecisions: ["accept", "decline", "cancel"],
      });
    } else if (scenario === "remember-verified-argv" && frame.id === "shell-wrapper-3") {
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "task-patch" && frame.result?.decision === "accept") {
      event("serverRequest/resolved", { requestId: frame.id });
    } else if (spawnScenario && frame.id === count - 1) {
      const expected = scenario === "spawn-consent" ? (count === 1 ? "decline" : "accept")
        : taskAction && !taskAction[2] ? "accept" : "cancel";
      if (scenario === "spawn-consent-wrong-thread") {
        if (frame.error?.code !== -32601) fault("wrong-thread spawn approval was not rejected");
      } else if (frame.result?.action !== expected || frame.result.content !== null || frame.result._meta !== null) {
        fault("spawn approval response");
      }
      event("serverRequest/resolved", { requestId: frame.id });
      if (expected === "accept") {
        const pending = taskRpc("tools/call", { name: consentTool, arguments: spawnArgs });
        if (count === 2 && process.argv[4]) {
          // The test releases the turn only after seeing the signed broker request.
          const release = Bun.file(process.argv[4]);
          const deadline = Date.now() + 5000;
          while (!(await release.exists())) {
            if (Date.now() >= deadline) fault("missing turn completion signal");
            await Bun.sleep(10);
          }
          item({ ...spawnItem, status: "failed" });
          event("turn/completed", { turn: process.argv[5] === "usage_limit"
            ? turn("failed", { codexErrorInfo: "usageLimitExceeded" }) : turn("completed") });
          if (!(await pending).isError) fault("broker call succeeded after turn completion");
          return;
        }
        const result = await pending;
        item({ ...spawnItem, status: result.isError ? "failed" : "completed", result });
      } else if (scenario !== "spawn-consent-ended") {
        item({ ...spawnItem, status: "failed", ...((malformedSpawn || invalidSchema || oversizedSchema || scenario === "spawn-consent-switched") && {
          error: { message: JSON.stringify(spawnArgs) },
          result: { content: [{ type: "text", text: JSON.stringify(spawnArgs) }], isError: true },
        }) });
      }
      event("turn/completed", { turn: turn("completed") });
    } else if (scenario?.startsWith("target-discovery") && frame.id === "target-consent-" + count) {
      if (scenario === "target-discovery-wrong-thread") {
        if (frame.error?.code !== -32601) fault("wrong-thread elicitation was not rejected");
      } else {
        const expected = scenario === "target-discovery" ? (count === 1 ? "accept" : "decline") : "cancel";
        if (frame.result?.action !== expected || frame.result.content !== null || frame.result._meta !== null) {
          fault("target discovery approval response");
        }
      }
      event("serverRequest/resolved", { requestId: frame.id });
      if (scenario === "target-discovery" && count === 1) {
        const endpoint = taskMcp ?? fault("missing task MCP configuration");
        const response = await fetch(endpoint.url, {
          method: "POST", headers: { ...endpoint.http_headers, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "target-read", method: "tools/call",
            params: { name: "list_targets", arguments: {} } }),
        });
        const { result } = await response.json() as { result?: { isError?: boolean } };
        if (!response.ok || !result || result.isError) fault("target discovery broker rejected the fixture");
        item({ ...targetDiscoveryItem, status: "completed", result });
      } else if (scenario !== "target-discovery-orphan") {
        item({ ...targetDiscoveryItem, status: "failed", error: { message: "Target discovery cancelled" } });
      }
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "mcp-input-1" && frame.result?.action === "cancel"
      && frame.result.content === null && frame.result._meta === null) {
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "secret-1" && frame.error?.code === -32601) {
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "bun-once-" + count && frame.result?.decision === "accept" && bunFixture) {
      const { cwd, path } = bunFixture;
      // Codex builds the tool environment from inherit=none and the explicit PATH.
      const child = Bun.spawnSync(["/bin/sh", "-c", "bun test"], { cwd, env: path ? { PATH: path } : {} });
      item({ type: "commandExecution", id: "bun-command-" + count, command: "bun test", cwd,
        status: child.exitCode === 0 ? "completed" : "failed", exitCode: child.exitCode,
        aggregatedOutput: child.stdout.toString() + child.stderr.toString() });
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "policy-shell" && frame.result?.decision === "decline") {
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "add-file" && frame.result?.decision === (["oversize", "near-cap"].includes(process.argv[3] ?? "") ? "decline" : "accept")) {
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "fc-auto") {
      const spec = JSON.parse(process.argv[3] ?? "{}") as {
        changes: Array<{ path: string; kind: { type: string; move_path?: string } | string; diff: string }>;
        expectDecision?: string;
      };
      const decision = frame.result?.decision;
      if (spec.expectDecision && decision !== spec.expectDecision) {
        fault(`expected decision ${spec.expectDecision}, got ${String(decision)}`);
      }
      event("serverRequest/resolved", { requestId: frame.id });
      item({
        type: "fileChange",
        id: "fc-item",
        status: decision === "accept" ? "completed" : "declined",
        changes: spec.changes,
      }, true);
      event("turn/completed", { turn: turn("completed") });
    } else if (frame.id === "shell-1" && frame.result?.decision === "acceptForSession" && replyCount++ === 0) {
      event("serverRequest/resolved", { requestId: frame.id });
      request(17, "item/fileChange/requestApproval", "file", { reason: sessionPatch ? null : "Synthetic patch", grantRoot: null });
      item({ type: "fileChange", id: "file", changes: [change(1)], status: "inProgress" }, false);
      setTimeout(() => event("item/fileChange/patchUpdated", { itemId: "file", changes: [change(2)] }), 20);
    } else if (frame.id === 17 && frame.result?.decision === (sessionPatch ? "acceptForSession" : "decline") && replyCount++ === 1) {
      event("serverRequest/resolved", { requestId: frame.id });
      request("permission-1", "item/permissions/requestApproval", "perm", {
        cwd: "/fixture", permissions: { network: { enabled: true }, fileSystem: null },
      });
    } else if (frame.id === "permission-1" && frame.result?.scope === "turn"
      && frame.result.permissions?.network?.enabled === true && replyCount++ === 2) {
      event("serverRequest/resolved", { requestId: frame.id });
      request("question-1", "item/tool/requestUserInput", "tool-q", {
        questions: [{ id: "env", question: "Which environment?", options: [{ label: "staging", description: "Synthetic" }] }],
      });
    } else if (frame.id === "question-1" && frame.result?.answers?.env?.answers?.[0] === "staging" && replyCount++ === 3) {
      event("serverRequest/resolved", { requestId: frame.id });
      event("turn/completed", { turn: turn("completed") });
    } else {
      fault("unexpected reverse reply");
    }
  }

  let carry = "";
  const decoder = new TextDecoder();
  try {
    for await (const chunk of Bun.stdin.stream()) {
      const lines = (carry + decoder.decode(chunk, { stream: true })).split("\n");
      carry = lines.pop() ?? "";
      for (const input of lines) if (input) await handle(JSON.parse(input));
    }
  } finally {
    await stopPortFixture?.();
  }
}
