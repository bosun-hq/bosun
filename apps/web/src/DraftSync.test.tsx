import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { App } from "./App.tsx";
import { clearDrafts } from "./state/drafts.ts";

const id = "thr_kv_cache";
const width = window.innerWidth;
let source: DemoDataSource;
let snapshot: ThreadSnapshot;
let own: string, other: { device: string; name: string };

beforeEach(() => {
  localStorage.clear();
  window.innerWidth = 1440;
  source = new DemoDataSource();
  snapshot = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(id)!;
  snapshot.summary.running = false;
  own = source.devices().find(d => d.current)!.device;
  other = source.devices().find(d => !d.current && d.revokedAt === undefined)!;
});
afterEach(() => { cleanup(); clearDrafts(); source.close(); window.innerWidth = width; vi.restoreAllMocks(); });

const open = (on = true) => {
  if (on) localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ chat: { syncDrafts: true } }));
  render(<App initialSource={source} />);
  fireEvent.click(screen.getAllByTestId(`thread-row:${id}`)[0]!);
};
const input = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const published = () => source.thread(id)!.summary.drafts?.find(d => d.device === own)?.text;

it("publishes what is typed, and takes it back when the message is sent", async () => {
  open();
  type("写到一半");
  await waitFor(() => expect(published()).toBe("写到一半"));
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(published()).toBeUndefined());
});

it("publishes nothing while the sync is off", async () => {
  open(false);
  const publish = vi.spyOn(source, "publishDraft");
  type("只在这台设备");
  await act(() => new Promise(resolve => setTimeout(resolve, 500)));
  expect(publish).not.toHaveBeenCalled();
});

it("takes everything back when it is turned off in the settings", async () => {
  open();
  type("现在同步");
  await waitFor(() => expect(published()).toBe("现在同步"));
  fireEvent.keyDown(window, { key: ",", metaKey: true });
  fireEvent.click(screen.getByTestId("chat-setting:syncDrafts"));
  await waitFor(() => expect(published()).toBeUndefined());
});

it("offers the text of another device, and puts it behind what is already typed", async () => {
  snapshot.summary.drafts = [{ device: other.device, text: "手机上写的", at: 5 }];
  open();
  expect(screen.getByTestId("synced-draft")).toHaveTextContent(`草稿 · ${other.name}`);
  type("这里写的");
  fireEvent.click(screen.getByTestId("synced-draft-take"));
  expect(input().value).toBe("这里写的\n\n手机上写的");
  expect(screen.queryByTestId("synced-draft")).not.toBeInTheDocument();
});

it("keeps a dismissed draft away until it changes", () => {
  snapshot.summary.drafts = [{ device: other.device, text: "手机上写的", at: 5 }];
  open();
  fireEvent.click(screen.getByRole("button", { name: `不再显示 ${other.name} 的草稿` }));
  expect(screen.queryByTestId("synced-draft")).not.toBeInTheDocument();
  snapshot.summary.drafts = [{ device: other.device, text: "手机上又写了", at: 6 }];
  type("x");
  expect(screen.getByTestId("synced-draft")).toHaveTextContent("手机上又写了");
});
