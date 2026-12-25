import { describe, expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";
import type { SecretItem } from "./types.ts";

const SECRET_VALUE = "PLAINTEXT-ts-bridge-secret";

function summary() {
  return {
    id: "thr_sec",
    title: "Secret bridge thread",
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
}

/** Timeline items exactly as the Rust core serializes `TimelineItemView::SecretRequest`. */
function rustSecretItems(): Record<string, unknown>[] {
  return [
    {
      kind: "secret_request",
      id: "itm_sec_use",
      request_id: "sec_use",
      env_name: "NPM_TOKEN",
      description: "Publish the package",
      status: "pending",
      url: "https://www.npmjs.com/settings/tokens",
      consumer_host: "registry.npmjs.org",
      login_runtime: null,
      ttl_secs: 3600,
      delivered_mode: null,
      ts_ms: 2000,
    },
    {
      kind: "secret_request",
      id: "itm_sec_login",
      request_id: "sec_login",
      env_name: "OPENAI_API_KEY",
      description: "Sign the runtime in",
      status: "submitted",
      url: null,
      consumer_host: null,
      login_runtime: "codex",
      ttl_secs: 7200,
      delivered_mode: "runtime_login",
      ts_ms: 2001,
    },
    {
      kind: "secret_request",
      id: "itm_sec_file",
      request_id: "sec_file",
      env_name: "DEPLOY_KEY",
      description: "Deploy over SSH",
      status: "cancelled",
      url: null,
      consumer_host: null,
      login_runtime: null,
      ttl_secs: null,
      delivered_mode: null,
      cancel_reason: "expired",
      ts_ms: 2002,
    },
    {
      kind: "secret_request",
      id: "itm_sec_deleted",
      request_id: "sec_deleted",
      env_name: "OLD_TOKEN",
      description: "Was provided, then deleted on the machine",
      status: "deleted",
      consumer_host: "api.example.test",
      ttl_secs: 600,
      delivered_mode: "use",
      expires_at: 5_000,
      delete_at: 9_000,
      ts_ms: 2003,
    },
    // The same fields spelled in camelCase are read too.
    {
      kind: "secret_request",
      id: "itm_sec_camel",
      requestId: "sec_camel",
      envName: "CAMEL_TOKEN",
      description: "camelCase spelling",
      status: "submitted",
      consumerHost: "camel.example.test",
      loginRuntime: "claude",
      ttlSecs: 86_400,
      deliveredMode: "file",
      tsMs: 2004,
    },
  ];
}

function bridgeWith(fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "tok_test", client: "bosun-desktop" },
    {
      state: {
        connectionState: "connected",
        authState: { accountId: "acc_desk", deviceId: "dev_desk" },
        machines: [
          { id: "dev_m1", name: "Mac Studio", platform: "macos-arm64", online: true, isLocal: true, lastSeenMs: 1, runtimes: [] },
        ],
        projects: [],
        threads: [summary()],
        attention: [],
        subtasks: [],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {
        thr_sec: { summary: summary(), timeline: rustSecretItems(), isRunning: false, queuedMessages: [] },
      },
    } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1],
    { fetchImpl },
  );
}

describe("DesktopBridgeDataSource secret requests", () => {
  test("maps the Rust secret card without inventing a consumer, a login or a state", () => {
    const bridge = bridgeWith(async () => Response.json({ ok: true }));
    const secrets = (bridge.thread("thr_sec")?.items ?? []).filter((i): i is SecretItem => i.kind === "secret");
    expect(secrets.map(s => s.id)).toEqual(["sec_use", "sec_login", "sec_file", "sec_deleted", "sec_camel"]);
    const [use, login, file, deleted, camel] = secrets as [SecretItem, SecretItem, SecretItem, SecretItem, SecretItem];

    expect(use).toMatchObject({
      label: "NPM_TOKEN",
      reason: "Publish the package",
      url: "https://www.npmjs.com/settings/tokens",
      consumer: { kind: "http", host: "registry.npmjs.org" },
      login: null,
      ttlHours: 1,
      state: "waiting",
      ts: 2000,
    });
    expect(use.deliveredMode).toBeUndefined();

    // No consumer on the request: `use` must not be offered (the machine would reject it).
    expect(login.consumer).toBeNull();
    expect(login.login).toEqual({ runtime: "codex" });
    expect(login.ttlHours).toBe(2);
    expect(login.state).toBe("saved");
    expect(login.deliveredMode).toBe("runtime_login");
    expect(login.url).toBeUndefined();

    expect(file.consumer).toBeNull();
    expect(file.login).toBeNull();
    expect(file.ttlHours).toBe(2); // absent ttl_secs
    expect(file.state).toBe("expired");

    expect(deleted.state).toBe("deleted");
    expect(deleted.deliveredMode).toBe("use");
    expect(deleted.ttlHours).toBe(0.17);
    expect([deleted.expiresAt, deleted.deleteAt]).toEqual([5_000, 9_000]);

    expect(camel).toMatchObject({
      label: "CAMEL_TOKEN",
      consumer: { kind: "http", host: "camel.example.test" },
      login: { runtime: "claude" },
      ttlHours: 24,
      state: "saved",
      deliveredMode: "file",
      ts: 2004,
    });

    // Only the request that is still waiting keeps the thread waiting.
    expect(bridge.threads()[0]?.waiting).toEqual(["secret"]);
    bridge.close();
  });

  test("provideSecret forwards the chosen delivery and declineSecret dispatches; a refusal is an error", async () => {
    const dispatched: Record<string, unknown>[] = [];
    let refuse: string | null = null;
    const bridge = bridgeWith(async (input, init) => {
      expect(String(input)).toBe("http://127.0.0.1:45678/api/desktop/action");
      dispatched.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return refuse
        ? Response.json({ ok: false, error: refuse }, { status: 400 })
        : Response.json({ ok: true, outcome: { kind: "ok" } });
    });

    await bridge.provideSecret("thr_sec", "sec_use", SECRET_VALUE, "use");
    await bridge.provideSecret("thr_sec", "sec_login", SECRET_VALUE, "runtime_login");
    await bridge.provideSecret("thr_sec", "sec_file", SECRET_VALUE, "file");
    await bridge.declineSecret("thr_sec", "sec_use");
    await bridge.deleteSecret("thr_sec", "sec_file");
    expect(dispatched).toEqual([
      { kind: "provideSecret", threadId: "thr_sec", requestId: "sec_use", value: SECRET_VALUE, delivery: "use" },
      { kind: "provideSecret", threadId: "thr_sec", requestId: "sec_login", value: SECRET_VALUE, delivery: "runtime_login" },
      { kind: "provideSecret", threadId: "thr_sec", requestId: "sec_file", value: SECRET_VALUE, delivery: "file" },
      { kind: "declineSecret", threadId: "thr_sec", requestId: "sec_use" },
      { kind: "deleteSecret", threadId: "thr_sec", requestId: "sec_file" },
    ]);

    // The machine (or the desktop core) said no: the caller must see it, never a silent success.
    refuse = "Command rejected by daemon: expired";
    await expect(bridge.provideSecret("thr_sec", "sec_use", SECRET_VALUE, "use")).rejects.toThrow("expired");
    await expect(bridge.declineSecret("thr_sec", "sec_use")).rejects.toThrow("expired");
    expect(dispatched).toHaveLength(7);
    bridge.close();
  });
});
