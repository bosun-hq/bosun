// Revealing the project folder in the file manager (#605): the local desktop client asks bosund over the private
// editor socket; only a directory inside the project is handed to Finder / the file manager, argv only.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { revealArgv, serveEditor } from "./editor.ts";

const roots: string[] = [];
const servers: ReturnType<typeof serveEditor>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A private state directory, a project with a folder, a file and a link out, and a fake `xdg-open` that records its argv. */
function setup(opener: "ok" | "fail" | "slow" | "none" = "ok") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bosun-reveal-")));
  roots.push(base);
  const state = join(base, "state");
  mkdirSync(state, { mode: 0o700 });
  chmodSync(state, 0o700);
  const project = join(base, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "README.md"), "x");
  mkdirSync(join(base, "elsewhere"));
  symlinkSync(join(base, "elsewhere"), join(project, "escape"));
  const bin = join(base, "bin");
  mkdirSync(bin);
  const log = join(base, "argv.txt");
  const record = `for a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done`;
  const scripts = {
    ok: `${record}\n`,
    // A desktop-less daemon: the launcher finds no display or handler and exits non-zero at once.
    fail: `${record}\nexit 3\n`,
    // A file manager that stays in the foreground.
    slow: `${record}\nsleep 1\n`,
  };
  if (opener !== "none") {
    writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\n${scripts[opener]}`, { mode: 0o755 });
    // macOS scans a freshly written executable on its first run, which can outlast the daemon's 200 ms window.
    Bun.spawnSync({ cmd: [join(bin, "xdg-open")], stdout: "ignore", stderr: "ignore" });
    rmSync(log, { force: true });
  }
  const env = { PATH: bin, HOME: base };
  const server = serveEditor(state, "m1", env, "linux", undefined, undefined, opener === "none" ? () => null : undefined);
  servers.push(server);
  const request = (body: Record<string, unknown>) => fetch("http://localhost/open", {
    unix: join(state, `editor-${process.pid}.sock`), method: "POST", body: JSON.stringify({ machineId: "m1", editor: "reveal", ...body }),
  });
  return { project, base, log, request };
}

test("reveals the project folder with the file manager, path as the only argument", async () => {
  const { project, log, request } = setup();
  expect((await request({ root: project, path: project })).status).toBe(204);
  await Bun.sleep(100);
  expect((await Bun.file(log).text()).trimEnd().split("\n")).toEqual([project]);
});

test("reveals a folder inside the project, but never a file, a link out of it, a missing path or another machine's", async () => {
  const { project, log, request } = setup();
  expect((await request({ root: project, path: join(project, "src") })).status).toBe(204);
  expect((await request({ root: project, path: join(project, "README.md") })).status).toBe(404);
  expect((await request({ root: project, path: join(project, "escape") })).status).toBe(404);
  expect((await request({ root: project, path: join(project, "nope") })).status).toBe(404);
  expect((await request({ root: project, path: join(project, "..") })).status).toBe(404);
  expect((await request({ root: project, path: "relative/dir" })).status).toBe(400);
  expect((await request({ root: project, path: project, machineId: "other" })).status).toBe(403);
  await Bun.sleep(100);
  expect((await Bun.file(log).text()).trimEnd().split("\n")).toEqual([join(project, "src")]);
});

test("a folder named like an option stays one argument", async () => {
  const { project, log, request } = setup();
  const odd = join(project, "--help; rm -rf x");
  mkdirSync(odd);
  expect((await request({ root: project, path: odd })).status).toBe(204);
  await Bun.sleep(100);
  expect((await Bun.file(log).text()).trimEnd().split("\n")).toEqual([odd]);
});

test("without a file manager launcher the request fails instead of doing nothing", async () => {
  const { project, request } = setup("none");
  expect((await request({ root: project, path: project })).status).toBe(422);
});

test("a launcher that exits non-zero (no display, no handler) is a 422, not a success", async () => {
  const { project, log, request } = setup("fail");
  expect((await request({ root: project, path: project })).status).toBe(422);
  expect((await Bun.file(log).text()).trimEnd().split("\n")).toEqual([project]);
  // The slot is free again for the next request.
  expect((await request({ root: project, path: project })).status).toBe(422);
});

test("a launcher still running after the race window counts as opened; one at a time", async () => {
  const { project, request } = setup("slow");
  expect((await request({ root: project, path: project })).status).toBe(204);
  expect((await request({ root: project, path: project })).status).toBe(429);
  await Bun.sleep(1200);
  expect((await request({ root: project, path: project })).status).toBe(204);
});

test("a root that is itself a link is resolved: the real folder is shown", async () => {
  const { project, base, log, request } = setup();
  const link = join(base, "root-link");
  symlinkSync(project, link);
  expect((await request({ root: link, path: link })).status).toBe(204);
  expect((await request({ root: link, path: join(link, "src") })).status).toBe(204);
  await Bun.sleep(100);
  expect((await Bun.file(log).text()).trimEnd().split("\n")).toEqual([project, join(project, "src")]);
});

test("revealArgv: argv arrays only, `--` before the path on macOS, absolute program and path", () => {
  expect(revealArgv("darwin", "/Users/a b/project", "/usr/bin/open")).toEqual(["/usr/bin/open", "-R", "--", "/Users/a b/project"]);
  expect(revealArgv("linux", "/home/a/project", "/usr/bin/xdg-open")).toEqual(["/usr/bin/xdg-open", "/home/a/project"]);
  expect(revealArgv("win32", "/p", "/x")).toBeUndefined();
  expect(revealArgv("linux", "relative", "/usr/bin/xdg-open")).toBeUndefined();
  expect(revealArgv("linux", "/p", "xdg-open")).toBeUndefined();
  expect(revealArgv("linux", "/p", null)).toBeUndefined();
  expect(revealArgv("darwin", "/p\0q", "/usr/bin/open")).toBeUndefined();
});
