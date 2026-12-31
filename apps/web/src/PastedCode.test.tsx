import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MarkdownBody } from "./components/MarkdownBody.tsx";
import { QueuedBubbles } from "./components/QueuedBubbles.tsx";
import { SendingBubble } from "./components/SendingMessages.tsx";
import { fencePastedCode } from "./markdown/pasted.ts";

const SCRIPT = `HOST=db--m1:5432 /usr/local/bin/bun --no-env-file -e '
const { SQL } = Bun;
const env = Bun.env, path = env.A_FILE ?? env.B_FILE;
const ask = async (url, extra) => {
  const db = new SQL({ url, max: 1, ...extra });
  try { const [r] = await db\`SELECT current_setting(\${"a.b"}, true) AS direct\`; return r; }
  finally { await db.close({ timeout: 0 }); }
};
try {
  const a = await ask(lease.href, { connection: { "a.b": "yes" } }), b = await ask(business);
  console.log({ direct: a.direct === "yes" });
} catch (e) { console.log("FAILED", e.code, e.errno ?? ""); }
process.exit(0);
'`;

const shown = () => screen.queryAllByTestId("code-block").map(block => block.querySelector("pre")!.textContent);

describe("code that a person pastes without a fence", () => {
  it("is one code block, with its indentation and backticks, and the words typed after it are text", () => {
    const { container } = render(<MarkdownBody markdown={`${SCRIPT}他让执行下这个你看看`} typed />);
    expect(shown()).toEqual([SCRIPT]);
    expect([...container.querySelectorAll("p")].map(p => p.textContent)).toEqual(["他让执行下这个你看看"]);
    expect(container.querySelector("[class^='syntax-']")).not.toBeNull();
  });

  it("is a block while the message is being sent too", () => {
    render(<SendingBubble text={SCRIPT} files={[]} />);
    expect(shown()).toEqual([SCRIPT]);
  });

  it("is a block while the message waits in the queue", () => {
    render(<QueuedBubbles items={[{ id: "q1", createdAt: 1, text: `**先看**\n${SCRIPT}` }]} running />);
    expect(shown()).toEqual([SCRIPT]);
    expect(screen.getByText("先看").tagName).toBe("STRONG");
  });

  it.each([
    ["python", "def add(a, b):\n    # 相加\n    total = a + b\n    return total\n\nprint(add(1, 2))"],
    ["json", '{\n  "name": "示例",\n  "list": [\n    1,\n    2\n  ]\n}'],
    ["sql", "SELECT id, name\nFROM users\nWHERE id = 1;"],
    ["bash", "git fetch origin\ngit checkout -b fix/a origin/main\nbun install"],
    ["yaml", "services:\n  web:\n    ports:\n      - 80:80"],
    ["diff", "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;"],
    ["bash", "curl https://a.b/c \\\n  -H 'x: y' \\\n  -d '{}'"],
    ["javascript", "/**\n * 计算总价\n */\nfunction total(a) {\n  /*\n   * 说明\n   */\n  return a;\n}\n// 结束"],
    ["javascript", "const View = () => {\n  return (\n    <p>\n      你好\n    </p>\n  );\n};"],
    ["python", "@cached\ndef one():\n    return 1"],
    ["html", '<div class="a">\n  <span>你好</span>\n</div>'],
    ["javascript", "const text = `\n第一行\n第二行\n`;\nconsole.log(text); // 输出"],
  ])("knows %s", (language, code) => {
    expect(fencePastedCode(`看下这个：\n${code}\n为什么报错`)).toBe(`看下这个：\n\`\`\`${language}\n${code}\n\`\`\`\n为什么报错`);
  });

  it.each([
    ["sentences", "先看看登录页；\n再改 foo() 的返回值;\n最后 git push 就行"],
    ["English", "I tried this (twice);\ngit is slow today, why?\nif you can: please check\nfor example:\nthe first one"],
    ["words that start like a command", "git is slow\nnode is slower\nplease check"],
    ["mentions", "@alice\n@bob\nplease look"],
    ["formulas", "$$\nE = mc^2\na = b\n$$\n\n\\[\nx = 1\ny = 2\n\\]\n\n\\begin{aligned}\na = b\nc = d\n\\end{aligned}"],
    ["lists", "- 第一项\n  - 里面的\n    1. 更里面\n- `const a = 1;`\n\n1. 一\n2. 二"],
    ["headings, quotes and tables", "# 标题\n\n> 引用\n> 两行\n\n| a | b |\n| - | - |\n| 1 | 2 |"],
    ["a fence", "```ts\nconst a = 1;\n  const b = 2;\n```\n好了"],
    ["one line of code", "帮我看下\nconst a = 1;\n这行"],
  ])("leaves %s alone", (_, text) => {
    expect(fencePastedCode(text)).toBe(text);
  });

  it("keeps the indentation of ordinary lines", () => {
    const { container } = render(<MarkdownBody markdown={"目录\n  前端\n    组件"} typed />);
    expect(container.querySelector("p")!.textContent).toBe("目录\n  前端\n    组件");
  });

  it.each([
    ["```\nfoo\n```\n  缩进"],
    ["- 一\n  接着说\n\n  第二段"],
    ["const a = 1;\n\n- 一\n- 二\n\nconst b = 2;"],
    ["写成 {\n- 一\n- 二\n}"],
  ])("keeps the shape of %j", text => {
    const { container } = render(<MarkdownBody markdown={text} typed />);
    const plain = render(<MarkdownBody markdown={text} />);
    expect(container.innerHTML).toBe(plain.container.innerHTML);
  });

  it("reads a long run of comments once", () => {
    const text = "// some comment text here\n".repeat(20_000);
    const start = performance.now();
    expect(fencePastedCode(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it("does not touch what the agent writes", () => {
    render(<MarkdownBody markdown={SCRIPT} />);
    expect(shown()).toEqual([]);
  });
});
