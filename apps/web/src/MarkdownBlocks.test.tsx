import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownBody } from "./components/MarkdownBody.tsx";
import { MessageLinksContext } from "./markdown/context.ts";

const fence = (language: string, body: string) => `\`\`\`${language}\n${body}\n\`\`\``;
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
const rows = (n: number) => ["| 名称 | 次数 |", "|---|---:|", ...Array.from({ length: n }, (_, i) => `| 项${i + 1} | ${i + 1} |`)].join("\n");

afterEach(() => vi.unstubAllGlobals());

describe("code blocks", () => {
  it("names the language, wraps, and says whether the copy worked", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("no"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container } = render(<MarkdownBody markdown={fence("ts", "const a = 1;")} />);
    screen.getByText("TypeScript");
    expect(container.querySelector(".syntax-keyword")?.textContent).toBe("const");
    fireEvent.click(screen.getByRole("button", { name: "自动换行" }));
    screen.getByRole("button", { name: "取消自动换行", pressed: true });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制代码" })); });
    expect(writeText).toHaveBeenCalledWith("const a = 1;");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "已复制" })); });
    screen.getByRole("button", { name: "无法复制" });
  });

  it("shows the start of a long block until it is opened, but never folds one that was being written", () => {
    const { container, rerender } = render(<MarkdownBody markdown={fence("", lines(40))} />);
    expect(container.querySelector("pre")?.textContent).toBe(lines(20));
    fireEvent.click(screen.getByRole("button", { name: "展开（40 行）" }));
    expect(container.querySelector("pre")?.textContent).toBe(lines(40));
    rerender(<div />);
    const live = render(<MarkdownBody streaming markdown={fence("", lines(40)).slice(0, -4)} />);
    live.rerender(<MarkdownBody markdown={fence("", lines(40))} />);
    expect(live.container.querySelector("pre")?.textContent).toBe(lines(40));
  });
});

describe("tables", () => {
  const names = (container: HTMLElement) => [...container.querySelectorAll("tbody td:first-child")].map(td => td.textContent);

  it("sorts by a column and back", () => {
    const { container } = render(<MarkdownBody markdown={"| 名称 | 涨跌 |\n|---|---:|\n| 甲 | -1% |\n| 乙 | +3% |\n| 丙 | +2% |"} />);
    const head = within(container).getByRole("button", { name: "涨跌" });
    fireEvent.click(head);
    expect(names(container)).toEqual(["乙", "丙", "甲"]);
    fireEvent.click(head);
    expect(names(container)).toEqual(["甲", "丙", "乙"]);
    fireEvent.click(head);
    expect(names(container)).toEqual(["甲", "乙", "丙"]);
    expect([...container.querySelectorAll("tbody td:last-child")].map(td => /is-(up|down)/.exec(td.className)?.[1])).toEqual(["down", "up", "up"]);
  });

  it("shows ten rows of a long table until it is opened", () => {
    const { container } = render(<MarkdownBody markdown={rows(16)} />);
    expect(names(container)).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "显示全部 16 行" }));
    expect(names(container)).toHaveLength(16);
  });
});

describe("charts", () => {
  const chart = JSON.stringify({ type: "line", title: "延迟", x: ["1", "2"], series: [{ name: "p50", values: [1, 2] }, { name: "p95", values: [3, 4] }] });

  it("draws one, hides a series, and shows its table", () => {
    const { container } = render(<MarkdownBody markdown={fence("bosun-chart", chart)} />);
    expect(container.querySelectorAll("svg path[stroke]")).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", { name: "p95" }));
    expect(container.querySelectorAll("svg path[stroke]")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "表格视图" }));
    screen.getByRole("columnheader", { name: "p95" });
  });

  it("waits for a chart that is still being written, and explains one that cannot be read", () => {
    const { rerender } = render(<MarkdownBody streaming markdown={fence("bosun-chart", chart).slice(0, 40)} />);
    screen.getByText(/正在生成图表/);
    rerender(<MarkdownBody markdown={fence("bosun-chart", "{")} />);
    screen.getByText("这段图表数据无法渲染");
  });
});

describe("links and pictures", () => {
  it("opens web addresses outside and threads inside, and nothing else", () => {
    const openThread = vi.fn();
    render(
      <MessageLinksContext.Provider value={{ openThread }}>
        <MarkdownBody markdown={"[网页](https://example.com/a) [线程](bosun://thread/t-1/ref/x) [坏](javascript:alert) [登录](https://a@b.com)"} />
      </MessageLinksContext.Provider>,
    );
    expect(screen.getAllByRole("link").map(a => a.getAttribute("href"))).toEqual(["https://example.com/a"]);
    fireEvent.click(screen.getByRole("button", { name: "线程" }));
    expect(openThread).toHaveBeenCalledWith("t-1");
  });

  it("never fetches a picture, and shows HTML as text", () => {
    const { container } = render(<MarkdownBody markdown={"![图](https://example.com/a.png)\n\n<img src=https://example.com/b.png>"} />);
    expect(container.querySelector("img")).toBeNull();
    screen.getByRole("img", { name: "图片未加载：图，此主机未获准访问（example.com）" });
    expect(container.textContent).toContain("<img src=https://example.com/b.png>");
  });

  it("shows a task list that only the agent ticks", () => {
    render(<MarkdownBody markdown={"- [x] 完成\n- [ ] 没有"} />);
    expect(screen.getAllByRole("checkbox").map(el => el.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  });
});
