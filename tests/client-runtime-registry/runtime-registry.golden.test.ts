// Everything the client decides per runtime, for the four runtime ids and an unknown one: labels, icons and colours,
// picker and settings order, which controls offer a runtime, availability, usage titles, profiles and consent, unknown
// headers and typed or generic approval cards. Every value comes from calling the client's own functions and drawing its
// own components (collect.ts). The snapshot pins behaviour across the runtime registry refactor: a change to it is a
// change a person would see, and must be intended.
import { expect, test } from "bun:test";
import { join } from "node:path";

const run = () => {
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, "golden-main.ts")], {
    env: { ...process.env, TZ: "UTC" }, stdout: "pipe", stderr: "pipe",
  });
  if (out.exitCode !== 0) throw new Error(`golden collection failed:\n${out.stderr.toString()}`);
  return JSON.parse(out.stdout.toString()) as Record<string, unknown>;
};

/** JSON on as few lines as stay readable: a value that fits is written on one line. Key order is the client's own. */
function lines(value: unknown, indent = ""): string {
  const flat = JSON.stringify(value);
  if (flat.length <= 160 || value === null || typeof value !== "object") return flat;
  const deeper = `${indent}  `;
  const entries = Array.isArray(value) ? value.map(entry => lines(entry, deeper))
    : Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}: ${lines(entry, deeper)}`);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  return `${open}\n${entries.map(entry => deeper + entry).join(",\n")}\n${indent}${close}`;
}

const golden = run();

test.each(Object.keys(golden))("%s", section => {
  expect(lines(golden[section])).toMatchSnapshot();
});

test("every section was collected", () => {
  expect(Object.keys(golden)).toMatchSnapshot();
});
