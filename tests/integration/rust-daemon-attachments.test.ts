// Pictures that an agent makes while the account's storage does not take them, with a real Rust daemon and the
// real account service. Build the daemon first with `cargo build` in crates/bosund.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import type { BlobReference } from "@bosun/crypto";
import { fromB64u, type RecordBody } from "@bosun/protocol";
import type { TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { relayUrl } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, RUST_BOSUND, until } from "./rust-daemon/account-harness.ts";

let daemon: Daemon;
afterEach(async () => { await daemon?.cleanup(); });

type Picture = BlobReference & { id: string; writerLocal?: boolean };

/** A PNG of noise, large enough for several frames. */
function png(width = 260, height = 200): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    crc.writeUInt32BE(Bun.hash.crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  const rows = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000)));
  const pixels = Buffer.concat(Array.from({ length: height }, (_, y) => {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 1; x < row.length; x++) row[x] = rows[(y * 131 + x * 7) % rows.length]!;
    return row;
  }));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const isPicture = (body: RecordBody) => body.kind === "tool_call" && body.status === "completed" && Array.isArray(body.data.attachments);
const pictures = (client: TestClient, thread: string) =>
  client.items(thread).filter(isPicture).flatMap(body => (body.data.attachments as Picture[]).map(file => ({ item: body.item, file })));

async function generate(client: TestClient, thread: string, bytes: Uint8Array) {
  await daemon.send(client, thread, `IMAGE ${Buffer.from(bytes).toString("base64")}`);
  await client.waitFor(thread, isPicture, "picture", 20_000);
  return pictures(client, thread)[0]!;
}

/** What the machine answers when a device asks it for a file of a message. */
async function fromMachine(client: TestClient, thread: string, path: string, epoch = client.cursors.get(thread)!.epoch) {
  const id = `cmd_${crypto.randomUUID()}`;
  const result = await client.call({ op: "fs.readAttachment", thread, epoch, path }, { id, resultTimeoutMs: 15_000 });
  const frames = (client.replies.get(id) ?? []).map(reply => reply.body).filter(body => body.op === "result_frame");
  return { result, bytes: Buffer.concat(frames.sort((a, b) => Number(a.seq) - Number(b.seq)).map(frame => fromB64u(String(frame.data)))) };
}

/** What a device gets from the storage of the account. */
async function fromStorage(client: TestClient, thread: string, { size, blob, fileKey }: BlobReference, threadDelete = true) {
  const socket = client.ws!;
  const transfer = new BlobTransfer(relayUrl(daemon.fx.relay.port!), message => { socket.send(JSON.stringify({ ...message, ...(threadDelete && { thread }) })); return true; }, fetch, { allowInsecureLoopback: true });
  const receive = (event: MessageEvent) => transfer.receive(JSON.parse(String(event.data)));
  socket.addEventListener("message", receive);
  try { return await transfer.download({ size, blob, fileKey }); }
  finally { socket.removeEventListener("message", receive); }
}

const unsent = () => {
  using db = new Database(join(daemon.home, "eventlog.sqlite"));
  db.run("PRAGMA busy_timeout = 2000");
  return db.query<{ n: number }, []>("SELECT count(*) AS n FROM unsent_blobs").get()!.n;
};
const announced = (client: TestClient, thread: string, blob: string) =>
  (client.frames.get(thread) ?? []).filter(frame => frame.kind === "attachment_ready" && frame.blob === blob).length;

async function reconnect(client: TestClient) {
  client.disconnect();
  await client.connect();
}

/** The thread as the account knows it. A thread from before the sign-in has a copy there. */
async function threadOf(kind: "after" | "before"): Promise<{ thread: string; local: TestClient; original: string }> {
  const { client } = daemon.fx;
  if (kind === "after") {
    const thread = await daemon.createThread(client);
    const local = await daemon.openDirect();
    await until(() => local.keyrings.has(thread), 5000, "the key on this machine");
    local.sub(thread);
    return { thread, local, original: thread };
  }
  const local = await daemon.openLocal();
  const original = await daemon.createThread(local);
  await daemon.pair();
  let thread: string | undefined;
  await until(() => (thread = [...client.keyrings.keys()].find(id => id.startsWith("thr_") && id !== original)) !== undefined, 15_000, "key of the copy");
  client.sub(thread!);
  await client.waitFor(thread!, body => body.kind === "thread", "header of the copy", 15_000);
  return { thread: thread!, local, original };
}

describe.skipIf(!hasRustDaemon)("pictures of a Rust daemon", () => {
  for (const kind of ["before", "after"] as const) for (const outage of ["not configured", "offline"] as const) for (const threadDelete of [true, false]) {
    test(`a thread from ${kind} the sign-in, storage ${outage}, deletion ${threadDelete ? "on" : "off"}: shown on its machine, then everywhere`, async () => {
      daemon = await Daemon.create({ paired: kind === "after", storage: true, unconfigured: outage === "not configured", threadDelete });
      const { client } = daemon.fx;
      const { objects, state } = daemon.storage!;
      state.down = outage === "offline";
      daemon.start();
      const { thread, local, original } = await threadOf(kind);
      const bytes = png();
      const { item, file } = await generate(client, thread, bytes);
      const path = `${item}/${file.id}`;
      expect(file.size).toBe(bytes.length);
      await local.waitFor(original, isPicture, "the picture on this machine", 10_000);

      // The storage has nothing. The machine itself does, for its own app and for the other device.
      expect(objects.size).toBe(0);
      await expect(fromStorage(client, thread, file, threadDelete)).rejects.toThrow();
      for (const [device, id] of [[local, original], [client, thread]] as const) {
        const answer = await fromMachine(device, id, path);
        expect(answer.result).toMatchObject({ outcome: "accepted", thread: id });
        expect(answer.bytes.equals(bytes)).toBe(true);
      }
      if (kind === "before") {
        // The desktop app shows the copy after the sign-in, and asks for it on the socket of its own machine.
        const direct = await daemon.openDirect();
        const answer = await fromMachine(direct, thread, path, client.cursors.get(thread)!.epoch);
        expect(answer.result).toMatchObject({ outcome: "accepted", thread });
        expect(answer.bytes.equals(bytes)).toBe(true);
        direct.disconnect();
      }
      expect(unsent()).toBe(1);
      expect(announced(client, thread, file.blob)).toBe(0);

      // Closed and opened again while the storage is still away.
      await daemon.stop("SIGKILL");
      const tries = () => daemon.log().split("a file did not reach the account yet").length;
      const before = tries();
      daemon.start();
      await until(() => tries() > before, 20_000, "another try");
      expect(unsent()).toBe(1);

      if (outage === "offline") {
        state.down = false;
        // Somebody presses "try again" on the other device, more than once, also while the file is on its way.
        for (let n = 0; n < 4; n++) expect((await fromMachine(client, thread, path)).bytes.equals(bytes)).toBe(true);
      } else {
        await daemon.configureStorage();
        await reconnect(client);
      }
      await until(() => unsent() === 0, 20_000, "the upload");
      expect(Buffer.from(await fromStorage(client, thread, file, threadDelete)).equals(bytes)).toBe(true);
      if (outage === "offline") await until(() => announced(client, thread, file.blob) === 1, 5000, "the notice");
      const { writes } = state;
      expect(writes).toBe(1);

      // Asking again and starting again sends nothing twice, and there is still one picture.
      for (let n = 0; n < 3; n++) await fromMachine(client, thread, path);
      await daemon.stop();
      daemon.start();
      await client.waitFor(thread, isPicture, "picture", 5000);
      expect((await fromMachine(client, thread, path)).bytes.equals(bytes)).toBe(true);
      await until(() => unsent() === 0, 10_000, "nothing waits");
      expect(state.writes).toBe(writes);
      expect(pictures(client, thread)).toHaveLength(1);
      expect(daemon.prompts()).toHaveLength(1);
      // Both connections of the first device get the answers to either.
      expect(client.alerts.filter(alert => alert !== "result:invalid")).toEqual([]);
    }, 90_000);
  }

  for (const kind of ["before", "after"] as const) for (const threadDelete of [true, false]) {
    test(`a storage that works gets the picture of a thread from ${kind} the sign-in at once, deletion ${threadDelete ? "on" : "off"}`, async () => {
      daemon = await Daemon.create({ paired: kind === "after", storage: true, threadDelete });
      const { client } = daemon.fx;
      daemon.start();
      const { thread } = await threadOf(kind);
      const bytes = png();
      const { file } = await generate(client, thread, bytes);
      expect(file.writerLocal).toBeUndefined();
      await until(() => unsent() === 0, 10_000, "the upload");
      expect(Buffer.from(await fromStorage(client, thread, file, threadDelete)).equals(bytes)).toBe(true);
      expect(daemon.storage!.state.writes).toBe(1);
    }, 60_000);
  }

  test("a file that cannot be read on its machine keeps waiting, and is sent once it can", async () => {
    daemon = await Daemon.create({ storage: true });
    const { client } = daemon.fx;
    daemon.storage!.state.down = true;
    daemon.start();
    const thread = await daemon.createThread(client);
    const bytes = png();
    const { item, file } = await generate(client, thread, bytes);
    await until(() => daemon.log().includes("a file did not reach the account yet"), 10_000, "the first try");
    const kept = join(daemon.home, "blobs", `${file.blob}.enc`);
    renameSync(kept, `${kept}.away`);
    mkdirSync(kept);
    daemon.storage!.state.down = false;
    const answer = await fromMachine(client, thread, `${item}/${file.id}`);
    expect(answer.result).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    await until(() => daemon.log().includes("io_error"), 20_000, "the refused read");
    expect(unsent()).toBe(1);
    rmdirSync(kept);
    renameSync(`${kept}.away`, kept);
    await fromMachine(client, thread, `${item}/${file.id}`);
    await until(() => unsent() === 0, 20_000, "the upload");
    expect(Buffer.from(await fromStorage(client, thread, file)).equals(bytes)).toBe(true);
  }, 90_000);

  for (const kind of ["before", "after"] as const) {
    test(`an artifact of a thread from ${kind} the sign-in opens on every device, also one that never reached the storage`, async () => {
      daemon = await Daemon.create({ paired: kind === "after", storage: true });
      const { client } = daemon.fx;
      daemon.start();
      const { thread, original } = await threadOf(kind);
      const page = "<!doctype html><h1>潮汐手记</h1>";
      writeFileSync(join(daemon.project, "page.html"), page);
      const cli = Bun.spawn([RUST_BOSUND, "artifact", "push", "page.html"],
        { cwd: daemon.project, env: { ...daemon.env(), BOSUN_THREAD_ID: original }, stdout: "pipe", stderr: "pipe" });
      expect(await new Response(cli.stderr).text()).toBe("");
      const { item, data } = await client.waitFor(thread, body => body.kind === "artifact", "the artifact", 15_000);
      const file = { size: data.bytes, blob: data.blob, fileKey: data.fileKey } as BlobReference;
      await until(() => unsent() === 0, 10_000, "the upload");
      const text = async () => Buffer.from(await fromStorage(client, thread, file)).toString();
      expect(await text()).toBe(page);

      // The machine that made it can hand it out as well.
      const answer = await fromMachine(client, thread, `${item}/${item}`);
      expect(answer.result).toMatchObject({ outcome: "accepted" });
      expect(answer.bytes.toString()).toBe(page);
      expect((await fromMachine(client, thread, `${item}/art_other`)).result).toMatchObject({ outcome: "rejected", reason: "not_found" });
      expect(daemon.storage!.state.writes).toBe(1);
      if (kind === "after") return;

      // An earlier version forgot it instead of sending it. It is sent at the next start, whatever kind it has.
      daemon.storage!.state.down = true;
      writeFileSync(join(daemon.project, "notes.md"), "# 批注\n");
      const again = Bun.spawn([RUST_BOSUND, "artifact", "push", "notes.md", "--id", item],
        { cwd: daemon.project, env: { ...daemon.env(), BOSUN_THREAD_ID: original }, stdout: "pipe", stderr: "pipe" });
      expect(await new Response(again.stderr).text()).toBe("");
      const second = await client.waitFor(thread, body => body.kind === "artifact" && body.data.version === 2, "the second version", 15_000);
      await daemon.stop();
      {
        using db = new Database(join(daemon.home, "eventlog.sqlite"));
        expect(db.run("DELETE FROM unsent_blobs").changes).toBe(1);
      }
      daemon.storage!.state.down = false;
      daemon.start();
      const { bytes: size, blob, fileKey } = second.data;
      await until(() => daemon.storage!.state.writes === 2, 20_000, "the upload after the start");
      await until(() => unsent() === 0, 10_000, "nothing waits");
      expect(Buffer.from(await fromStorage(client, thread, { size, blob, fileKey } as BlobReference)).toString()).toBe("# 批注\n");
      expect((await fromMachine(client, thread, `${item}/${item}`)).bytes.toString()).toBe("# 批注\n");
    }, 90_000);
  }

  test("only the files of a message can be asked for", async () => {
    daemon = await Daemon.create({ storage: true });
    const { client } = daemon.fx;
    daemon.start();
    const [thread, other] = [await daemon.createThread(client), await daemon.createThread(client)];
    const { item, file } = await generate(client, thread, png());
    const reason = async (...args: [string, string, number?]) => {
      const { result, bytes } = await fromMachine(client, ...args);
      expect(bytes.length).toBe(0);
      return result.outcome === "rejected" ? result.reason : "accepted";
    };
    const path = `${item}/${file.id}`;
    expect(await reason(other, path)).toBe("not_found");
    expect(await reason(thread, `${item}/att_other`)).toBe("not_found");
    expect(await reason(thread, `itm_other/${file.id}`)).toBe("not_found");
    expect(await reason(thread, path, 7)).toBe("not_found");
    expect(await reason(thread, "README.md")).toBe("invalid_path");
    expect(await reason(thread, `../${file.blob}`)).toBe("invalid_path");
    expect(await reason(thread, `/etc/passwd`)).toBe("invalid_path");
    expect(await reason(thread, `${item}/${file.blob}`)).toBe("not_found");
  }, 60_000);
});
