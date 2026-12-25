import { afterEach, beforeEach, expect, it } from "bun:test";
import { buildProjectHomes, DemoDataSource, incompleteThreads, projectSource, searchProject, type BosunDataSource } from "../index.ts";

const BOSUN = "remote:github.com/bosun-hq/bosun";

let demo: DemoDataSource;
beforeEach(() => {
  demo = new DemoDataSource();
});
afterEach(() => demo.close());

const scoped = (source: BosunDataSource = demo) =>
  projectSource(source, buildProjectHomes(source.machines(), source.threads()), BOSUN);

it("finds a message and names its thread and item", () => {
  const hits = searchProject(scoped(), "选中滑块");
  expect(hits).toMatchObject([{ kind: "message", from: "agent", threadId: "thr_mobile_tabs", itemId: "itm_mt_a1" }]);
  expect(hits[0]!.snippet).toContain("选中滑块");
  expect(hits[0]!.snippet).not.toContain("`");
});

it("puts titles first, needs every word, and ignores case", () => {
  const hits = searchProject(scoped(), "分段控件");
  expect(hits[0]).toMatchObject({ kind: "title", threadId: "thr_mobile_tabs" });
  expect(hits.some(h => h.kind === "message")).toBe(true);
  expect(searchProject(scoped(), "分段控件 没有这个词")).toEqual([]);
  expect(searchProject(scoped(), "  ")).toEqual([]);
  const sizes = ["375PX", "375px"].map(q => searchProject(scoped(), q).length);
  expect(sizes[0]).toBeGreaterThan(0);
  expect(sizes[0]).toBe(sizes[1]!);
});

it("finds conclusions and decisions, and nothing of another project", () => {
  expect(searchProject(scoped(), "登记过的 Origin")[0]).toMatchObject({ kind: "result", threadId: "thr_sub_cors_check", itemId: "itm_result" });
  expect(searchProject(scoped(), "正文由客户端解密")).toMatchObject([{ kind: "decision" }]);
  const other = demo.thread("thr_kv_cache")!.summary.title;
  expect(searchProject(scoped(), other).filter(h => h.threadId === "thr_kv_cache")).toEqual([]);
});

it("names the threads that this device does not have completely", () => {
  expect(incompleteThreads(scoped())).toEqual([]);
  const gaps = new Proxy(demo, {
    get: (target, name) => {
      if (name === "isThreadIncomplete") return (id: string) => id === "thr_mobile_tabs";
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect(incompleteThreads(scoped(gaps)).map(t => t.id)).toEqual(["thr_mobile_tabs"]);
});
