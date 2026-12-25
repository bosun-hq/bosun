import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ActionButton, ActionForm, Button, Toggle } from "./kit.tsx";

const deferred = () => {
  let settle!: () => void;
  const promise = new Promise<void>(resolve => { settle = resolve; });
  return { promise, settle: () => act(async () => { settle(); await promise; }) };
};

it("shows that a press waits, ignores a second press, and gives the focus back", async () => {
  const wait = deferred();
  const onClick = vi.fn(() => wait.promise);
  render(<ActionButton data-testid="b" onClick={onClick}>保存</ActionButton>);
  const button = screen.getByTestId("b");
  button.focus();
  fireEvent.click(button);
  expect(button).toHaveAttribute("aria-busy", "true");
  expect(button).toBeDisabled();
  expect(button).toHaveTextContent("保存");
  expect(button.querySelector(".kit-spinner")).not.toBeNull();
  button.blur();
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);
  await wait.settle();
  expect(button).not.toHaveAttribute("aria-busy");
  expect(button).toBeEnabled();
  expect(button).toHaveFocus();
});

it("does not wait for a press that returns nothing", () => {
  render(<ActionButton data-testid="b" onClick={() => {}}>打开</ActionButton>);
  fireEvent.click(screen.getByTestId("b"));
  expect(screen.getByTestId("b")).toBeEnabled();
});

it("shows the wait on the submit button of a form, also when Enter sent it", async () => {
  const wait = deferred();
  const onSubmit = vi.fn(() => wait.promise);
  render(
    <ActionForm data-testid="f" onSubmit={onSubmit}>
      <ActionButton type="submit" data-testid="send">创建</ActionButton>
      <ActionButton data-testid="other" onClick={() => {}}>取消</ActionButton>
    </ActionForm>,
  );
  fireEvent.submit(screen.getByTestId("f"));
  expect(screen.getByTestId("send")).toHaveAttribute("aria-busy", "true");
  expect(screen.getByTestId("other")).not.toHaveAttribute("aria-busy");
  fireEvent.submit(screen.getByTestId("f"));
  expect(onSubmit).toHaveBeenCalledTimes(1);
  await wait.settle();
  expect(screen.getByTestId("send")).toBeEnabled();
});

it("waits in the kit's button and toggle too", async () => {
  const first = deferred();
  const second = deferred();
  render(
    <>
      <Button testId="k" label="连接" onClick={() => first.promise} />
      <Toggle testId="t" label="通知" checked={false} onChange={() => second.promise} />
    </>,
  );
  fireEvent.click(screen.getByTestId("k"));
  fireEvent.click(screen.getByTestId("t"));
  expect(screen.getByTestId("k")).toHaveAttribute("aria-busy", "true");
  expect(screen.getByTestId("t")).toHaveAttribute("aria-busy", "true");
  await first.settle();
  await second.settle();
  expect(screen.getByTestId("k")).toBeEnabled();
  expect(screen.getByTestId("t")).toBeEnabled();
});
