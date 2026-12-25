import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SecretItem } from "@bosun/client-core";
import { SecretCard } from "./components/cards/SecretCard.tsx";

afterEach(() => {
  cleanup();
});

function secretItem(overrides: Partial<SecretItem> = {}): SecretItem {
  return {
    kind: "secret",
    id: "sec_1",
    machine: "Mac Studio",
    runtime: "Claude Code",
    label: "NPM_TOKEN",
    reason: "Publish the package",
    consumer: null,
    login: null,
    ttlHours: 1,
    state: "waiting",
    ts: 1,
    ...overrides,
  };
}

describe("SecretCard", () => {
  it("offers only the deliveries the request carries and sends the chosen one", async () => {
    const onProvide = vi.fn(async () => {});
    render(<SecretCard item={secretItem()} onProvide={onProvide} onDecline={async () => {}} />);
    // No consumer and no login on the request: only the file delivery exists.
    expect(screen.queryByTestId("secret-delivery:use")).not.toBeInTheDocument();
    expect(screen.queryByTestId("secret-delivery:runtime_login")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("secret-input:sec_1"), { target: { value: "tok_123" } });
    // Programs on that machine can read the file, so nobody but the person picks it.
    expect(screen.getByTestId("secret-submit:sec_1")).toBeDisabled();
    fireEvent.click(screen.getByTestId("secret-delivery:file"));
    fireEvent.click(screen.getByTestId("secret-submit:sec_1"));
    await waitFor(() => expect(onProvide).toHaveBeenCalledWith("sec_1", "tok_123", "file"));
    expect(screen.queryByTestId("secret-error:sec_1")).not.toBeInTheDocument();
  });

  it("shows why the machine refused, keeps waiting and drops the typed value", async () => {
    const onProvide = vi.fn(async () => {
      throw new Error("Command rejected by daemon: expired");
    });
    const onDecline = vi.fn(async () => {
      throw new Error("Command rejected by daemon: already_resolved");
    });
    render(
      <SecretCard
        item={secretItem({ consumer: { kind: "http", host: "registry.npmjs.org" } })}
        onProvide={onProvide}
        onDecline={onDecline}
      />,
    );
    const input = screen.getByTestId("secret-input:sec_1") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "tok_456" } });
    fireEvent.click(screen.getByTestId("secret-submit:sec_1"));

    const error = await screen.findByTestId("secret-error:sec_1");
    expect(onProvide).toHaveBeenCalledWith("sec_1", "tok_456", "use");
    expect(error).toHaveTextContent("expired");
    expect(error).not.toHaveTextContent("tok_456");
    expect(input.value).toBe("");
    expect(screen.getByTestId("secret-card-head:sec_1")).toHaveTextContent("等你填写");
    expect(screen.getByTestId("secret-card-head:sec_1")).not.toHaveTextContent("已保存");

    fireEvent.click(screen.getByTestId("secret-decline:sec_1"));
    await waitFor(() =>
      expect(screen.getByTestId("secret-error:sec_1")).toHaveTextContent("already_resolved"),
    );
    expect(onDecline).toHaveBeenCalledWith("sec_1");
  });

  it("labels a deleted secret as deleted, not as declined", () => {
    render(
      <SecretCard
        item={secretItem({ state: "deleted", deliveredMode: "use" })}
        onProvide={async () => {}}
        onDecline={async () => {}}
      />,
    );
    const head = screen.getByTestId("secret-card-head:sec_1");
    expect(head).toHaveTextContent("已删除");
    expect(head).not.toHaveTextContent("已拒绝");
    expect(screen.queryByTestId("secret-input:sec_1")).not.toBeInTheDocument();
  });

  it("shows the value on request, and links only to an address that names its real host", () => {
    const actions = { onProvide: async () => {}, onDecline: async () => {} };
    const { rerender } = render(<SecretCard item={secretItem({ url: "https://www.npmjs.com/settings/tokens" })} {...actions} />);
    expect(screen.getByTestId("secret-url:sec_1")).toHaveAttribute("href", "https://www.npmjs.com/settings/tokens");
    expect(screen.getByTestId("secret-url:sec_1")).toHaveTextContent("打开 www.npmjs.com");
    expect(screen.getByTestId("secret-input:sec_1")).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "显示" }));
    expect(screen.getByTestId("secret-input:sec_1")).toHaveAttribute("type", "text");
    rerender(<SecretCard item={secretItem({ url: "https://npmjs.com@evil.example" })} {...actions} />);
    expect(screen.getByTestId("secret-url:sec_1")).toHaveTextContent("地址无法确认，不提供链接");
  });
});
