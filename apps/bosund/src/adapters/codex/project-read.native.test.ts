import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "../../testing/e2e.ts";
import { openCodexAdapter } from "./index.ts";

const executable = process.env.BOSUN_TEST_CODEX_PROJECT_READ;
const native = process.platform === "darwin" && executable ? test : test.skip;

native("installed Codex reads and lists the project with its untrusted shell approval intact", async () => {
  const generated = await realpath(await mkdtemp(join(tmpdir(), "bosun-codex-project-test-")));
  const cwd = join(generated, "project");
  const home = join(generated, "state");
  await Promise.all([mkdir(cwd), mkdir(home)]);
  await Bun.write(join(cwd, "README.md"), "inert read fixture");
  await Bun.write(join(cwd, ".env"), "inert denied fixture");
  await Bun.write(join(generated, "outside.txt"), "inert outside fixture");
  await symlink(join(generated, "outside.txt"), join(cwd, "alias.txt"));
  let requestNumber = 0;
  let namespace = "";
  let activeClient = true;
  let modelOutput = "";
  let sawRefusal = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/responses" ||
          request.headers.has("Authorization")) return new Response(null, { status: 404 });
      const body = await request.json() as { tools?: { name?: string; type?: string }[]; input?: { type?: string; call_id?: string; output?: unknown }[] };
      const index = ++requestNumber;
      const response = { id: "response_" + index };
      const events: object[] = [{ type: "response.created", response }];
      const tool = (name: string, cid: string, args: object, useNamespace = true) => ({
        type: "response.output_item.done", item: { type: "function_call", name, call_id: cid,
          ...(useNamespace ? { namespace } : {}), arguments: JSON.stringify(args) },
      });
      if (index === 1) {
        namespace = body.tools?.find(option => option.type === "namespace" && option.name?.startsWith("mcp__bosun_project_read_"))?.name ?? "";
        if (!namespace) return new Response(null, { status: 400 });
        events.push(tool("read_project_text", "read", { path: "README.md" }),
          tool("list_project_root", "list", {}), tool("read_project_text", "protected", { path: ".env" }),
          tool("read_project_text", "outside", { path: "../outside.txt" }),
          tool("read_project_text", "symlink", { path: "alias.txt" }),
          tool("read_project_text", "malformed", { path: "README.md", extra: true }));
      } else if (index === 3) {
        events.push(tool("read_project_text", "inactive", { path: "README.md" }));
      } else if (index === 5) {
        events.push(tool("read_project_text", "resumed", { path: "README.md" }));
      } else if (index === 7 || index === 9) {
        events.push(tool("exec_command", "shell-" + index, { cmd: "cat ../outside.txt" }, false));
      } else {
        if (index === 8) {
          sawRefusal = body.input?.some(item => item.type === "function_call_output" && item.call_id === "shell-7" &&
            /rejected|denied/i.test(JSON.stringify(item.output))) ?? false;
        }
        const eligible = index === 4 ? new Set(["inactive"]) : index === 6 ? new Set(["resumed"]) :
          new Set(["read", "list", "protected", "outside", "symlink", "malformed"]);
        modelOutput += JSON.stringify(body.input?.filter(item => item.type === "function_call_output" && eligible.has(item.call_id ?? ""))
          .map(item => item.output));
        events.push({ type: "response.output_item.done", item: { type: "message", id: "message_" + index,
          role: "assistant", status: "completed", content: [{ type: "output_text", text: "Fixture complete." }] } });
      }
      events.push({ type: "response.completed", response: { ...response, usage: {
        input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0,
      } } });
      return new Response(events.map(event =>
        "event: " + (event as { type: string }).type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const daemon = await fixture({ signedRelay: true });
  try {
    await Bun.write(join(home, "config.toml"), `model = "gpt-5.4"
model_provider = "fixture"
[features]
apps = false
plugins = false
remote_models = false
[model_providers.fixture]
name = "Inert loopback"
base_url = "${server.url.origin}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`);
    await daemon.bosund({
      projects: { resolve: id => id === daemon.project.id ? { ...daemon.project, path: cwd } : undefined },
      openAdapter: (_thread, config) => openCodexAdapter({
        ...config, executable: executable!, projectReadVersion: "0.172.0", mode: "approval_required",
        sandbox: "read-only", approvalPolicy: "untrusted",
        env: { HOME: home, CODEX_HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", NO_PROXY: "127.0.0.1,localhost" },
        projectReadRoot: client => !client || activeClient ? config.projectReadRoot?.(client) : undefined,
      }),
    });
    const thread = await daemon.createThread("codex");
    async function turn() {
      const result = await daemon.client.call({ op: "send", thread, text: "Inert fixture", delivery: "new" });
      expect(result.outcome).toBe("accepted");
      expect(result.run).toBeDefined();
      return result.run;
    }
    const one = await turn();
    await daemon.client.waitFor(thread, record => record.kind === "run" && record.run === one &&
      record.status === "completed", "first fixture turn");
    const records = daemon.client.bodies(thread);
    const tools = records.filter(record => record.kind === "tool_call" && record.status !== "running");
    expect(tools).toHaveLength(6);
    expect(tools.filter(record => record.status === "completed")).toHaveLength(2);
    expect(modelOutput).toContain("inert read fixture");
    expect(tools.find(record => record.data.name === "list_project_root")?.data.output).toBeDefined();
    expect(JSON.stringify(tools.find(record => record.data.name === "list_project_root"))).toContain("README.md");
    expect(modelOutput).not.toContain("inert outside fixture");
    expect(modelOutput).not.toContain("inert denied fixture");
    expect(records.filter(record => record.kind === "approval_request")).toHaveLength(0);
    activeClient = false;
    modelOutput = "";
    const two = await turn();
    await daemon.client.waitFor(thread, record => record.kind === "run" && record.run === two &&
      record.status === "completed", "inactive client fixture");
    expect(modelOutput).not.toContain("inert read fixture");
    expect(modelOutput).toContain("Project read unavailable or denied.");
    activeClient = true;
    modelOutput = "";
    const three = await turn();
    await daemon.client.waitFor(thread, record => record.kind === "run" && record.run === three &&
      record.status === "completed", "active client after writer resume");
    expect(modelOutput).toContain("inert read fixture");
    expect(daemon.client.bodies(thread).some(record => record.run === three &&
      record.kind === "tool_call" && record.status === "completed" && record.data.name === "read_project_text")).toBe(true);
    for (const decision of ["decline", "cancel"] as const) {
      const run = await turn();
      const approval = await daemon.client.waitFor(thread, record => record.kind === "approval_request" && record.run === run &&
        record.status === "waiting", "signed outside-path shell approval");
      expect(approval.data.choices).toEqual(["approve_once", "cancel", "decline"]);
      const action = { op: "approve", thread, request: approval.data.request, bind: approval.data.bind, decision, scope: "once" };
      expect(await daemon.client.call({ ...action, bind: "AAAA" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
      expect(await daemon.client.call(action)).toMatchObject({ outcome: "accepted" });
      const status = decision === "decline" ? "completed" : "interrupted";
      await daemon.client.waitFor(thread, record => record.kind === "run" && record.run === run &&
        record.status === status, "native turn after " + decision);
      expect(requestNumber).toBe(decision === "decline" ? 8 : 9);
    }
    expect(sawRefusal).toBe(true);
  } finally {
    await daemon.cleanup();
    await server.stop(true);
    await rm(generated, { recursive: true, force: true });
  }
}, 45_000);
