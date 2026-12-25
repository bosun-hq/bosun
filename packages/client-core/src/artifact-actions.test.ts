import { afterEach, expect, test } from "bun:test";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";

afterEach(closeSessions);

test("in the browser a page's message goes to the thread's machine, and shows which artifact it came from", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({});
  await until(() => session.machines().some(m => m.online));
  h.publish({ item: "itm_u", kind: "user_message", run: "run_1", ts: 5, status: "completed", data: { text: "选 A", origin: "user", delivery: "new", via: { kind: "artifact", artifact: "art_vote", version: 3 } } });
  await until(() => session.thread(h.thread)!.items.length === 1);
  expect(session.thread(h.thread)!.items[0]).toMatchObject({ kind: "user", md: "选 A", via: { artifact: "art_vote", version: 3 } });

  const sent: Wire[] = [];
  let reply: Wire = { outcome: "rejected", reason: "artifact_deleted" };
  h.onCommand(envelope => {
    const { ckpt: _, ...body } = h.openBody(envelope);
    if (!String(body.op).startsWith("artifact_")) return;
    sent.push(body);
    h.reply(envelope, reply);
  });
  const ask = () => session.replyArtifact(h.thread, { artifact: "art_vote", version: 3, text: "选 A" });
  await expect(ask()).rejects.toMatchObject({ code: "artifact_deleted" });
  reply = { outcome: "accepted", disposition: "dispatched", thread: h.thread };
  expect(await ask()).toEqual({ disposition: "dispatched" });
  reply = { outcome: "accepted", disposition: "applied", thread: h.thread };
  await session.deleteArtifact(h.thread, "art_vote");
  expect(sent.slice(1)).toEqual([
    { op: "artifact_reply", thread: h.thread, artifact: "art_vote", version: 3, text: "选 A", origin: "user" },
    { op: "artifact_delete", thread: h.thread, artifact: "art_vote", origin: "user" },
  ]);
});
