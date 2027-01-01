import type { BerthFetch } from "./berth.ts";
import { CLOUD_CONFIG_KEY } from "./cloud-config.ts";

export const BERTH_TOKEN = "bmt_synthetic_sandbox_token";
export const BERTH_CONFIG_TOKEN = "bct_synthetic_config_token";

interface FakeSandbox extends Record<string, unknown> { id: string; status: string }
export interface FakeExec { sandbox: FakeSandbox; argv: string[]; stdin: string }

/** A stand-in for Berth with its Config and the sandbox calls that Bosun uses, in the shapes of its API. */
export function fakeBerth(allowedAccounts: string[] = [], settings: Record<string, unknown> = {}) {
  const origin = "https://berth.test", org = "org_test", project = "prj_test";
  const sandboxes = new Map<string, FakeSandbox>();
  const calls: { method: string; path: string; body?: Record<string, any> }[] = [];
  const state: {
    /** What the templates run now, and an image that no sandbox starts with. */
    image: string; broken?: string;
    config: unknown; down?: boolean; refuse?: { on: string; status: number; code: string };
    /** What a demo installation gives to everybody, whatever they asked for. */
    demo?: boolean;
    exec(run: FakeExec): Promise<number> | number;
    hold?: Promise<void>;
  } = {
    config: { enabled: true, connections: { main: { url: origin, org, project, allowedAccounts, ...settings } } },
    image: "bosun:1", exec: () => 0,
  };
  const fail = (status: number, code: string) => Response.json({ error: { code, message: "no" } }, { status });
  let made = 0;

  const fetch: BerthFetch = async (input, init) => {
    const url = new URL(input);
    const method = init.method!;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const bearer = new Headers(init.headers).get("authorization");
    if (state.down) throw new TypeError("connection refused");
    if (url.pathname === `/v1/config/${CLOUD_CONFIG_KEY}`) {
      if (bearer !== `Bearer ${BERTH_CONFIG_TOKEN}`) return fail(401, "unauthorized");
      if (state.config === undefined) return fail(404, "not_found");
      const text = JSON.stringify(state.config), etag = `"${Bun.hash(text)}"`;
      if (new Headers(init.headers).get("if-none-match") === etag) return new Response(null, { status: 304 });
      return new Response(text, { headers: { ETag: etag } });
    }
    if (bearer !== `Bearer ${BERTH_TOKEN}`) return fail(401, "unauthorized");
    const base = `/api/v1/orgs/${org}/projects/${project}/sandboxes`;
    if (url.origin !== origin || !url.pathname.startsWith(base)) return fail(404, "not_found");
    const [, id, act] = url.pathname.slice(base.length).split("/");
    const step = act ?? (id ? method : method === "GET" ? "list" : "create");
    calls.push({ method, path: url.pathname.slice(base.length) + url.search, ...(body && { body }) });
    if (state.refuse?.on === step) return fail(state.refuse.status, state.refuse.code);
    if (step === "list") {
      const wanted = url.searchParams.get("external_user_id");
      return Response.json({ items: [...sandboxes.values()].filter(item => !wanted || item.external_user_id === wanted) });
    }
    if (step === "create") {
      await state.hold;
      const sandbox: FakeSandbox = {
        image: state.image, ...body, id: `sbx_${++made}`, status: "running",
        ...(state.demo && { memory_mb: 256, storage_mode: "workspace", lifecycle_mode: "ephemeral" }),
      };
      sandboxes.set(sandbox.id, sandbox);
      return Response.json(sandbox, { status: 201 });
    }
    const sandbox = sandboxes.get(id!);
    if (!sandbox) return fail(404, "not_found");
    switch (step) {
      case "GET": return Response.json(sandbox);
      case "DELETE": sandboxes.delete(id!); return new Response(null, { status: 204 });
      case "PATCH":
        if (sandbox.status !== "stopped") return fail(409, "conflict");
        sandbox.image = body.image ?? state.image;
        return Response.json(sandbox);
      case "start": case "stop": {
        const to = step === "start" ? "running" : "stopped";
        if (sandbox.status === to) return fail(409, "conflict");
        if (to === "running" && state.broken && sandbox.image === state.broken) return fail(502, "start_failed");
        sandbox.status = to;
        return Response.json(sandbox);
      }
      case "timeout": return sandbox.status === "running" ? Response.json(sandbox) : fail(409, "conflict");
      case "exec": return Response.json({ exit_code: await state.exec({ sandbox, argv: body.argv, stdin: body.stdin }), stdout: "", stderr: "", timed_out: false });
    }
    return fail(404, "not_found");
  };
  return {
    origin, sandboxes, calls, state, fetch,
    options: {
      fetch, config: { url: `${origin}/`, token: BERTH_CONFIG_TOKEN },
      tokens: new Map([["main", { url: origin, token: BERTH_TOKEN }]]),
    },
  };
}
