import { expect, test } from "nsh/test";
import { projectThreadMeta, threadKey } from "@bosun/identity";
import { diffTokensMatch, fencedCodeBlocks, readDiffTokens, sourceHash } from "@bosun/protocol";
import { createFakeClientIdentity } from "./src/identity/fake";

test("client identity joins, syncs and signs on the NSH runtime", async () => {
  const { client, list, machine, fetch } = await createFakeClientIdentity();
  expect(client.checkpoint()).toEqual(list.checkpoint());
  expect(client.signCommand(machine.device, "test", { op: "approve" }).from).toBe(client.deviceId);
  client.pause();
  expect(client.status).toBe("list_behind");
  await client.syncDeviceList(fetch);
  expect(client.status).toBe("ready");
});

test("client signs and reads thread metadata on the NSH runtime", async () => {
  const { client, list, machine } = await createFakeClientIdentity();
  const { thread, grants } = threadKey({ list, writer: machine });
  await client.acceptGrant(grants.find(grant => grant.to === client.deviceId));
  const draft = { text: "草稿 🖋️", refs: [], attachments: [] };
  const field = `draft:${client.deviceId}` as const;
  const signed = client.signMeta(thread.thread, 0, { field, value: draft, hlc: { dev: client.deviceId, wall: 1, n: 0 } });
  expect(projectThreadMeta([signed], client.recordContext(thread.thread), 0, 1).newestDraft)
    .toEqual({ author: client.deviceId, value: draft, hlc: { dev: client.deviceId, wall: 1, n: 0 } });
});

test("highlight token source checks run without a DOM in QuickJS", () => {
  const markdown = ["<pre>", "```hidden", "</pre>", "", "- > ```ts", "  > valid", "  > ```"].join("\n");
  expect(fencedCodeBlocks(markdown)).toEqual([{ index: 0, label: "ts", text: "valid", closed: true }]);
  const patch = "--- test.ts\n+++ test.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const tokens = readDiffTokens({
    v: 0, t: "diff", hash: sourceHash(patch), engine: "test", theme: "test",
    base: { light: { fg: "#000000", bg: "#ffffff" }, dark: { fg: "#ffffff", bg: "#000000" } },
    styles: [["#000000", "#ffffff", 0]],
    files: [{
      name: "test.ts", lang: "ts", type: "change",
      hunks: [{ before: 0, old: [1, 1], new: [1, 1], rows: [["-", "a", [1, 0]], ["+", "b", [1, 0]]] }],
    }],
  });
  expect(tokens !== undefined && diffTokensMatch(tokens, patch)).toBe(true);
});
