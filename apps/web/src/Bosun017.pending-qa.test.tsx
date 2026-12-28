import React from "react";
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ApprovalItem } from "@bosun/client-core";
import { ApprovalCard } from "./components/cards/ApprovalCard.tsx";

it("a pending fourteen-line operation shows its entire text immediately without approving it", () => {
  const head = "echo " + "x".repeat(476);
  const tail = [...Array.from({length: 12}, (_,i) => "line " + (i+2)), "END_OF_EXAMPLE"];
  const command = [head, ...tail].join("\n");
  const onApprove = vi.fn(async () => {});
  const item: ApprovalItem = {
    kind:"approval", id:"ap", requestId:"ap", bindDigest:"b", type:"command", who:"Codex",
    cwd:"demo", command, reason:"", state:"pending", ts:1, scopes:["session"], canStopTurn:true,
  };
  render(<ApprovalCard item={item} onApprove={onApprove}/>);
  const text = screen.getByTestId("approval-command:ap").textContent ?? "";
  console.log({lines:command.split("\n").length, firstLine:head.length, previewChars:text.length,
    hidden:screen.queryByTestId("command-hidden:ap")?.textContent, disabled:screen.getByTestId("approve-once:ap").hasAttribute("disabled")});
  expect(onApprove).not.toHaveBeenCalled();
  expect(text.includes("END_OF_EXAMPLE")).toBe(true);
  expect(text).toBe(command);
  expect(screen.queryByTestId("command-hidden:ap")).toBeNull();
});
