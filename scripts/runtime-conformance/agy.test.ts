import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "./agy.ts";
import { compare, signature } from "./comparison.ts";

const invocation = (asked: boolean) => ({ name: "run_command", kind: "execute", asked, reported: true });

test("signature records mixed asking and counts repeated calls independently", () => {
  expect(signature([invocation(true), invocation(false)])).toEqual([
    { name: "run_command", kind: "execute", asked: 1, unasked: 1 },
  ]);
  expect(signature([invocation(true), invocation(true)])).not.toEqual(signature([invocation(true), invocation(false)]));
});

test("comparison accumulates both profiles and stops after the third round", async () => {
  let calls = 0;
  const settled = await compare(async form => ({ signature: signature([invocation(++calls <= 6 ? form : !form)]) }));
  expect(settled).toMatchObject({ rounds: 2, equal: true, variability: { empty: 2, form: 2 } });
  const different = await compare(async form => ({ signature: signature([invocation(form)]) }));
  expect(different).toMatchObject({ rounds: 3, equal: false });
  expect(different.profiles.form).toHaveLength(9);
  expect(different.emptyOnly).toHaveLength(1);
  expect(different.formOnly).toHaveLength(1);
});

test("dry mode writes signed permission, question and version-reopen case results", async () => {
  const root = await mkdtemp(join(tmpdir(), "bosun-kit-test-"));
  try {
    for (const id of ["conf-06", "conf-24-wrapped-followup", "direct", "race-and-replay", "interrupt", "mode-drift", "restart-open", "relay-off-continuation", "version-reopen"]) {
      const output = join(root, id);
      const result = await execute({ dry: true, output, only: id });
      expect(result.results[0]).toMatchObject({ id, pass: true });
      if (id === "version-reopen") expect(result.results[0]).toMatchObject({ evidence: {
        printedVersion: "1.5.25", versions: [
          { advertisement: "form", version: "1.5.26" }, { advertisement: "empty", version: "1.5.26" },
        ],
      } });
      expect(result.eligible).toBe(false);
      expect(JSON.parse(await readFile(join(output, id + ".json"), "utf8"))).toMatchObject({ id, dry: true, pass: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
