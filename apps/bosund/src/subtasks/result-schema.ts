import { canonicalize } from "@bosun/crypto";
import { parseTaskReturnSchema, ProtocolError, type TaskJson, type TaskReturnSchema } from "@bosun/protocol";
import { parse } from "acorn";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { RE2JS } from "re2js";

const MAX_PATTERNS = 32;
const MAX_PATTERN_LENGTH = 256;
const MAX_REF_HOPS = 16;
const MAX_RESULT_DEPTH = 64;
const MAX_EVALUATIONS = 100_000;
const VALIDATION_MS = 250;
const MAX_CACHE = 64;
const DRAFT = "https://json-schema.org/draft/2020-12/schema";
const SCHEMA_FIELDS = ["items", "contains", "additionalProperties", "unevaluatedProperties", "unevaluatedItems",
  "propertyNames", "not", "if", "then", "else", "contentSchema"] as const;
const SCHEMA_ARRAYS = ["prefixItems", "allOf", "anyOf", "oneOf"] as const;
const SCHEMA_MAPS = ["$defs", "properties", "patternProperties", "dependentSchemas"] as const;
const pointerToken = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const dictionary = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const invalidSchema = () => new ProtocolError("invalid_schema", "invalid task result schema");
const regexEngine = Object.assign((pattern: string, flags: string) => {
  const compiled = RE2JS.compile(pattern);
  return { test: (value: string) => compiled.test(value), toString: () => JSON.stringify([pattern, flags]) };
}, { code: "RE2JS.compile" });

type SchemaNode = { children: string[]; ref?: string };

function preflight(schema: TaskReturnSchema): void {
  let patterns = 0;
  const nodes = new Map<string, SchemaNode>();
  const pattern = (value: string) => {
    if (++patterns > MAX_PATTERNS || [...value].length > MAX_PATTERN_LENGTH) throw invalidSchema();
    regexEngine(value, "u");
  };
  const visit = (value: unknown, path: string): void => {
    if (typeof value !== "boolean" && !dictionary(value)) throw invalidSchema();
    const node: SchemaNode = { children: [] };
    nodes.set(path, node);
    if (typeof value === "boolean") return;
    if ("$dynamicRef" in value || "$recursiveRef" in value || "$vocabulary" in value ||
        ("$id" in value && path !== "#") || ("$schema" in value && value.$schema !== DRAFT)) throw invalidSchema();
    if ("$ref" in value) {
      if (typeof value.$ref !== "string" || (value.$ref !== "#" && !value.$ref.startsWith("#/"))) throw invalidSchema();
      node.ref = decodeURIComponent(value.$ref);
    }
    if (typeof value.pattern === "string") pattern(value.pattern);
    const child = (part: unknown, suffix: string, evaluate: boolean) => {
      const next = path + suffix;
      if (evaluate) node.children.push(next);
      visit(part, next);
    };
    for (const key of SCHEMA_FIELDS) {
      if (Object.hasOwn(value, key)) child(value[key], "/" + key, key !== "contentSchema");
    }
    for (const key of SCHEMA_ARRAYS) {
      const items = value[key];
      if (Array.isArray(items)) items.forEach((part, i) => child(part, `/${key}/${i}`, true));
    }
    for (const key of SCHEMA_MAPS) {
      const entries = value[key];
      if (!dictionary(entries)) continue;
      for (const [name, part] of Object.entries(entries)) {
        if (key === "patternProperties") pattern(name);
        child(part, `/${key}/${pointerToken(name)}`, key !== "$defs");
      }
    }
  };
  visit(schema, "#");

  const visiting = new Set<string>();
  const hops = new Map<string, number>();
  const inspect = (path: string): number => {
    const known = hops.get(path);
    if (known !== undefined) return known;
    const node = nodes.get(path);
    if (!node || visiting.has(path)) throw invalidSchema();
    visiting.add(path);
    let depth = node.ref ? inspect(node.ref) + 1 : 0;
    for (const child of node.children) depth = Math.max(depth, inspect(child));
    visiting.delete(path);
    if (depth > MAX_REF_HOPS) throw invalidSchema();
    hops.set(path, depth);
    return depth;
  };
  for (const path of nodes.keys()) inspect(path);
}

/** Instrument the trusted Ajv generator, including each collection-loop iteration.
 * Individual generated statements are charged conservatively as evaluations. */
function insertBudget(source: string): string {
  type AstNode = { type: string; start: number; body?: unknown; directive?: string };
  const points: number[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!dictionary(value) || typeof value.type !== "string") return;
    const node = value as unknown as AstNode;
    if (node.type === "BlockStatement" && Array.isArray(node.body)) {
      for (const statement of node.body as AstNode[]) {
        if (statement.directive === undefined) points.push(statement.start);
      }
    }
    Object.values(value).forEach(walk);
  };
  walk(parse(source, { ecmaVersion: "latest", allowReturnOutsideFunction: true }));
  for (const point of points.sort((a, b) => b - a)) {
    source = source.slice(0, point) + "this?.bosunValidationStep?.();" + source.slice(point);
  }
  return source;
}

const compiled = new Map<string, ValidateFunction>();

function validator(input: unknown): { schema: TaskReturnSchema; validate: ValidateFunction } {
  const schema = parseTaskReturnSchema(input);
  const key = canonicalize(schema);
  let validate = compiled.get(key);
  if (!validate) {
    try {
      preflight(schema);
      const ajv = new Ajv2020({
        strict: false, strictSchema: true, validateFormats: false, ownProperties: true, allowMatchingProperties: true,
        inlineRefs: false, passContext: true, loopEnum: 1, loopRequired: 1,
        code: { optimize: false, process: insertBudget, regExp: regexEngine },
      });
      validate = ajv.compile(schema);
    } catch {
      throw invalidSchema();
    }
    if (compiled.size >= MAX_CACHE) compiled.delete(compiled.keys().next().value!);
    compiled.set(key, validate);
  }
  return { schema, validate };
}

export function checkResultSchema(input: unknown): TaskReturnSchema {
  return validator(input).schema;
}

export function taskResultDepth(value: unknown): boolean {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 1 }];
  while (pending.length) {
    const next = pending.pop()!;
    if (next.depth > MAX_RESULT_DEPTH) return false;
    if (Array.isArray(next.value) || dictionary(next.value)) {
      for (const value of Object.values(next.value)) pending.push({ value, depth: next.depth + 1 });
    } else if (next.value !== null && typeof next.value !== "string" && typeof next.value !== "boolean" &&
        (typeof next.value !== "number" || !Number.isFinite(next.value))) return false;
  }
  return true;
}

export function validateTaskResult(schema: TaskReturnSchema, value: TaskJson): boolean {
  const { validate } = validator(schema);
  const deadline = performance.now() + VALIDATION_MS;
  let evaluations = 0;
  const bosunValidationStep = () => {
    if (++evaluations > MAX_EVALUATIONS || performance.now() >= deadline) throw new Error("validation budget");
  };
  try {
    return validate.call({ bosunValidationStep }, value) === true && performance.now() <= deadline;
  } catch {
    return false;
  }
}
