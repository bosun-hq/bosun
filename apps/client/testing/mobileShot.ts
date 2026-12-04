// Captures of the iPhone screens into screenshots/mobile/<name>.png. They need a real window:
//   nsh test MobileScreenshots.test.tsx --target macos
// Headless runs draw nothing, so there the steps run as a smoke test and no file is written. Codex on the MacBook Pro
// takes the same states on the iOS Simulator for the board-vs-app note.
import type { App } from "nsh/test";

export const shot = async (app: App, name: string) => {
  await app.wait(300);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/mobile/${name}.png`);
};
