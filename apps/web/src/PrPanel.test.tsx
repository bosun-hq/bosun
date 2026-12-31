import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { CommandRejection, DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import type { GitHubPreview, GitHubPreviewRequest } from "@bosun/protocol";
import { App } from "./App.tsx";

const threadId = "thr_web_push";
const url = "https://github.com/bosun/bosun/pull/412";
let source: DemoDataSource;
let snapshot: ThreadSnapshot;

const setWidth = (width: number) => {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  window.dispatchEvent(new Event("resize"));
};
beforeEach(() => {
  window.localStorage.clear();
  setWidth(1440);
  source = new DemoDataSource();
  // What the source itself holds, not the copy it hands out.
  snapshot = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(threadId)!;
});
afterEach(() => {
  cleanup();
  source.close();
  vi.restoreAllMocks();
});

type Reader = { githubPreview: (machine: string, request: GitHubPreviewRequest) => Promise<GitHubPreview> };
/** Changes what the thread's machine answers. */
const answer = (change: (value: GitHubPreview, request: GitHubPreviewRequest) => GitHubPreview) => {
  const { request } = source.githubPreviews as unknown as { request: Reader };
  const read = request.githubPreview;
  request.githubPreview = async (machine, asked) => change(await read(machine, asked), asked);
};
const passChecks = () => {
  snapshot.summary.pullRequest!.record!.checksPassed = true;
  answer(value => {
    if ("section" in value && value.section === "checks") {
      for (const row of value.items) if ("conclusion" in row) Object.assign(row, { status: "completed", conclusion: "success", completedAt: row.startedAt! + 1000 });
    }
    return value;
  });
};
const say = (md: string) => snapshot.items.push({ kind: "assistant", id: "itm_said", ts: Date.now(), md } as unknown as ThreadSnapshot["items"][number]);
const openThread = () => {
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${threadId}`));
};
const openPanel = async () => {
  openThread();
  fireEvent.click(screen.getByTestId("toggle-split"));
  fireEvent.keyDown(document.body, { key: "p" });
  return within(await screen.findByTestId("pr-panel"));
};

describe("the pull request beside a thread", () => {
  it("opens with P and shows its summary, activity, checks, and code", async () => {
    const panel = await openPanel();
    expect(await panel.findByTestId("pr-title")).toHaveTextContent("Web Push 改用 aes128gcm");
    expect(screen.getByRole("tab", { name: /PR #412/ })).toBeInTheDocument();
    expect(panel.getByTestId("pr-state")).toHaveTextContent("打开");
    expect(await panel.findByTestId("pr-reviewer:demo-reviewer")).toHaveTextContent("已批准");

    fireEvent.click(await panel.findByTestId("pr-checks-status"));
    expect(await panel.findByTestId("pr-check:run:5")).toHaveTextContent("package-macos");

    fireEvent.click(panel.getByRole("tab", { name: "动态" }));
    await waitFor(() => expect(panel.getByTestId("pr-timeline")).toHaveTextContent("批准了此 PR"), { timeout: 3000 });

    fireEvent.click(panel.getByRole("tab", { name: "代码" }));
    await waitFor(() => expect(panel.getByTestId("pr-code:diff")).toHaveTextContent("Content-Encoding: aes128gcm"), { timeout: 3000 });
    fireEvent.click(panel.getByTestId("pr-code:file:apps/push/src/webpush.test.ts"));
    expect(panel.getByTestId("pr-code:path")).toHaveTextContent("webpush.test.ts");
  });

  it("is not offered where the thread has no pull request", () => {
    delete snapshot.summary.pullRequest;
    openThread();
    fireEvent.click(screen.getByTestId("toggle-split"));
    expect(screen.getByTestId("launcher:terminal")).toBeInTheDocument();
    expect(screen.queryByTestId("launcher:pr")).not.toBeInTheDocument();
  });

  it("merges only after the checks have passed and the commit is confirmed", async () => {
    const merge = vi.spyOn(source, "mergePullRequest");
    const panel = await openPanel();
    await panel.findByTestId("pr-checks-status");
    expect(panel.getByTestId("pr-merge")).toBeDisabled();
    cleanup();

    passChecks();
    const passed = await openPanel();
    await waitFor(() => expect(passed.getByTestId("pr-merge")).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(passed.getByTestId("pr-merge"));
    const { headSha } = snapshot.summary.pullRequest!.record!;
    expect(screen.getByTestId("pr-merge-confirm")).toHaveTextContent(headSha);
    expect(merge).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pr-merge-confirm-ok"));
    await waitFor(() => expect(passed.getByTestId("pr-state")).toHaveTextContent("已合并"), { timeout: 3000 });
    expect(merge).toHaveBeenCalledExactlyOnceWith(threadId, { repo: "bosun/bosun", number: 412, expectedHeadSha: headSha });
    expect(passed.queryByTestId("pr-merge")).not.toBeInTheDocument();
  });

  it("merges from the thread's details too", async () => {
    const merge = vi.spyOn(source, "mergePullRequest");
    openThread();
    fireEvent.click(screen.getByTestId("toggle-details"));
    expect(screen.getByTestId("details-pr")).toHaveTextContent("#412 · 检查进行中 3/4 · 由 MacBook Pro 同步");
    expect(screen.getByTestId("details-pr-merge")).toBeDisabled();
    cleanup();

    passChecks();
    openThread();
    fireEvent.click(screen.getByTestId("toggle-details"));
    fireEvent.click(screen.getByTestId("details-pr-merge"));
    fireEvent.click(screen.getByTestId("pr-merge-confirm-ok"));
    await waitFor(() => expect(screen.queryByTestId("details-pr-merge")).not.toBeInTheDocument());
    expect(merge).toHaveBeenCalledOnce();
  });

  it("says when it is not known whether a merge went through", async () => {
    passChecks();
    vi.spyOn(source, "mergePullRequest").mockRejectedValue(new CommandRejection("delivery_unknown", "lost"));
    const panel = await openPanel();
    await waitFor(() => expect(panel.getByTestId("pr-merge")).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(panel.getByTestId("pr-merge"));
    fireEvent.click(screen.getByTestId("pr-merge-confirm-ok"));
    expect(await screen.findByTestId("pr-merge-failed")).toHaveTextContent("无法确认合并结果");
  });

  it("checks out on the thread's machine after a confirmation", async () => {
    const checkout = vi.spyOn(source, "checkoutPullRequest");
    const panel = await openPanel();
    await panel.findByTestId("pr-title");
    await waitFor(() => {
      if (!screen.queryByTestId("pr-checkout-menu")) fireEvent.click(panel.getByTestId("pr-checkout"));
      expect(screen.getByRole("menuitem", { name: /在 MacBook Pro/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("menuitem", { name: /在 MacBook Pro/ }));
    fireEvent.click(await screen.findByTestId("pr-checkout-confirm-ok"));
    expect(await screen.findByTestId("pr-checkout-result")).toBeInTheDocument();
    expect(checkout).toHaveBeenCalledOnce();
  });

  it("says why the machine cannot read it, and reads again", async () => {
    let missing = true;
    answer(value => {
      if (missing) throw new CommandRejection("gh_not_logged_in", "gh");
      return value;
    });
    const panel = await openPanel();
    expect(await panel.findByTestId(/^pr-state:/)).toHaveTextContent("gh auth login");
    missing = false;
    fireEvent.click(panel.getByRole("button", { name: /重试|重新|刷新/ }));
    expect(await panel.findByTestId("pr-title")).toBeInTheDocument();
  });
});

describe("GitHub links", () => {
  it("open pull requests and issues of the thread's repository in the panel", async () => {
    say(`见 [这个问题](https://github.com/bosun/bosun/issues/398) 和 [别的](https://github.com/acme/app/issues/1)`);
    openThread();
    const other = screen.getByRole("link", { name: "别的" });
    other.addEventListener("click", event => { expect(event.defaultPrevented).toBe(false); });
    const link = screen.getByRole("link", { name: "这个问题" });
    expect(link).toHaveAttribute("href", "https://github.com/bosun/bosun/issues/398");
    // A new browser tab when asked for one.
    fireEvent.click(link, { metaKey: true });
    fireEvent.click(other);
    expect(screen.queryByTestId("pr-panel")).not.toBeInTheDocument();
    fireEvent.click(link);
    expect(await screen.findByTestId("pr-title")).toHaveTextContent("Safari 收不到推送通知");
    expect(screen.getByRole("tab", { name: /Issue #398/ })).toBeInTheDocument();
    expect(screen.queryByTestId("pr-merge")).not.toBeInTheDocument();
  });

  it("open the thread's pull request from its row", async () => {
    openThread();
    const link = within(screen.getByTestId("thread-pr")).getByRole("link");
    expect(link).toHaveAttribute("href", url);
    fireEvent.click(link);
    expect(await screen.findByTestId("pr-title")).toHaveTextContent("Web Push");
  });

  it("open the pull request of a subtask beside the main thread", async () => {
    const child = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get("thr_sub_sw_verify")!;
    child.summary.pullRequest = snapshot.summary.pullRequest!;
    delete snapshot.summary.pullRequest;
    openThread();
    fireEvent.click(document.querySelector(".subtask-card .task-tree a")!);
    expect(await screen.findByTestId("pr-title")).toHaveTextContent("Web Push");
    expect(document.querySelector(".subtask-card .task-tree a")).toBeInTheDocument();
  });

  it("go to GitHub where the machine cannot read it", () => {
    Object.defineProperty(source, "githubPreviews", { value: undefined });
    openThread();
    fireEvent.click(within(screen.getByTestId("thread-pr")).getByRole("link"));
    expect(screen.queryByTestId("pr-panel")).not.toBeInTheDocument();
  });

  it("open over the whole window on a phone", async () => {
    setWidth(390);
    render(<App initialSource={source} />);
    fireEvent.click(screen.getByTestId(`thread-row:${threadId}`));
    fireEvent.click(within(screen.getByTestId("thread-pr")).getByRole("link"));
    const page = await screen.findByTestId("pr-page");
    expect(await within(page).findByTestId("pr-title")).toHaveTextContent("Web Push");
    fireEvent.click(within(page).getByRole("button", { name: "返回" }));
    expect(screen.queryByTestId("pr-page")).not.toBeInTheDocument();
    expect(screen.getByTestId("thread-pr")).toBeInTheDocument();
  });
});

describe("the address of a pull request in a message", () => {
  const links = () => screen.getAllByTestId("pr-link");

  it("shows what the thread knows of it while the pointer rests on it, and opens it beside the thread", async () => {
    say(`看 [这个 PR](${url})，还有 [别的](https://github.com/acme/api/pull/9) 和 [issue](https://github.com/bosun/bosun/issues/7)`);
    openThread();
    expect(links()).toHaveLength(2);
    fireEvent.pointerEnter(links()[0]!);
    expect(screen.queryByTestId("pr-link-preview")).toBeNull();
    const card = await screen.findByTestId("pr-link-preview", {}, { timeout: 2000 });
    expect(card).toHaveTextContent("bosun/bosun #412Web Push 改用 aes128gcm打开检查中 3/4来自线程机器的快照");
    fireEvent.pointerLeave(links()[0]!);
    expect(screen.queryByTestId("pr-link-preview")).toBeNull();

    fireEvent.pointerEnter(links()[1]!);
    expect(await screen.findByText("此线程没有该 PR 的快照", {}, { timeout: 2000 })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("pr-link-preview")).toBeNull();
    expect(links()[1]).toHaveAttribute("href", "https://github.com/acme/api/pull/9");
    expect(fireEvent.click(links()[1]!)).toBe(true);
    expect(screen.queryByTestId("pr-panel")).toBeNull();

    expect(fireEvent.click(links()[0]!)).toBe(false);
    expect(await screen.findByTestId("pr-panel")).toBeInTheDocument();
  });

  it("shows it after a tap on the phone, with a button that opens it", async () => {
    setWidth(390);
    snapshot.summary.pullRequest!.record!.syncFailed = true;
    say(`看 [这个 PR](${url})，还有 [别的](https://github.com/acme/api/pull/9)`);
    openThread();
    fireEvent.click(links()[1]!, { detail: 1 });
    expect(screen.getByTestId("pr-link-preview-open")).toHaveTextContent("在 GitHub 中打开");
    fireEvent.pointerDown(document.body);
    fireEvent.click(links()[0]!, { detail: 1 });
    expect(screen.getByTestId("pr-link-preview")).toHaveTextContent("同步失败 · 已存快照");
    fireEvent.click(screen.getByRole("link", { name: "查看 PR" }));
    expect(screen.queryByTestId("pr-link-preview")).toBeNull();
    expect(await screen.findByTestId("pr-panel")).toBeInTheDocument();
  });
});
