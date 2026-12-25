import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const publicDir = resolve(__dirname, "../public");
const read = (path: string) => readFileSync(resolve(publicDir, `.${path}`));

/** Width, height and whether the file has an alpha channel, from the PNG header. */
function pngInfo(path: string) {
  const file = read(path);
  expect(file.subarray(0, 8).toString("hex"), path).toBe("89504e470d0a1a0a");
  return { size: `${file.readUInt32BE(16)}x${file.readUInt32BE(20)}`, alpha: file[25] === 6 };
}

describe("installable web app", () => {
  const manifest = JSON.parse(read("/manifest.webmanifest").toString("utf8")) as {
    id: string; start_url: string; scope: string; display: string; name: string; short_name: string;
    theme_color: string; background_color: string;
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };

  it("has every manifest field that Chrome on Android needs to install it", () => {
    expect(manifest).toMatchObject({ id: "/", start_url: "/", scope: "/", display: "standalone", name: "Bosun", short_name: "Bosun" });
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/);
    for (const purpose of ["any", "maskable"]) {
      const sizes = manifest.icons.filter(icon => icon.purpose === purpose && icon.type === "image/png").map(icon => icon.sizes);
      expect(sizes, purpose).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    }
  });

  it("ships icons of the declared size, and opaque ones wherever the system cuts the shape", () => {
    for (const icon of manifest.icons) {
      expect(pngInfo(icon.src), icon.src).toEqual({ size: icon.sizes, alpha: icon.purpose === "any" });
    }
    expect(pngInfo("/icons/apple-touch-icon.png")).toEqual({ size: "180x180", alpha: false });
    expect(pngInfo("/icons/badge-96.png")).toEqual({ size: "96x96", alpha: true });
  });

  it("links only files that exist from the page and the service worker", () => {
    const html = readFileSync(resolve(__dirname, "../index.html"), "utf8");
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toMatch(/<link rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png"/);
    expect(html).toMatch(/name="viewport"[^>]*viewport-fit=cover/);
    const files = [html, read("/sw.js").toString("utf8")].flatMap(text => text.match(/\/icons\/[\w.-]+/g) ?? []);
    expect(files.length).toBeGreaterThan(4);
    for (const file of files) expect(existsSync(resolve(publicDir, `.${file}`)), file).toBe(true);
  });
});
