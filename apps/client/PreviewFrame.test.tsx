// The interactive preview body (#249): the pane opens one session when it shows and closes it when it
// goes, the lease ends, or the connection drops. The WebView itself is not exercised here.
import { expect, open, test } from "nsh/test";

const start = async () => {
  const app = await open("./testing/PreviewFrameApp.tsx", { platform: "macos", width: 500, height: 600, clock: {} });
  await app.waitFor("text:opens=1 lease=0 host=0");
  return app;
};

test("showing the pane opens exactly one session", async () => {
  const app = await start();
  expect(app.shows("id:preview-ended")).toBe(false);
  // The page may call window.nsh: the host listens to nothing and keeps the web view private.
  await app.waitFor("text:src=true incognito=true message=true js=true download=true");
});

test("hiding the pane closes the lease and the host once", async () => {
  const app = await start();
  await app.press("id:hide");
  await app.waitFor("text:opens=1 lease=1 host=1");
});

test("the lease ending closes the session and says so", async () => {
  const app = await start();
  await app.press("id:end-lease");
  await app.waitFor("id:preview-ended");
  await app.waitFor("text:opens=1 lease=1 host=1");
});

test("a lost connection closes the session", async () => {
  const app = await start();
  await app.press("id:disconnect");
  await app.waitFor("id:preview-ended");
  await app.waitFor("text:opens=1 lease=1 host=1");
});

test("a refused lease shows the failure and leaves nothing open", async () => {
  const app = await open("./testing/PreviewFrameApp.tsx", { platform: "macos", width: 500, height: 600, clock: {} });
  await app.waitFor("text:opens=1 lease=0 host=0");
  await app.press("id:hide");
  await app.press("id:fail");
  await app.press("id:show");
  await app.waitFor("id:preview-ended");
});

const ports = async () => {
  const app = await open("./testing/InteractivePortsApp.tsx", { platform: "macos", width: 500, height: 600, clock: {} });
  await app.waitFor("id:server-test-thread-ready");
  await app.waitFor("id:open-server:5173");
  return app;
};

test("without an interactive port the server row opens the text snapshot, titled with the address the row shows", async () => {
  const app = await ports();
  await app.press("id:open-server:5173");
  await app.waitFor("text:tab=snapshot");
  await app.waitFor("text:title=localhost:5173");
});

test("a Linux writer's server row has 停止: drawn on hover or keyboard focus, asked for first, then sent", async () => {
  const app = await ports();
  // The Mac writer cannot stop a server: no icon at all.
  expect(app.count("id:stop-server:5173")).toBe(0);
  await app.press("id:linux");
  await app.waitFor("id:stop-server:5173");
  const drawn = () => app.viewStyle("id:stop-slot:5173")?.effectiveOpacity;
  await app.hover("id:linux");
  expect(drawn()).toBe(0);
  await app.hover("id:server:5173");
  expect(drawn()).toBe(1);
  // A cancelled dialog stops nothing; the dialog names the address the row shows.
  let dialog: { title?: string | null; message?: string | null } = {};
  app.onDialog((shown) => { dialog = shown; return "取消"; });
  await app.press("id:stop-server:5173");
  expect(dialog.title).toBe("停止开发服务器？");
  expect(dialog.message ?? "").toContain("localhost:5173");
  await app.wait(100);
  expect(app.shows("text:stops=0")).toBe(true);
  app.onDialog(() => "停止");
  await app.press("id:stop-server:5173");
  await app.waitFor("text:stops=1");
  // The keyboard reaches the icon with the pointer away: the icon is drawn while it has the focus, and 打开 is next.
  await app.hover("id:linux");
  expect(drawn()).toBe(0);
  for (let tabs = 0; tabs < 60 && drawn() !== 1; tabs++) await app.keyboard.press("tab");
  expect(drawn()).toBe(1);
  await app.keyboard.press("tab");
  expect(drawn()).toBe(0);
  await app.keyboard.press("enter");
  await app.waitFor("text:tab=snapshot");
});

test("with an interactive port the server row opens an interactive tab", async () => {
  const app = await ports();
  await app.press("id:interactive-on");
  await app.press("id:open-server:5173");
  await app.waitFor("text:tab=interactive");
});

test("a writer that does not advertise previews keeps the text snapshot", async () => {
  const app = await ports();
  await app.press("id:interactive-on");
  await app.press("id:unsupported");
  await app.press("id:open-server:5173");
  await app.waitFor("text:tab=snapshot");
});

test("a tab that closes while the session is opening releases it as soon as it arrives", async () => {
  const app = await start();
  await app.press("id:hide");
  await app.waitFor("text:opens=1 lease=1 host=1");
  await app.press("id:slow");
  await app.press("id:show");
  await app.press("id:hide");
  await app.press("id:release");
  await app.waitFor("text:opens=2 lease=2 host=2");
});

test("a disconnect while the session is opening closes it when it arrives", async () => {
  const app = await start();
  await app.press("id:hide");
  await app.press("id:slow");
  await app.press("id:show");
  await app.press("id:disconnect");
  await app.press("id:release");
  await app.waitFor("id:preview-ended");
  await app.waitFor("text:opens=2 lease=2 host=2");
});

test("navigation off the bridge origin is cancelled and noted; a page inside clears the note", async () => {
  const app = await start();
  await app.press("id:nav-inside");
  expect(app.shows("id:preview-blocked")).toBe(false);
  await app.press("id:nav-away");
  await app.waitFor("id:preview-blocked");
  await app.waitFor("text:stops=2");
  await app.press("id:nav-inside");
  await app.waitFor("id:preview-blocked", { state: "gone" });
  await app.waitFor("text:stops=2");
});

test("a refused web view before the first load closes the session", async () => {
  const app = await start();
  await app.press("id:web-denied");
  await app.waitFor("id:preview-ended");
  await app.waitFor("text:opens=1 lease=1 host=1");
});

test("a refused host after a load is a blocked navigation, not a failure", async () => {
  const app = await start();
  await app.press("id:nav-inside");
  await app.press("id:web-denied");
  await app.waitFor("id:preview-blocked");
  expect(app.shows("id:preview-ended")).toBe(false);
});

test("a lease that ends before the open resolves shows the ended state, not a blank view", async () => {
  const app = await start();
  await app.press("id:hide");
  await app.press("id:slow");
  await app.press("id:show");
  // The lease ends while connect is pending (the case openPreviewSession closes right after it binds).
  await app.press("id:end-lease");
  await app.press("id:release");
  await app.waitFor("id:preview-ended");
  expect(app.shows("id:preview-web")).toBe(false);
  await app.waitFor("text:opens=2 lease=2 host=2");
});
