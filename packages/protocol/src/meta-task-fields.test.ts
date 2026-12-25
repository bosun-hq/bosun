import { expect, test } from "bun:test";
import { parseMetaBody } from "./index.ts";

const hlc = { wall: 1000, n: 0, dev: "dev_client" };
const TICKET = `tkt_${"a".repeat(8)}-${"b".repeat(4)}-4${"c".repeat(3)}-8${"d".repeat(3)}-${"e".repeat(12)}`;
const parse = (field: string, value: unknown) => parseMetaBody({ field, hlc, value }, "dev_client")?.value;

test("a task has a group and a mark that sync between devices", () => {
  expect(parse("group", "发布")).toBe("发布");
  expect(parse("group", null)).toBeNull();
  expect(() => parse("group", "x".repeat(65))).toThrow();
  expect(parse(`ticketMark:${TICKET}`, { done: true, group: "发布" })).toEqual({ done: true, group: "发布" });
  expect(() => parse(`ticketMark:${TICKET}`, { done: "yes", group: null })).toThrow();
  expect(() => parse("ticketMark:other", { done: true, group: null })).toThrow();
});
