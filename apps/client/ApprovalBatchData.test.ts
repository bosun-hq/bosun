import { expect, test } from "nsh/test";
import { batchGroups, batchKey } from "./src/data/approval-batch";
import { networkApprovalLines } from "./src/data/network-approval";
import { timelineItem } from "./src/data/record-view";

function network(item: string, action: Record<string, unknown>, choices = ["approve_once", "decline"]) {
  const row = timelineItem({
    item, kind: "approval_request", status: "waiting", ts: 1,
    data: { type: "network", request: `apr_${item}`, bind: `bind_${item}`, scope: ["once"], choices, action },
  });
  if (row?.kind !== "approval") throw new Error("Expected an approval row");
  return row;
}

test("network batching uses the complete bound endpoint while each request keeps its own bind", () => {
  const first = network("one", { hosts: ["example.test"], ports: [443] });
  const same = network("two", { hosts: ["example.test"], ports: [443] });
  const otherPort = network("three", { hosts: ["example.test"], ports: [9443] });
  const otherHost = network("four", { hosts: ["cdn.example.test"], ports: [443] });
  const declineOnly = network("five", { hosts: ["example.test"], ports: [443] }, ["decline"]);
  const groups = batchGroups([first, same, otherPort, otherHost, declineOnly].map((item) => ({ owner: "thread", item })));

  expect(first.type).toBe("network");
  expect(first.network).toMatchObject({ endpoint: { host: "example.test", port: 443 } });
  expect(networkApprovalLines(otherPort)).toEqual(["example.test:9443"]);
  expect(groups.map((group) => group.scope)).toEqual(["example.test:443"]);
  expect(groups[0]?.entries.map(({ item }) => [item.request, item.approvalBind])).toEqual([
    ["apr_one", "bind_one"], ["apr_two", "bind_two"],
  ]);
  expect(networkApprovalLines(network("ipv6", { hosts: ["2001:db8::1"], ports: [443] }))).toEqual(["[2001:db8::1]:443"]);
});

test("incomplete or ambiguous network evidence cannot batch even when requests share it", () => {
  const legacy = network("legacy", { hosts: ["example.test"] });
  expect(networkApprovalLines(legacy)).toEqual(["主机：example.test", "网络端点信息不完整，需逐项审批"]);
  expect(legacy.offeredScopes).toEqual(["once"]);
  expect(legacy.rejectDecision).toBe("decline");

  const ambiguous = network("ambiguous", { hosts: ["example.test", "cdn.example.test"], ports: [443, 9443] });
  expect(networkApprovalLines(ambiguous)).toEqual(["主机：example.test、cdn.example.test", "端口：443、9443", "主机与端口对应关系不明确，需逐项审批"]);
  for (const item of [
    legacy, ambiguous, network("empty", { hosts: ["example.test"], ports: [] }),
    network("mixed", { hosts: ["example.test"], ports: [443, "9443"] }),
    network("invalid", { hosts: ["example.test"], ports: [65536] }),
    network("conflicting", { hosts: ["example.test"], ports: [443], network: { host: "example.test", port: 9443 } }),
    network("port-only", { ports: [443] }),
  ]) {
    expect(item.batchDetails).toBeUndefined();
    expect(batchKey(item)).toBeNull();
    expect(batchGroups([item, { ...item, id: "copy", request: "apr_copy", approvalBind: "bind_copy" }]
      .map((item) => ({ owner: "thread", item })))).toEqual([]);
  }
});
