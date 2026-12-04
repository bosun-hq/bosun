// Rendering a message never reaches the network on its own (review of #115): Markdown and HTML
// images, SVG `<image href>`, links and message-supplied image handles all point at a loopback
// listener, which must see no request for them; a plain `TextView` beside them (the control) does
// fetch, so the listener is known to see what a renderer requests. An attachment from verified
// local bytes still shows.
//   bun testing/loopback.mjs     (from apps/client: starts the listener, runs this on the macOS host)
// Headless runs draw nothing and have no network: they skip.
import { expect, open, test } from "nsh/test";

test("message images, HTML and links make no request; verified attachments still render", async () => {
  const app = await open("./testing/NoFetchProbe.tsx", { platform: "macos", width: 800, height: 600, network: "live" });
  await app.waitFor("id:message");
  // Everywhere: Markdown images are inert chips, HTML is text, a forged handle shows no image.
  await app.waitFor("id:split-preview >> id:inert-image");
  expect(app.count("id:inert-image")).toBe(3);
  expect(app.texts()).toContain('<img src="http://127.0.0.1:47913/html.png">');
  expect(app.shows("id:forged:local")).toBe(false);
  // Only a real platform draws (and takes screenshots); headless engines have no network either.
  const real = await app.screenshot().then((png) => png.length > 0, () => false);
  if (!real) {
    console.log("skipped: needs the macOS host and the listener (bun testing/loopback.mjs)");
    return;
  }
  await app.waitFor("id:verified:local");
  await app.waitFor("id:seen", { timeout: 15_000 });
  const answer = app.texts().find((t) => t.startsWith("seen:"))!.slice(5);
  if (answer === "unreachable") throw new Error("the loopback listener is not running: use bun testing/loopback.mjs");
  const seen = JSON.parse(answer) as string[];
  // The control's image was fetched: the listener sees what a renderer requests.
  expect(seen).toContain("/control.png");
  for (const path of ["/md.png", "/html.png", "/svg.png", "/link.png", "/autolink.png", "/ref.png", "/forged.png", "/server-preview.png"]) expect(seen).not.toContain(path);
}, 60_000);
