import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildArtifactPage } from "./artifact/page";

const dir = join(import.meta.dirname, "styles");
const css = readdirSync(dir).filter(name => name.endsWith(".css")).map(name => readFileSync(join(dir, name), "utf8")).join("\n");
const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(match => match[1]!);
const families = (token: string) => new RegExp(`${token}:\\s*([^;]+);`).exec(css)![1]!.split(",").map(name => name.trim().replaceAll('"', ""));

describe("the app's fonts", () => {
  it("names only fonts that it loads or that a system has", () => {
    const system = ["-apple-system", "BlinkMacSystemFont", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Segoe UI", "sans-serif", "ui-monospace", "SFMono-Regular", "Menlo", "Monaco", "Consolas", "monospace"];
    const loaded = faces.map(face => /font-family:\s*"([^"]+)"/.exec(face)![1]!);
    for (const name of [...families("--font-sans"), ...families("--font-mono")]) expect([...system, ...loaded]).toContain(name);
  });

  it("takes Chinese from the simplified Chinese font first, in text and in code", () => {
    expect(families("--font-sans")[0]).toBe("Bosun Han");
    expect(families("--font-mono")[0]).toBe("Bosun Han");
    const han = faces.filter(face => face.includes('"Bosun Han"'));
    expect(han.map(face => /local\("(PingFangSC-\w+)"\)/.exec(face)?.[1])).toEqual(["PingFangSC-Regular", "PingFangSC-Medium", "PingFangSC-Semibold"]);
    // Latin letters and digits stay in the system's own font.
    for (const face of han) expect(face).toMatch(/unicode-range: U\+2E80/);
  });

  it("leaves the strokes as thick as the system draws them", () => {
    // `antialiased` makes them about 16% thinner on a Mac.
    expect(css).not.toContain("font-smoothing");
  });

  it("marks an HTML artifact as Chinese unless its page names a language", () => {
    const page = (html: string) => buildArtifactPage(html, { theme: "light", hosted: false });
    expect(page("<p>直角</p>")).toContain('<html lang="zh-CN"');
    expect(page('<html class="a" lang="ja"><p>直角</p></html>')).toContain('<html lang="ja" data-bosun-theme');
  });
});
