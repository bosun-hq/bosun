import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SecretItem } from "@bosun/client-core";
import { SecretCard } from "./components/TimelineCards.tsx";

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
    expect(screen.queryByText("写入运行时登录")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("secret-input:sec_1"), { target: { value: "tok_123" } });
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
    expect(error).toHaveTextContent("密钥未送达");
    expect(error).toHaveTextContent("expired");
    expect(error).not.toHaveTextContent("tok_456");
    expect(input.value).toBe("");
    expect(screen.getByTestId("secret-card-head:sec_1")).toHaveTextContent("待提供");
    expect(screen.getByTestId("secret-card-head:sec_1")).not.toHaveTextContent("已加密送达");

    fireEvent.click(screen.getByTestId("secret-decline:sec_1"));
    await waitFor(() =>
      expect(screen.getByTestId("secret-error:sec_1")).toHaveTextContent("already_resolved"),
    );
    expect(onDecline).toHaveBeenCalledWith("sec_1");
    expect(screen.getByTestId("secret-error:sec_1")).toHaveTextContent("拒绝未生效");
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
});
