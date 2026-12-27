import { expect, test } from "bun:test";
import type { MachineTaskPolicy } from "@bosun/protocol";
import type { Machine } from "../types.ts";
import { applyTaskPolicyEdit, taskPolicyProjects, taskPolicySources } from "./task-policy.ts";

const machine = (id: string) => ({ id, name: id.toUpperCase(), projects: ["a", "b", "c"].map(p => ({ id: `prj_${p}`, name: p })) }) as unknown as Machine;
const policy: MachineTaskPolicy = {
  revision: 3, cap: "auto_edit", localCap: null,
  default: { decision: "ask", maxMode: "auto_edit", runtimes: "all", projects: "all" },
  peers: [{ source: "gone", decision: "reject" }, { source: "two", decision: "accept" }],
};

test("lists every other machine, and rules of machines that are gone", () => {
  expect(taskPolicySources(policy, "one", [machine("one"), machine("two"), machine("three")])).toEqual([
    { id: "two", name: "TWO", decision: "accept" },
    { id: "three", name: "THREE" },
    { id: "gone", name: "已移除的机器", decision: "reject" },
  ]);
});

test("leaves out old enrollments, also their rules, and keeps another computer of the same name", () => {
  const named = (id: string) => ({ ...machine(id), name: "mini" });
  expect(taskPolicySources(policy, "one", [named("one"), named("two"), named("three")], new Map([["two", "one"], ["gone", "one"]]))).toEqual([
    { id: "three", name: "mini" },
  ]);
});

test("names the projects that tasks may use", () => {
  const scope = (projects: "all" | string[]) => taskPolicyProjects({ ...policy, default: { ...policy.default, projects } }, machine("one"));
  expect(scope("all")).toBe("所有已登记的项目");
  expect(scope(["prj_a", "prj_b"])).toBe("只能用 a、b");
  expect(scope(["prj_a", "prj_b", "prj_c", "prj_removed"])).toBe("只能用 a 等 3 个项目");
  expect(scope(["prj_removed"])).toBe("没有可用的项目");
});

test("a rule can be changed and forgotten", () => {
  const changed = applyTaskPolicyEdit(policy, { peer: { source: "two", decision: "reject" } });
  expect(changed).toMatchObject({ revision: 4, peers: [{ source: "gone" }, { source: "two", decision: "reject" }] });
  expect(applyTaskPolicyEdit(changed, { peer: { source: "two", decision: "default" } }).peers).toEqual([{ source: "gone", decision: "reject" }]);
});
