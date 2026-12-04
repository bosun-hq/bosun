import { expect, open, test } from "nsh/test";

test("relationship rows show the cross-machine runtime and status, then open the verified transcript", async () => {
  const app = await open("./probe/RelationshipsProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:topbar >> text:Release");
  expect(app.shows("id:toggle-terminal")).toBe(false);
  await app.press("id:toggle-details");
  await app.waitFor("id:child:remote");
  expect(app.shows("id:details-machine >> text:Mac mini")).toBe(true);
  expect(app.shows("id:thread-relationships >> text:会话关系 · 1 个运行中")).toBe(true);
  expect(app.shows("id:child:remote >> text:远程子任务 · dev-vm · Codex")).toBe(true);
  expect(app.shows("id:child:remote >> text:运行中")).toBe(true);
  expect(app.shows("id:child:native >> text:子智能体 · Mac mini · Claude Code")).toBe(true);
  // The earlier sessions are one row with their count, opened in place.
  expect(app.shows("id:previous-agents >> text:之前的智能体")).toBe(true);
  expect(app.shows("id:previous-agents >> text:1")).toBe(true);
  expect(app.shows("id:previous-agent-list")).toBe(false);
  await app.press("id:previous-agents");
  await app.waitFor("id:previous-agent-list >> text:Codex");
  // No folder is recorded for this session: the start of its native id.
  expect(app.shows("id:previous-agent-list >> text:Mac mini · old")).toBe(true);
  expect(app.shows("id:thread-relationships >> text:之前的智能体 · Mac mini")).toBe(false);
  expect(app.shows("id:child:unavailable")).toBe(true);
  expect(app.shows("label:打开子会话：Missing transcript")).toBe(false);
  expect(app.shows("label:查看子任务卡片：Missing transcript")).toBe(true);

  await app.press("id:finish-remote");
  await app.waitFor("id:child:remote >> text:完成");
  expect(app.shows("id:thread-relationships >> text:会话关系 · 1 个运行中")).toBe(false);

  await app.press("id:open-child:remote");
  await app.waitFor("id:split-pane >> text:Remote transcript");
  expect(app.shows("id:split-composer")).toBe(false);
  expect(app.shows("id:topbar >> text:Release")).toBe(true);
});
