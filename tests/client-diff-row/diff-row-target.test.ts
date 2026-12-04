import { expect, test } from "bun:test";
import { diffRowFilePath } from "../../apps/client/src/data/diff-row-target";

const root = "/Users/me/project";

test("an absolute path inside the project root becomes project-relative", () => {
  expect(diffRowFilePath("/Users/me/project/src/a.ts", root)).toBe("src/a.ts");
});

test("a leading ./ is stripped", () => {
  expect(diffRowFilePath("./a/b", root)).toBe("a/b");
});

test("an absolute path outside the project root has no target", () => {
  expect(diffRowFilePath("/etc/hosts", root)).toBeUndefined();
  expect(diffRowFilePath("/Users/me/project-other/a.ts", root)).toBeUndefined();
  expect(diffRowFilePath("/Users/me/project", root)).toBeUndefined();
  expect(diffRowFilePath("/Users/me/a.ts", "")).toBeUndefined();
});

test("a relative path is unchanged", () => {
  expect(diffRowFilePath("src/a.ts", root)).toBe("src/a.ts");
  expect(diffRowFilePath("fqa-combined.txt", root)).toBe("fqa-combined.txt");
});

test("a trailing slash on the root does not matter", () => {
  expect(diffRowFilePath("/Users/me/project/src/a.ts", `${root}/`)).toBe("src/a.ts");
  expect(diffRowFilePath("/Users/me/project/a.ts", `${root}//`)).toBe("a.ts");
});

test("a path that climbs out of the project has no target", () => {
  expect(diffRowFilePath("../other/a.ts", root)).toBeUndefined();
});

test("the fallback reads only literal valid project components", () => {
  expect(diffRowFilePath("~draft.txt", root)).toBe("~draft.txt");
  expect(diffRowFilePath(`${root}/~draft.txt`, root)).toBe("~draft.txt");
  expect(diffRowFilePath("v:2.txt", root)).toBe("v:2.txt");
  expect(diffRowFilePath(`${root}/name\twith-tab.txt`, root)).toBe("name\twith-tab.txt");
  expect(diffRowFilePath("folder\\name.txt", root)).toBeUndefined();
  expect(diffRowFilePath("folder/./name.txt", root)).toBeUndefined();
  expect(diffRowFilePath(`${root}/folder/../name.txt`, root)).toBeUndefined();
});

test("a colon directory can be read from a verified absolute path", () => {
  expect(diffRowFilePath(`${root}/v:/nested.txt`, root)).toBe("v:/nested.txt");
  expect(diffRowFilePath("v:/nested.txt", root)).toBeUndefined();
  expect(diffRowFilePath("./v:/nested.txt", root)).toBeUndefined();
  expect(diffRowFilePath(`${root}-other/v:/nested.txt`, root)).toBeUndefined();
});
