import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decodePng, encodePng, iconSource, webIcons, writeIosIconSet } from "./app-icons";

test("the web app's icons are the ones this script draws from the brand image", () => {
  for (const [name, file] of Object.entries(webIcons())) {
    const committed = decodePng(readFileSync(resolve(import.meta.dir, "../apps/web/public/icons", name)));
    const drawn = decodePng(file);
    expect([name, committed.size, Buffer.compare(committed.data, drawn.data)]).toEqual([name, drawn.size, 0]);
  }
});

test("a maskable icon keeps the flag inside the circle that every launcher shows", () => {
  const { size, data } = decodePng(webIcons()["icon-maskable-512.png"]!);
  let farthest = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // The background is nearly black.
      if (data[(y * size + x) * 4]! > 90) farthest = Math.max(farthest, Math.hypot(x - size / 2, y - size / 2));
    }
  }
  expect(farthest).toBeGreaterThan(size * 0.2);
  expect(farthest).toBeLessThan(size * 0.4);
});

test("the iOS icon is one large opaque image without rounded corners", () => {
  const catalog = mkdtempSync(join(tmpdir(), "bosun-icons-"));
  try {
    writeIosIconSet(catalog);
    const file = readFileSync(join(catalog, "AppIcon.appiconset/icon-1024.png"));
    const { size, data } = decodePng(file);
    expect([size, file[25]]).toEqual([1024, 2]);
    expect(Math.max(...data.subarray(0, 3))).toBeLessThan(60);
    const contents = JSON.parse(readFileSync(join(catalog, "AppIcon.appiconset/Contents.json"), "utf8"));
    expect(contents.images).toEqual([{ filename: "icon-1024.png", idiom: "universal", platform: "ios", size: "1024x1024" }]);
  } finally {
    rmSync(catalog, { recursive: true, force: true });
  }
});

test("writing an image and reading it back keeps every pixel", () => {
  const source = decodePng(readFileSync(iconSource));
  expect(Buffer.compare(decodePng(encodePng(source, false)).data, source.data)).toBe(0);
  expect(() => decodePng(new Uint8Array(40))).toThrow("PNG");
});
