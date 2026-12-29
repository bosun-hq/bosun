import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { joinWords, VoiceEngine } from "./engine.ts";
import { loudness } from "./microphone.ts";

const words = (...text: string[]) => text.map(word => ({ text: word }));

it("writes words with spaces and Chinese without", () => {
  expect(joinWords(words("帮", "我", "把", "composer", "改", "一", "下"))).toBe("帮我把composer改一下");
  expect(joinWords(words("Run", "the", "tests."))).toBe("Run the tests.");
  expect(joinWords(words("tests."), "Run the")).toBe(" tests.");
});

it("starts both builds of the library, and says what is wrong with a model", async () => {
  for (const build of ["tinyasr", "tinyasr-relaxed"]) {
    const module = new Uint8Array(readFileSync(join(process.cwd(), `src/voice/tinyasr/${build}.wasm`)));
    const none = new Uint8Array(8);
    const engine = await VoiceEngine.create(module, { vad: none, detector: async () => none, model: async () => none });
    await expect(engine.start("zh")).rejects.toThrow(/./);
  }
});

it("measures how loud a sound is", () => {
  expect(loudness(new Float32Array(640))).toBe(0);
  const [quiet, loud] = [0.01, 0.2].map(level => loudness(new Float32Array(640).fill(level)));
  expect(quiet).toBeGreaterThan(0);
  expect(loud).toBeGreaterThan(quiet!);
  expect(loudness(new Float32Array(640).fill(1))).toBe(1);
});
