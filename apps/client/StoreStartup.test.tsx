import { expect, open, test } from "nsh/test";

const start = (listThreads: () => unknown, reset = () => {}) => open("./CachedApp.tsx", {
  platform: "macos", width: 1200, height: 820, clock: {},
  modules: {
    "bosun/local-store": { "localStore.listThreads": listThreads, "localStore.resetUnreadable": reset },
  },
});

async function expectReopenedWorkspace(app: Awaited<ReturnType<typeof open>>, error: string) {
  await app.waitFor(`id:store-error:${error}`, { state: "gone" });
  await app.waitFor("id:new-thread-view >> text:等待同步已登记的项目。");
  expect(app.shows("id:timeline")).toBe(false);
  expect(app.shows("id:thread:t-pay")).toBe(false);
}

for (const [failure, label] of [
  ["STORE_BUSY", "重试"],
  ["STORE_OPENING", "重试"],
  ["STORE_CREDENTIAL_LOCKED", "解锁后重试"],
  ["STORE_RESET_NOT_ALLOWED", "重试"],
  ["Unexpected failure", "重试"],
] as const) {
  test(`startup shows retry for ${failure} without offering reset`, async () => {
    let opens = 0;
    const app = await start(() => {
      if (++opens === 1) throw new Error(failure);
      return [];
    });
    const code = failure.startsWith("STORE_") ? failure : "UNKNOWN";
    await app.waitFor(`id:store-error:${code}`);
    expect(app.shows(`label:${label}`)).toBe(true);
    expect(app.shows("id:store-reset")).toBe(false);
    await app.press("id:store-retry");
    // After a retry, CachedApp opens the normal offline workspace with the empty database.
    await expectReopenedWorkspace(app, code);
  });
}

for (const failure of ["STORE_CREDENTIAL_MISSING", "STORE_UNREADABLE"]) {
  test(`startup explains data loss and requires confirmation to recover from ${failure}`, async () => {
    let resets = 0;
    const app = await start(() => {
      if (!resets) throw new Error(failure);
      return [];
    }, () => { resets++; });
    await app.waitFor(`id:store-error:${failure}`);
    expect(app.texts().join(" ")).toContain("本地设置、未同步的草稿和未确认的命令");
    await app.press("id:store-reset");
    expect(resets).toBe(0);
    await app.press("id:store-reset-cancel");
    expect(resets).toBe(0);
    await app.press("id:store-reset");
    // The step has only just shown: its buttons wait out the press delay.
    await app.wait(1000);
    await app.press("id:store-reset-confirm");
    await expectReopenedWorkspace(app, failure);
    expect(resets).toBe(1);
  });
}

test("a stalled launch times out and its late result cannot overwrite a retry", async () => {
  const app = await open("./StoreTimeoutTestApp.tsx", { platform: "macos", clock: {} });
  await app.waitFor("id:store-loading");
  await app.waitFor("id:store-error:STORE_TIMEOUT", { timeout: 10_000 });
  expect(app.shows("id:store-reset")).toBe(false);
  await app.press("id:store-retry");
  await app.waitFor("id:store-error:STORE_BUSY");
  await app.wait(5_000);
  expect(app.shows("id:store-error:STORE_BUSY")).toBe(true);
  await app.press("id:store-retry");
  await app.waitFor("id:startup-ready");
});

test("global search includes archived titles and messages only after enabling the toggle", async () => {
  const rows = ["active", "archived"].map((id) => ({
    id, machineId: "m", header: { title: `历史 ${id}` }, archived: id === "archived",
  }));
  const app = await open("./CachedApp.tsx", {
    platform: "macos", width: 1200, height: 820, clock: {},
    modules: {
      "bosun/local-store": {
        "localStore.listThreads": () => rows,
        "localStore.timeline": () => [],
        "localStore.search": (_query: unknown, _limit: unknown, includeArchived: unknown) =>
          rows.filter((row) => includeArchived || !row.archived).map((row) => ({
            threadId: row.id, epoch: 0, seq: 1, itemId: "match", item: { kind: "user", md: "历史消息" },
          })),
      },
    },
  });
  await app.waitFor("id:timeline");
  await app.keyboard.press("mod+k");
  await app.type("id:search", "历史");
  await app.waitFor("id:match:active:match");
  expect(app.shows("id:match:archived:match")).toBe(false);
  expect(app.shows("id:palette:thread:archived")).toBe(false);
  await app.press("id:search-archived");
  await app.waitFor("id:match:archived:match");
  expect(app.shows("id:palette:thread:archived")).toBe(true);
});

test("an empty local database shows an empty state and no demo threads", async () => {
  const app = await open("./testing/CachedStartupApp.tsx", { platform: "macos", width: 1200, height: 820, clock: {} });
  await app.waitFor("id:store-empty");
  expect(app.shows("id:startup-source")).toBe(false);
  expect(app.shows("id:timeline")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("演示");
  expect(app.texts().join(" ")).not.toContain("pay-gateway");
});
