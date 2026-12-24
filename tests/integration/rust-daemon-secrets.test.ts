// The web app's answers to an agent's request for a secret, against a real Rust daemon and a real relay.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, type SecretItem, WebLiveSession } from "../../packages/client-core/src/index.ts";
import { relayUrl } from "../../apps/bosund/src/testing/e2e.ts";
import { hasRustDaemon, twoMachines, until } from "./rust-daemon/harness.ts";
import { run } from "./rust-daemon/scripted-codex.ts";

const VALUE = "bosun-fixture-j7kC9nXq2";
const asked = { label: "Fixture credential", reason: "Call the fixture API", url: "https://example.test/keys", ttlSec: 1800 };

describe.skipIf(!hasRustDaemon)("secrets in the web app with a Rust daemon", () => {
  let machines: Awaited<ReturnType<typeof twoMachines>>;
  let web: WebLiveSession;

  beforeAll(async () => {
    machines = await twoMachines();
    machines.source.start();
  }, 40_000);

  beforeEach(async () => {
    const { fx, source } = machines;
    // The web app takes the place of the fixture's own client.
    fx.client.disconnect();
    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, fx.client.keys);
    web = new WebLiveSession({
      relayUrl: relayUrl(fx.relay.port!), accountId: fx.account, keyStore, localStore: new MemoryLocalStore(), allowInsecureLoopback: true,
    });
    await web.start();
    await web.waitForAuth(5_000);
    await until(() => {
      const machine = web.machines().find(m => m.id === source.device.device);
      return Boolean(machine?.online && machine.projects.length && machine.runtimes.some(r => r.id === "codex"));
    }, 15_000, "the machine");
  }, 40_000);

  afterEach(() => web?.close());
  afterAll(() => machines?.cleanup());

  /** Starts a Thread whose agent runs `steps`, and waits for its request. */
  async function request(...steps: Parameters<typeof run>) {
    const { source } = machines;
    const thread = await web.createThread({
      machineId: source.device.device, runtimeId: "codex", permissionMode: "full_access", projectId: await source.projectId(),
      workspaceMode: "worktree", text: run({ call: "request_secret", args: asked, as: "secret" }, ...steps),
    });
    const items = () => web.thread(thread)?.items ?? [];
    const card = () => items().find((i): i is SecretItem => i.kind === "secret");
    const said = () => items().flatMap(i => (i.kind === "assistant" ? [i.md] : [])).join("\n");
    await until(() => card()?.state === "waiting", 15_000, "the secret card");
    return { thread, card: () => card()!, said };
  }

  /** Every file of the machine and the relay that holds the value. */
  function filesWithValue() {
    const root = machines.fx.dir;
    return readdirSync(root, { recursive: true, encoding: "utf8" }).map(name => join(root, name))
      .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path).includes(VALUE));
  }

  test("a provided secret reaches the agent and nothing else", async () => {
    const { source, fx } = machines;
    const { thread, card, said } = await request({ digest: "$secret.path" }, { say: "read ${digest}" });
    // Bun writes the matchers into the object it checks, so it gets a copy.
    expect(structuredClone(card())).toMatchObject({
      requestId: expect.stringMatching(/^sec_/), bindDigest: expect.stringMatching(/^[\w-]{43}$/), ttlHours: 0.5,
      label: asked.label, reason: asked.reason, url: asked.url, consumer: null,
    });
    expect(web.attentionItems()).toMatchObject([{ threadId: thread, kind: "secret", itemId: card().id }]);

    // The request names no host, so this delivery was not offered. The refusal leaves the request open.
    await expect(web.provideSecret(thread, card().id, VALUE, "use")).rejects.toThrow();
    expect(card().state).toBe("waiting");

    await web.provideSecret(thread, card().id, VALUE, "file");
    await until(() => card().state === "saved", 5_000, "the saved card");
    expect(card().deliveredMode).toBe("file");
    expect(web.attentionItems()).toEqual([]);
    await until(() => said().includes("read "), 10_000, "the agent's answer");
    expect(said()).toContain(new Bun.CryptoHasher("sha256").update(VALUE).digest("hex"));

    const { result } = source.tools("request_secret").at(-1)!;
    expect(result).toEqual({ status: "provided", request: card().requestId, delivery: "file", path: expect.any(String) });
    expect(statSync(result.path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(result.path)).mode & 0o777).toBe(0o700);
    await expect(web.provideSecret(thread, card().id, VALUE, "file")).rejects.toThrow();

    expect(source.log()).not.toBe("");
    expect(filesWithValue()).toEqual([result.path]);
    expect(JSON.stringify(web.thread(thread))).not.toContain(VALUE);
    // The records themselves, read by another client.
    const { client } = fx;
    web.close();
    await client.connect();
    await client.fetchGrants();
    client.sub(thread);
    await client.waitFor(thread, r => r.kind === "secret_request" && r.status === "completed", "the saved record", 10_000);
    await client.waitFor(thread, r => r.kind === "run" && r.status === "completed", "the finished run", 10_000);
    expect(client.bodies(thread).some(r => r.kind === "tool_call")).toBe(true);
    expect(JSON.stringify([client.bodies(thread), [...client.results.values()]])).not.toContain(VALUE);
  }, 60_000);

  test("a declined secret tells the agent so", async () => {
    const { source } = machines;
    const { thread, card, said } = await request({ say: "refused: ${secret.error}" });
    await web.declineSecret(thread, card().id);
    await until(() => card().state === "declined", 5_000, "the declined card");
    await until(() => said().includes("refused: declined by user"), 10_000, "the agent's answer");
    expect(source.tools("request_secret").at(-1)!.result).toEqual({ error: "declined by user" });
    expect(web.attentionItems()).toEqual([]);
    await expect(web.provideSecret(thread, card().id, VALUE, "file")).rejects.toThrow();
  }, 40_000);
});
