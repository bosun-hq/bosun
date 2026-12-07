import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  ACP_SCHEMA_TAG, AGENT_METHODS, CLIENT_NOTIFICATIONS, CLIENT_REQUESTS, ERROR_CODES, MESSAGE_CONTENT, PERMISSION_OPTIONS,
  PERMISSION_OUTCOMES, SESSION_UPDATES, STOP_REASONS, TOOL_CONTENT, TOOL_STATUSES,
} from "./acp.ts";

type Json = Record<string, any>;
const directory = join(import.meta.dir, "acp-schema", ACP_SCHEMA_TAG);
const schema: Json = await Bun.file(join(directory, "schema.json")).json();
const meta: Json = await Bun.file(join(directory, "meta.json")).json();
const defs: Json = schema.$defs;

const sorted = (values: Iterable<unknown>) => [...new Set(values)].map(String).sort();
const keys = (table: object) => sorted(Object.keys(table));
/** `const` values of a `oneOf`/`anyOf` definition, directly or under its discriminator property. */
const consts = (name: string, property?: string) =>
  sorted((defs[name].oneOf ?? defs[name].anyOf).map((variant: Json) => property ? variant.properties?.[property]?.const : variant.const)
    .filter((value: unknown) => value !== undefined && value !== null));
/** `x-method` of every variant of a request or notification union, without the extension catch-all. */
const methods = (union: string) => sorted(defs[union].properties.params.anyOf[0].anyOf
  .map((variant: Json) => defs[variant.allOf[0].$ref.split("/").at(-1)]["x-method"]).filter(Boolean));

test("every client-to-agent method of the pinned schema has one tier, and no tier names a method the schema lacks", () => {
  expect(keys(AGENT_METHODS)).toEqual(sorted([...Object.values(meta.agentMethods), ...methods("ClientNotification")]));
  expect(methods("ClientRequest").every(method => method in AGENT_METHODS)).toBe(true);
});

test("every agent-to-client request and notification has one tier", () => {
  expect(keys(CLIENT_REQUESTS)).toEqual(methods("AgentRequest"));
  expect(keys(CLIENT_NOTIFICATIONS)).toEqual(sorted([...methods("AgentNotification"), ...Object.values(meta.protocolMethods)]));
  expect(sorted([...Object.keys(CLIENT_REQUESTS), ...methods("AgentNotification")])).toEqual(sorted(Object.values(meta.clientMethods)));
});

test("every discriminator and enum value of the pinned schema has one tier", () => {
  expect(keys(SESSION_UPDATES)).toEqual(consts("SessionUpdate", "sessionUpdate"));
  expect(keys(MESSAGE_CONTENT)).toEqual(consts("ContentBlock", "type"));
  expect(keys(TOOL_CONTENT)).toEqual(consts("ToolCallContent", "type"));
  expect(keys(STOP_REASONS)).toEqual(consts("StopReason"));
  expect(keys(PERMISSION_OPTIONS)).toEqual(consts("PermissionOptionKind"));
  expect(keys(PERMISSION_OUTCOMES)).toEqual(consts("RequestPermissionOutcome", "outcome"));
  expect(keys(TOOL_STATUSES)).toEqual(consts("ToolCallStatus"));
  expect(keys(ERROR_CODES)).toEqual(consts("ErrorCode"));
});

test("every tier entry gives a reason", () => {
  for (const table of [AGENT_METHODS, CLIENT_REQUESTS, CLIENT_NOTIFICATIONS, SESSION_UPDATES, MESSAGE_CONTENT, TOOL_CONTENT,
    PERMISSION_OPTIONS, PERMISSION_OUTCOMES, TOOL_STATUSES, STOP_REASONS, ERROR_CODES]) {
    for (const [name, [, reason]] of Object.entries(table)) expect(`${name}: ${reason}`).toMatch(/: \S.{8,}/);
  }
});

test("the vendored files match the checksums in their README", async () => {
  const readme = await Bun.file(join(directory, "README.md")).text();
  expect(readme).toContain(`Tag: \`${ACP_SCHEMA_TAG}\``);
  for (const file of ["schema.json", "meta.json", "LICENSE"]) {
    const listed = readme.match(new RegExp(`\\| \`${file.replace(".", "\\.")}\` \\| \`([0-9a-f]{64})\` \\|`))?.[1];
    const actual = createHash("sha256").update(await Bun.file(join(directory, file)).bytes()).digest("hex");
    expect([file, actual]).toEqual([file, listed!]);
  }
});
