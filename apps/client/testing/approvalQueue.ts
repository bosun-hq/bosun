// Test helper (and the dwell: a card that just appeared decides nothing for the press delay (500 ms, and again after anything moves it)): several waiting approvals are one open card and a row for each other (ui/cards/approvalQueue.ts).
import type { App } from "nsh/test";

/** Opens the card of this approval with 显示 when it waits as a row; does nothing when it is already the open one. */
export async function show(app: App, id: string): Promise<void> {
  if (app.count(`id:approval-show:${id}`) > 0) await app.press(`id:approval-show:${id}`);
  await app.waitFor(`id:approve:${id}`);
  // A card that has just appeared holds its decision controls for a moment (the dwell); wait it out.
  await app.wait(2000);
}
