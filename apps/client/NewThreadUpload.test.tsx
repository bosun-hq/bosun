import { expect, open, test, type App } from "nsh/test";

const draft = "整理附件";
const input = "id:new-thread-input";
const waiting = "id:new-thread-send-waiting";

for (const phone of [false, true]) {
  const platform = phone ? "ios" : "macos";
  const send = phone ? "id:send" : "id:start-project-thread";
  const start = async () => {
    const app = await open("./testing/NewThreadUploadApp.tsx", {
      platform, width: phone ? 390 : 1440, height: phone ? 844 : 900, clock: {},
      modules: { "bosun/attachment-export": {
        "attachmentExport.readPastedFile": () => ({ bytes: new Uint8Array([65]), mime: "text/plain", size: 1 }),
      } },
    });
    await app.waitFor("id:new-thread");
    await app.press("id:new-thread");
    if (phone) {
      await app.waitFor(input);
      await app.press(app.shows("id:new-thread-project") ? "id:new-thread-project" : "id:new-thread-pick");
    }
    await app.waitFor("id:project:mac-mini/prj_pay-gateway");
    await app.press("id:project:mac-mini/prj_pay-gateway");
    await app.waitFor(input);
    await app.type(input, draft);
    return app;
  };
  const hold = async (app: App) => {
    await app.keyboard.press("f5");
    await app.press(send);
    await app.waitFor(waiting);
  };
  const switchProject = async (app: App, id: string) => {
    await app.press(phone ? "id:new-thread-project" : "id:location-pill");
    await app.waitFor(`id:project:${id}`);
    await app.press(`id:project:${id}`);
  };
  const retained = async (app: App, file = "original") => {
    await app.waitFor(waiting, { state: "gone" });
    await app.keyboard.press("f8");
    await app.waitFor(`text:files:${file}/encrypted`);
    expect(app.texts()).toContain("sent:0:");
    expect(app.value(input)).toBe(draft);
    expect(app.enabled(send)).toBe(true);
  };

  test(`${platform} signing out during upload never authorizes the runtime fallback`, async () => {
    const app = await start();
    await hold(app);
    await app.keyboard.press("f6");
    await retained(app);
    await app.press(send);
    await app.waitUntil(() => app.texts().some(t => t.startsWith("sent:1:")));
    expect(app.texts().find(t => t.startsWith("sent:1:"))).toContain('"runtime":"codex"');
  });

  test(`${platform} project changes revoke the pending send even on returning to the original project`, async () => {
    const app = await start();
    await hold(app);
    await switchProject(app, "mac-mini/prj_bosun");
    await switchProject(app, "mac-mini/prj_pay-gateway");
    await retained(app);
  });

  test(`${platform} the same project ID and model on another machine cannot inherit a send`, async () => {
    const app = await start();
    const choose = async (machine: string) => {
      await app.press(phone ? "id:new-thread-project" : "id:location-pill");
      const member = `id:member:${machine}/prj_berth`;
      await app.waitFor("id:project:remote:github.com/acme/app");
      if (!app.shows(member)) await app.press("id:project:remote:github.com/acme/app");
      await app.press(member);
    };
    await choose("mac-mini");
    await hold(app);
    await choose("dev-vm");
    await retained(app);
  });

  test(`${platform} a different model and a replacement file each require a new send`, async () => {
    const app = await start();
    await hold(app);
    await app.press(phone ? "id:runtime-chip" : "id:runtime-pill");
    await app.waitFor("id:model-option:claude-sonnet-5-5");
    await app.press("id:model-option:claude-sonnet-5-5");
    if (phone) await app.back();
    else await app.keyboard.press("escape");
    await app.waitFor(waiting, { state: "gone" });
    await app.press(send);
    await app.waitFor(waiting);
    await app.keyboard.press("f7");
    await retained(app, "replacement");
  });

  test(`${platform} a workspace or configuration change cancels the upload hold`, async () => {
    const app = await start();
    await hold(app);
    if (phone) {
      await app.press("id:new-thread-mode");
      await app.press("id:choice:read_only");
    } else {
      await app.press("id:runtime-pill");
      await app.keyboard.press("right");
      await app.keyboard.press("escape");
    }
    await app.waitFor(waiting, { state: "gone" });
    await app.press(send);
    await app.waitFor(waiting);
    if (phone) {
      await app.press("id:new-thread-workspace");
      await app.press("id:choice:worktree");
    } else await app.press("id:new-thread-workspace:worktree");
    await retained(app);
  });

  test(`${platform} progress updates keep the original submission and send exactly once`, async () => {
    const app = await start();
    await hold(app);
    await app.keyboard.press("f9");
    expect(app.shows(waiting)).toBe(true);
    await app.keyboard.press("f8");
    await app.waitUntil(() => app.texts().some(t => t.startsWith("sent:1:")));
    const sent = app.texts().find(t => t.startsWith("sent:1:"))!;
    expect(JSON.parse(sent.slice("sent:1:".length))).toMatchObject({
      machineId: "mac-mini", projectId: "prj_pay-gateway", runtime: "claude",
      model: "claude-opus-5-5", effort: "medium", text: draft, files: ["original"],
    });
  });

  test(`${platform} a pending paste blocks send and cannot follow a project switch`, async () => {
    const app = await start();
    await hold(app);
    await app.paste(input, { uris: ["file:///tmp/extra.txt"] });
    await app.waitFor(waiting, { state: "gone" });
    expect(app.enabled(send)).toBe(false);
    await app.keyboard.press("f8");
    if (!phone) await app.keyboard.press("mod+enter");
    expect(app.texts()).toContain("sent:0:");
    await switchProject(app, "mac-mini/prj_bosun");
    await app.keyboard.press("f10");
    await app.waitUntil(() => app.enabled(send));
    expect(app.texts()).toContain("files:original/encrypted");
    expect(app.texts()).toContain("sent:0:");
    expect(app.value(input)).toBe(draft);
  });

  if (phone) test("leaving the new-thread page cancels its paste and a reopened draft accepts fresh files", async () => {
    const app = await start();
    await app.paste(input, { uris: ["file:///tmp/old.txt"] });
    expect(app.enabled(send)).toBe(false);
    await app.press("id:mobile-back");
    await app.waitFor("id:new-thread");
    await app.keyboard.press("f10");
    await app.press("id:new-thread");
    await app.waitFor(input);
    expect(app.texts()).toContain("files:");
    expect(app.value(input)).toBe(draft);
    expect(app.enabled(send)).toBe(true);
    await app.paste(input, { uris: ["file:///tmp/fresh.txt"] });
    await app.keyboard.press("f10");
    await app.waitFor("text:fresh.txt");
    expect(app.texts()).not.toContain("old.txt");
  });
}
