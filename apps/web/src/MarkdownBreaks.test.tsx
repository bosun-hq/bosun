import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import { MarkdownBody } from "./components/MarkdownBody.tsx";

test("entries on lines of their own stay on them", () => {
  const { container } = render(<MarkdownBody markdown={"文件：\na.txt\n**b.txt**\nc.txt  \nd.txt\n\n```\none\ntwo\n```"} />);
  expect(container.querySelector("p")!.innerHTML.replaceAll("\n", "")).toBe("文件：<br>a.txt<br><strong>b.txt</strong><br>c.txt<br>d.txt");
  expect(container.querySelector("pre")!.textContent).toBe("one\ntwo");
});
