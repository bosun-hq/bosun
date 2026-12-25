import { expect, test } from "bun:test";
import { daemonText } from "./daemon-text.ts";

test("says that something was cancelled in the user's language", () => {
  expect(daemonText("Cancelled")).toBe("已取消");
  expect(daemonText("cancelled")).toBe("已取消");
  expect(daemonText("Cancelled: cancelled")).toBe("已取消");
  expect(daemonText("Cancelled: Cancelled by user")).toBe("已由你取消");
  expect(daemonText("Cancelled: 换了方案")).toBe("已取消：换了方案");
});
