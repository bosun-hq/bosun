import { expect, test } from "bun:test";
import {
  encodeTaskJson, TASK_OUTPUT_VALUE_BYTES, type TaskJson, type TaskReturnSchema,
} from "@bosun/protocol";
import { runArgv } from "../exec.ts";
import { checkResultSchema, taskResultDepth, validateTaskResult } from "./result-schema.ts";

function nestedValue(depth: number): TaskJson {
  let value: TaskJson = null;
  for (let i = 1; i < depth; i++) value = [value];
  return value;
}

function nestedSchema(depth: number): TaskReturnSchema {
  let schema: TaskReturnSchema = true;
  for (let i = 1; i < depth; i++) schema = { not: schema };
  return schema;
}

test("validates ordinary JSON, including null, without coercion", () => {
  const schema = checkResultSchema({
    type: "object", required: ["count", "optional", "label"], additionalProperties: false,
    properties: {
      count: { type: "integer", minimum: 1 },
      optional: { type: "null" },
      label: { type: "string", format: "email" },
    },
  });
  expect(validateTaskResult(schema, { count: 1, optional: null, label: "format is an annotation" })).toBe(true);
  expect(validateTaskResult(schema, { count: "1", optional: null, label: "x" })).toBe(false);
  expect(validateTaskResult(schema, { count: 1, label: "x" })).toBe(false);
  expect(validateTaskResult(checkResultSchema({ type: "null" }), null)).toBe(true);
  expect(validateTaskResult(checkResultSchema(true), false)).toBe(true);
  expect(validateTaskResult(checkResultSchema(false), null)).toBe(false);
});

test("enforces depth, node count, and canonical document and value size limits", () => {
  expect(checkResultSchema(nestedSchema(32))).toBeDefined();
  expect(() => checkResultSchema(nestedSchema(33))).toThrow(expect.objectContaining({ code: "invalid_schema" }));
  expect(() => checkResultSchema({ enum: Array(1_999).fill(null) })).toThrow(expect.objectContaining({ code: "invalid_schema" }));
  const schemaOverhead = JSON.stringify({ title: "" }).length;
  const title = "🧭".repeat(32_000 - schemaOverhead);
  expect(checkResultSchema({ title })).toBeDefined();
  expect(() => checkResultSchema({ title: title + "x" })).toThrow(expect.objectContaining({ code: "too_large" }));

  expect(taskResultDepth(nestedValue(64))).toBe(true);
  expect(taskResultDepth(nestedValue(65))).toBe(false);
  expect(() => encodeTaskJson(nestedValue(65))).toThrow(expect.objectContaining({ code: "result_invalid" }));
  const longestResult = "x".repeat(TASK_OUTPUT_VALUE_BYTES - 2);
  expect(encodeTaskJson(longestResult).byteLength).toBe(TASK_OUTPUT_VALUE_BYTES);
  expect(() => encodeTaskJson(longestResult + "x")).toThrow(expect.objectContaining({ code: "too_large" }));
});

function referenceChain(hops: number): TaskReturnSchema {
  const definitions: Record<string, TaskJson> = {};
  for (let i = 0; i < hops; i++) {
    definitions[`node${i}`] = i === hops - 1 ? { type: "number" } : { $ref: `#/$defs/node${i + 1}` };
  }
  return { $defs: definitions, $ref: "#/$defs/node0" };
}

test("resolves local escaped pointers and rejects cycles, remote refs, and long reference chains", () => {
  const local = checkResultSchema({
    $defs: { "slash/type": { type: "integer" }, "tilde~type": { $ref: "#/$defs/slash~1type" } },
    $ref: "#/$defs/tilde~0type",
  });
  expect(validateTaskResult(local, 7)).toBe(true);
  expect(validateTaskResult(local, "7")).toBe(false);
  expect(validateTaskResult(checkResultSchema(referenceChain(16)), 7)).toBe(true);
  for (const invalid of [
    { $ref: "#" },
    { properties: { next: { $ref: "#" } } },
    { $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } } },
    { $ref: "#/$defs/missing" },
    { $ref: "https://example.invalid/schema.json" },
    { $dynamicRef: "#anchor" },
    { $recursiveRef: "#" },
    referenceChain(17),
  ]) expect(() => checkResultSchema(invalid)).toThrow(expect.objectContaining({ code: "invalid_schema" }));
});

test("uses the linear regex engine for nested quantifiers during schema admission and validation", async () => {
  // A backtracking-engine regression must not be able to hang this test process.
  const validator = JSON.stringify(new URL("./result-schema.ts", import.meta.url).href);
  const source = `
    import { checkResultSchema, validateTaskResult } from ${validator};
    const schema = checkResultSchema({ type: "string", pattern: "(a+)+$" });
    if (!validateTaskResult(schema, "aaa") || validateTaskResult(schema, "a".repeat(40_000) + "!")) process.exit(1);
    const key = "a".repeat(4_096) + "!";
    const properties = checkResultSchema({
      type: "object", properties: { [key]: { type: "null" } },
      patternProperties: { "(a+)+$": { type: "integer" } }, additionalProperties: false,
    });
    if (!validateTaskResult(properties, { [key]: null, aaa: 1 }) ||
        validateTaskResult(properties, { [key]: null, aaa: "1" })) process.exit(2);
  `;
  const result = await runArgv([process.execPath, "-e", source], { timeoutMs: 2_500 });
  expect(result).toMatchObject({ timedOut: false, exitCode: 0 });
});

test("rejects unsupported patterns and bounds both pattern locations", () => {
  const invalid = [
    { pattern: "^(a+)\\1$" },
    { pattern: "a".repeat(257) },
    { patternProperties: { ["a".repeat(257)]: true } },
    { pattern: "a", patternProperties: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`p${i}`, true])) },
  ];
  for (const schema of invalid) {
    expect(() => checkResultSchema(schema)).toThrow(expect.objectContaining({ code: "invalid_schema" }));
  }
  const names = checkResultSchema({ patternProperties: { "^key": { type: "integer" } }, additionalProperties: false });
  expect(validateTaskResult(names, { key_one: 5 })).toBe(true);
  expect(validateTaskResult(names, { other: 5 })).toBe(false);
});

test("charges collection comparisons against the validation budget", () => {
  const unique = checkResultSchema({ type: "array", uniqueItems: true });
  const records = Array.from({ length: 650 }, (_, i) => ({ key: i }));
  expect(validateTaskResult(unique, records.slice(0, 10))).toBe(true);
  expect(validateTaskResult(unique, records)).toBe(false);
  expect(validateTaskResult(unique, [records[0]!, records[0]!])).toBe(false);

  const choices = Array.from({ length: 301 }, (_, i) => i);
  const enums = checkResultSchema({ type: "array", items: { enum: choices } });
  expect(validateTaskResult(enums, Array(600).fill(0))).toBe(true);
  expect(validateTaskResult(enums, Array(600).fill(choices.at(-1)!))).toBe(false);
});
