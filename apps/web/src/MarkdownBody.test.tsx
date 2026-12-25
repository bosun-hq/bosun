import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { MarkdownBody } from "./components/MarkdownBody.tsx";

const parsed = vi.hoisted(() => [] as string[]);
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: string }) => {
    parsed.push(children);
    return <p>{children}</p>;
  },
}));

test("a message is parsed again only when its text changes", () => {
  const { rerender } = render(<MarkdownBody markdown="one" />);
  rerender(<MarkdownBody markdown="one" />);
  expect(parsed).toEqual(["one"]);
  rerender(<MarkdownBody markdown="one two" />);
  expect(parsed).toEqual(["one", "one two"]);
  expect(screen.getByText("one two")).toBeTruthy();
});
