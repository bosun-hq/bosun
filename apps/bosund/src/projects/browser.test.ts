import { expect, test } from "bun:test";
import { FOLDER_PAGE_SIZE, readProjectFolders } from "@bosun/protocol";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectFolderBrowser } from "./browser.ts";
import { FileProjectRegistry } from "./registry.ts";

test("folder pages bind rows to the client, session and directory until expiry", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-folders-")));
  try {
    const state = join(home, "state");
    mkdirSync(state);
    const registry = new FileProjectRegistry(join(state, "projects.json"), { env: { HOME: home, BOSUN_HOME: state } });
    let now = 1;
    const browser = new ProjectFolderBrowser(registry, home, state, () => now);
    const run = (fields: Record<string, unknown>, sender = "one", session = 1) => browser.run(
      { op: "project_folders", expiresAt: now + 30_000, ...fields }, sender, session, () => {});
    for (let i = 0; i <= FOLDER_PAGE_SIZE; i++) mkdirSync(join(home, "work" + i));
    const page = readProjectFolders(await run({}))!;
    expect(page.names).toHaveLength(FOLDER_PAGE_SIZE);
    expect(page.more).toBe(true);
    expect(page.names[0]).toBe("work0");
    const { folder } = page;
    const last = readProjectFolders(await run({ folder, next: true }))!;
    expect(last.names).toEqual(["work" + FOLDER_PAGE_SIZE]);
    expect(last.more).toBe(false);
    expect(readProjectFolders({ ...page, names: ["../elsewhere"], more: false })).toBeUndefined();
    expect(readProjectFolders({ ...page, path: home })).toBeUndefined();
    for (const fields of [{ path: home }, { child: 0 }, { folder, child: -1 }, { folder, child: 64 },
      { folder, child: "work1" }, { folder, next: true, child: 0 }, { op: "project_folder_add", folder, path: home }]) {
      await expect(run(fields)).rejects.toMatchObject({ code: "invalid" });
    }
    const open = { folder, child: 0 };
    await expect(run(open, "other")).rejects.toMatchObject({ code: "unknown_candidate" });
    await expect(run(open, "one", 2)).rejects.toMatchObject({ code: "unknown_candidate" });
    await expect(run({ expiresAt: now })).rejects.toMatchObject({ code: "expired" });
    // A newly inserted name cannot change the old page's row numbers.
    mkdirSync(join(home, "before"));
    mkdirSync(join(home, "work0", "child"));
    const work = readProjectFolders(await run(open))!;
    expect(work.names).toEqual(["child"]);
    renameSync(join(home, "work1"), join(home, "gone"));
    symlinkSync(state, join(home, "work1"));
    await expect(run({ folder, child: 1 })).rejects.toMatchObject({ code: "not_readable" });
    const add = { op: "project_folder_add", folder: work.folder };
    let checks = 0;
    await expect(browser.run({ ...add, expiresAt: now + 30_000 }, "one", 1, () => {
      if (++checks >= 3) throw new Error("authority lost");
    })).rejects.toThrow("authority lost");
    now += 300_000;
    await expect(run(add)).rejects.toMatchObject({ code: "unknown_candidate" });
    expect(registry.list()).toHaveLength(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
