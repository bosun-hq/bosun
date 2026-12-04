import { expect, test } from "bun:test";
import { sealBlob } from "@bosun/crypto";
import { addEntry, createDevice, deviceSigner, joinRequest, revokeEntry } from "@bosun/identity";
import { userMessageItemId } from "@bosun/protocol";
import { fixture, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";

async function attachmentFixture() {
  const objects = new Map<string, Uint8Array>();
  const f = await fixture({ signedRelay: true, blobs: {
    uploadUrl: "https://relay.example/v0/blobs/",
    objects: {
      async put(key, bytes) { objects.set(key, bytes.slice()); },
      async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://objects.example/${key}`; },
    },
  } });
  async function issue(operation: string, fields: Record<string, unknown>) {
    const id = crypto.randomUUID();
    f.client.ws!.send(JSON.stringify({ v: 0, t: operation, id, ...fields }));
    await until(() => f.client.inbox.some(reply => reply.id === id));
    return f.client.inbox.find(reply => reply.id === id)!;
  }
  async function upload() {
    const { reference, ciphertext } = sealBlob(new TextEncoder().encode("verified attachment fixture"));
    const ticket = await issue("blob_put", { blob: reference.blob, bytes: ciphertext.length });
    const response = await fetch(`http://127.0.0.1:${f.relay.port}/v0/blobs/${reference.blob}`, {
      method: "PUT", headers: { Authorization: `Bosun-Ticket ${ticket.ticket}` }, body: new Uint8Array(ciphertext),
    });
    expect(response.status).toBe(201);
    expect(await issue("blob_commit", { blob: reference.blob })).toMatchObject({ t: "blob_committed" });
    return { id: "fixture", name: "note.txt", mime: "text/plain", ...reference };
  }
  const fakeFetch = (gate: (count: number) => Promise<void>) => {
    let count = 0;
    return (async (input: string | URL | Request) => {
      await gate(++count);
      const key = new URL(input instanceof Request ? input.url : input).pathname.slice(1);
      const bytes = objects.get(key);
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
    }) as typeof fetch;
  };
  return { f, upload, fakeFetch };
}

test("a cancelled attachment download releases the queue for the next message", async () => {
  const { f, upload, fakeFetch } = await attachmentFixture();
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    const attachment = await upload();
    await f.bosund({ blobFetch: fakeFetch(async count => {
      if (count === 2) {
        blocked.resolve();
        await resume.promise;
      }
    }) });
    const thread = await f.createThread();
    const first = f.client.call({ op: "send", thread, text: "cancel this", delivery: "queue", attachments: [attachment] });
    const accepted = await first;
    expect(accepted).toMatchObject({ outcome: "accepted", disposition: "queued" });
    await blocked.promise;
    const second = await f.client.call({ op: "send", thread, text: "keep this", delivery: "queue" });
    expect(await f.client.call({ op: "queue_edit", thread, queuedItem: accepted.item, cancel: true })).toMatchObject({ outcome: "accepted" });
    resume.resolve();
    await f.client.waitFor(thread, b => b.item === second.item && b.status === "completed", "the next queued message");
    expect(f.client.latest(thread, b => b.item === accepted.item)?.status).toBe("cancelled");
    expect(f.adapters.flatMap(adapter => adapter.starts)).not.toContain(accepted.item!);
  } finally {
    resume.resolve();
    await f.cleanup();
  }
});

test("an attachment gets its queue position after a task result written during verification", async () => {
  const { f, upload, fakeFetch } = await attachmentFixture();
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    const attachment = await upload();
    const { bosund, store } = await f.bosund({ blobFetch: fakeFetch(async () => {
      blocked.resolve();
      await resume.promise;
    }) });
    const thread = await f.createThread();
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" }))
      .toMatchObject({ outcome: "accepted", disposition: "dispatched" });

    const pending = f.client.call({ op: "send", thread, text: "queued attachment", delivery: "queue", attachments: [attachment] });
    await blocked.promise;
    const taskItem = "msg_task_result_fixture";
    expect(bosund.threads.get(thread)!.queueTaskResult({
      item: taskItem, from: f.peer.device, origin: "agent", text: "task result",
    }, f.adapters[0]!.runtimeGen, "tsk_fixture.a1", () => true)).toBe(true);
    resume.resolve();

    const queued = await pending;
    expect(queued).toMatchObject({ outcome: "accepted", disposition: "queued" });
    expect(store.item(thread, taskItem)?.data.queue).toEqual({ position: 1 });
    expect(store.item(thread, String(queued.item))?.data.queue).toEqual({ position: 2 });
  } finally {
    resume.resolve();
    await f.cleanup();
  }
});

test("a command sender revoked during attachment verification leaves no message or run", async () => {
  const { f, upload, fakeFetch } = await attachmentFixture();
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const sender = createDevice("client");
  let client: TestClient | undefined;
  try {
    const attachment = await upload();
    const add = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(sender, f.account), Date.now());
    f.client.list.append(add);
    await f.client.publish(add);
    const { store, identity } = await f.bosund({ blobFetch: fakeFetch(async () => {
      blocked.resolve();
      await resume.promise;
    }) });
    const thread = await f.createThread();
    client = new TestClient(sender, () => f.relay.port!, f.machine, f.client.list, true);
    await client.connect();
    const command = await client.command({ op: "send", thread, text: "stale authorization", delivery: "new", attachments: [attachment] });
    await blocked.promise;
    const revoke = revokeEntry(f.client.list, deviceSigner(f.client.keys), sender.device, Date.now());
    f.client.list.append(revoke);
    await f.client.publish(revoke);
    await until(() => !identity.list.isActive(sender.device));
    resume.resolve();
    await until(() => store.ledger(sender.device, command)?.outcome === "dropped");
    expect(store.item(thread, userMessageItemId({ from: sender.device, to: f.machine.device, id: command }))).toBeFalsy();
    expect(f.adapters).toHaveLength(0);
  } finally {
    resume.resolve();
    client?.disconnect();
    await f.cleanup();
  }
});
