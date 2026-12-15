// Exercise the actual native paste events in addition to the helper's byte-boundary tests.
import { expect, open, test } from "nsh/test";
import { PASTE_TEXT_LIMIT } from "./src/data/composer-paste";

test("mixed clipboard formats consume one matching URL and preserve a failed folder name", async () => {
  const grants: string[] = [];
  const folder = "file:///tmp/Project%20folder/";
  const other = "file:///second/callback-checklist.png";
  const app = await open("./DemoApp.tsx", {
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: { "bosun/attachment-export": {
      "attachmentExport.readPastedFile": (url: string) => {
        grants.push(url);
        throw new Error("unreadable");
      },
    } },
  });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-media");
  await app.waitFor("id:composer");
  await app.paste("id:composer", {
    files: ["./testing/fixtures/callback-checklist.png"],
    uris: ["file:///first/callback-checklist.png", other, folder],
  });
  await app.waitFor("text:Project folder");
  expect(grants).toEqual([other, folder]);
  expect(app.texts().filter(t => t === "callback-checklist.png").length).toBe(2);
  app.dispose();
});

test("a paste that would overflow an existing draft keeps its previous text and attaches the input", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-media");
  await app.waitFor("id:composer");
  await app.paste("id:composer", { text: "原稿" });
  await app.paste("id:composer", { text: "a".repeat(256 * 1024 - 1) });
  await app.waitFor("id:pasted-text-notice");
  expect(app.value("id:composer")).toBe("原稿");
  app.dispose();
});

for (const home of [true, false]) {
  test(`${home ? "new thread" : "thread"} accepts Finder URLs and keeps oversized text out of the draft`, async () => {
    const uri = "file:///tmp/Bosun%20notes.txt";
    const grants: string[] = [];
    const app = await open(home ? "./testing/NewThreadPaletteApp.tsx" : "./DemoApp.tsx", {
      platform: "macos", width: 1440, height: 900, clock: {},
      modules: { "bosun/attachment-export": {
        "attachmentExport.readPastedFile": (url: string) => {
          grants.push(url);
          return { bytes: new Uint8Array([65, 66]), mime: "text/plain", size: 2 };
        },
      } },
    });
    if (home) {
      await app.waitFor("id:new-thread");
      await app.press("id:new-thread");
      await app.waitFor("id:project-picker");
      await app.keyboard.press("mod+1");
    } else {
      await app.waitFor("id:timeline");
      await app.press("id:thread:t-media");
    }
    const input = home ? "id:new-thread-input" : "id:composer";
    await app.waitFor(input);
    await app.paste(input, { text: "原稿" });
    await app.paste(input, { text: "x".repeat(PASTE_TEXT_LIMIT + 1) });
    await app.waitFor("id:pasted-text-notice");
    expect(app.value(input) === "原稿").toBe(true);
    const name = app.texts().find(text => /^pasted-text-\d{8}-\d{6}\.txt$/.test(text));
    expect(!!name).toBe(true);
    await app.press(`label:移除 ${name}`);
    await app.waitFor("id:pasted-text-notice", { state: "gone" });
    await app.paste(input, { text: "Bosun notes.txt", uris: [uri] });
    await app.waitFor("text:Bosun notes.txt");
    expect(grants).toEqual([uri]);
    expect(app.value(input)).toBe("原稿");
    await app.paste(input, { files: ["./testing/fixtures/callback-checklist.png"] });
    await app.waitFor("text:callback-checklist.png");
    expect(app.value(input)).toBe("原稿");
    app.dispose();
  });

  test(`${home ? "new thread" : "thread"} code composer preserves literal double hyphens and straight quotes`, async () => {
    const app = await open(home ? "./testing/NewThreadPaletteApp.tsx" : "./DemoApp.tsx", {
      platform: "macos", width: 1440, height: 900, clock: {},
    });
    if (home) {
      await app.waitFor("id:new-thread");
      await app.press("id:new-thread");
      await app.waitFor("id:project-picker");
      await app.keyboard.press("mod+1");
    } else {
      await app.waitFor("id:timeline");
      await app.press("id:thread:t-media");
    }
    const input = home ? "id:new-thread-input" : "id:composer";
    await app.waitFor(input);
    const literal = `git rev-parse --show-toplevel && printf '%s' "ok"`;
    await app.type(input, literal);
    expect(app.value(input)).toBe(literal);
    app.dispose();
  });
}
