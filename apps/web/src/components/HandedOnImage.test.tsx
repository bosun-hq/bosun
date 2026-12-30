// Images that Antigravity hands on to a subagent. The records have the shape of those of agy 1.6.6.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ItemStatus } from "@bosun/protocol";
import { toolRunOf, type BosunDataSource, type TimelineItem } from "@bosun/client-core";
import { MessageLinksContext } from "../markdown/context.ts";
import { filterToolSteps, timelineRows, waitsForImage } from "../timeline/work.ts";
import { GeneratedImage } from "./GeneratedImage.tsx";
import { ToolRunRow } from "./ToolCalls.tsx";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
const FILE = { attachments: [{ id: "att_1", name: "cat.png", mime: "image/png", size: 70, blob: "b", fileKey: "k" }] };
const call = (item: string, name: string, input: object, status: ItemStatus, more: object = {}, server = "agy") =>
  toolRunOf({ item, kind: "tool_call", status, data: { server, name, input, ...(status === "running" ? {} : { output: null, durationMs: 146 }), ...more } }, 1)!;
const draw = (item: string, status: ItemStatus = "completed", more: object = {}) =>
  call(item, "invoke_subagent", { TypeName: "image-generator", Role: "Designer", Prompt: "private words" }, status, more);

function show(items: TimelineItem[], working = true, offline = false) {
  cleanup();
  const rows = timelineRows([{ kind: "user", id: "u", ts: 0, md: "draw" } as unknown as TimelineItem, ...items], working);
  const source = { readAttachment: async () => PNG } as unknown as BosunDataSource;
  const view = render(
    <MessageLinksContext.Provider value={{ pictures: { source, threadId: "t" as never, projectRoot: "", scratch: false, machine: "m" } }}>
      {rows.map(row => row.kind === "drawing" ? <GeneratedImage key={row.id} row={row} offline={offline} />
        : row.kind === "calls" ? <ToolRunRow key={row.id} row={row} waiting={false} desktop /> : null)}
    </MessageLinksContext.Provider>,
  );
  return { rows, text: view.container.textContent ?? "", loading: [...view.container.querySelectorAll('.drawing .pic[data-state="loading"]')].filter(pic => /等待图片|正在生成图片/.test(pic.textContent ?? "")).length, cards: view.container.querySelectorAll(".drawing").length };
}

it("holds a place from the first call until the image is there", () => {
  expect(show([draw("d", "running")])).toMatchObject({ loading: 1, cards: 1 });
  const waiting = show([draw("d")]);
  expect(waiting).toMatchObject({ loading: 1, cards: 1 });
  expect(waiting.text).toContain("等待图片…");
  expect(waitsForImage(waiting.rows)).toBe(true);
  // The same record gets the image later.
  const there = show([draw("d", "completed", FILE)]);
  expect(there.cards).toBe(1);
  expect(there.text).not.toContain("等待");
  expect(waitsForImage(there.rows)).toBe(false);
});

it("never waits for good, and does not claim an image that nobody saw", () => {
  const over = show([draw("d")], false);
  expect(over).toMatchObject({ loading: 0, cards: 1 });
  expect(over.text).toContain("没有收到图片");
  expect(over.text).not.toContain("图片已生成");
  expect(show([draw("d", "failed")]).text).toContain("图片生成失败");
  expect(show([draw("d", "interrupted")], false).text).toContain("图片生成已中断");
  expect(show([draw("d")], true, true)).toMatchObject({ loading: 0, text: expect.stringContaining("机器离线") });
});

it("takes no other subtask and no other picture for the image", () => {
  expect(show([call("s", "invoke_subagent", { TypeName: "research", Prompt: "image-generator" }, "running")]).cards).toBe(0);
  const rows = show([draw("d"), call("r", "read_file", {}, "completed", FILE)]);
  expect(rows).toMatchObject({ cards: 1, loading: 1 });
});

it("follows a subtask only by its ID", () => {
  const started = (item: string, id: string) => draw(item, "completed", { output: { subagentId: id } });
  const again = call("m", "send_message", { Message: "Please try again", Recipient: "task-a" }, "completed");
  const result = call("r", "wait_subagent", {}, "completed", { output: { subagentId: "task-b" }, ...FILE });
  const { rows, cards, loading, text } = show([started("a", "task-a"), started("b", "task-b"), again, result]);
  expect({ cards, loading }).toEqual({ cards: 2, loading: 1 });
  expect(text).toContain("正在重试，等待图片…");
  const steps = rows.flatMap(row => row.kind === "drawing" ? [[row.id, row.retried ?? false, row.step.attachments?.length ?? 0]] : []);
  expect(steps).toEqual([["a", true, 0], ["b", false, 1]]);
});

it("reads an image that a later call brought from the record of that call", async () => {
  cleanup();
  const bring = call("m", "send_message", { Recipient: "c-2" }, "completed", FILE);
  const more = call("n", "send_message", { Recipient: "c-2" }, "completed", { attachments: [{ ...FILE.attachments[0], id: "att_2" }] });
  const rows = timelineRows([draw("d", "completed", { output: { conversationId: "c-2" } }), bring, more], false);
  const drawing = rows.find(row => row.kind === "drawing")!;
  // Like the live session, which has the files of each record under its own ID.
  const files: Record<string, string> = { m: "att_1", n: "att_2" };
  const readAttachment = vi.fn(async (_thread: string, item: string, id: string) => {
    if (files[item] !== id) throw new Error("attachment_not_synced");
    return PNG;
  });
  vi.stubGlobal("IntersectionObserver", undefined);
  URL.createObjectURL = vi.fn(() => "blob:cat");
  URL.revokeObjectURL = vi.fn();
  const source = { readAttachment } as unknown as BosunDataSource;
  render(
    <MessageLinksContext.Provider value={{ pictures: { source, threadId: "t" as never, projectRoot: "", scratch: false, machine: "m" } }}>
      <GeneratedImage row={drawing} />
    </MessageLinksContext.Provider>,
  );
  await waitFor(() => expect(readAttachment).toHaveBeenCalledWith("t", "m", "att_1"));
  await waitFor(() => expect(screen.getByRole("button", { name: /查看图片 cat\.png/ })).toBeTruthy());
  // A second image of the same subtask does not take the place of the first.
  expect(rows.filter(row => row.kind !== "drawing")).toMatchObject([{ kind: "calls", calls: [{ attachments: [{ id: "att_2" }] }] }]);
});

it("says what Antigravity does inside without its own words", () => {
  const inner = [
    call("1", "invoke_subagent", { TypeName: "research", Role: "Analyst", Prompt: "secret words" }, "completed"),
    call("2", "send_message", { Message: "Please try calling generate_image", Recipient: "0f7a-recipient" }, "completed", { output: "sent to 0f7a-recipient" }),
    call("3", "schedule", { DurationSeconds: 12, Prompt: "check again" }, "completed"),
  ];
  expect(inner.map(run => run.summary)).toEqual(["派发子任务", "给子任务发消息", "等待 12 秒后继续"]);
  // The ID is kept to match calls, and is never shown.
  expect(JSON.stringify(inner.flatMap(run => run.steps.map(({ agentTask: _, ...step }) => step)))).not.toMatch(/secret words|generate_image|0f7a|check again|Analyst|agy\./);
  // Why one failed stays, and so does every other tool as it is.
  expect(call("4", "send_message", { Recipient: "x" }, "failed", { error: "no such subagent" }).steps[0]!.output).toBe("no such subagent");
  expect(call("5", "deploy", { target: "prod" }, "completed").summary).toBe("agy.deploy");
  show([inner[1]!]);
  expect(screen.getByText("给子任务发消息")).toBeTruthy();
});

it.each(["failures", "focus"] as const)("an image stays when the settings hide the tools: %s", mode => {
  const kept = filterToolSteps([draw("d", "completed", FILE), call("s", "schedule", { DurationSeconds: 3 }, "completed")], mode);
  expect(kept.map(item => item.id)).toEqual(["d"]);
});
