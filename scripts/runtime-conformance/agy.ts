import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LISTED } from "../../apps/bosund/src/adapters/agy/questions.fixture.ts";
import { flowCases, permissionCases } from "./cases.ts";
import { compare } from "./comparison.ts";
import { ConformanceRunError, runCase, sanitizeDiagnosticCode, type ConformanceFailureDiagnostic } from "./harness.ts";
import { readVersion } from "./launch.ts";

export const KIT = "agy-questions-v3";

function failureDiagnostic(error: unknown): ConformanceFailureDiagnostic {
  if (error instanceof ConformanceRunError) return error.diagnostic;
  return {
    stage: "setup",
    durationMs: 0,
    errorClass: sanitizeDiagnosticCode(error instanceof Error ? error.name : "Error") ?? "Error",
    errorKind: "unexpected_error",
  };
}

export async function execute(options: { dry: boolean; binary?: string; output: string; only?: string }) {
  const binary = options.dry ? undefined : options.binary ?? Bun.which("agy");
  if (!options.dry && !binary) throw new Error("An installed Antigravity CLI is required.");
  const version = binary ? await readVersion(binary) : LISTED;

  const cases = [...permissionCases, ...flowCases].filter(test => !options.only || options.only === test.id);
  if (!cases.length) throw new Error("Unknown case.");
  await mkdir(options.output, { mode: 0o700 });
  const results = [];
  for (const test of cases) {
    const run = (advertised: boolean) => runCase(test, { ...(binary && { binary }), dry: options.dry, version, advertised });
    let result;
    try {
      if (test.gate === "K1") {
        const comparison = await compare(async advertised => {
          try {
            return await run(advertised);
          } catch (error) {
            // Keep the round and its other runs when one launch or turn fails, with safe failure diagnostics.
            return { signature: [], shapes: [], problems: ["run_failed"], failure: failureDiagnostic(error) };
          }
        });
        const runs = [...comparison.profiles.empty, ...comparison.profiles.form];
        const pass = comparison.equal && runs.every(run => !run.shapes.length && !run.problems.length);
        result = { id: test.id, gate: "K1/K2", pass, ...comparison };
      } else {
        const evidence = await run(true);
        const allowed = [
          ...(test.action === "secret" ? ["form_secret"] : []),
          ...(test.action === "over-cap" ? ["form_too_many"] : []),
          ...(options.dry && test.action === "repeat" ? ["repeat_form"] : []),
          ...(options.dry && test.action === "permission" ? ["question_permission"] : []),
        ];
        const pass = evidence.problems.length === 0 && evidence.shapes.every(shape => allowed.includes(shape));
        result = { id: test.id, gate: test.gate, pass, evidence };
      }
    } catch (error) {
      // Runtime exceptions can carry a provider response. Only report safe sanitized failure metadata.
      const failure = failureDiagnostic(error);
      result = { id: test.id, gate: test.gate, pass: false, error: failure.errorClass, failure };
    }
    results.push(result);
    await writeFile(join(options.output, test.id + ".json"), JSON.stringify({ version, kit: KIT, dry: options.dry, ...result }, null, 2) + "\n", { mode: 0o600 });
  }
  const passed = results.filter(result => result.pass).length;
  const complete = !options.only;
  const eligible = !options.dry && complete && passed === results.length;
  const questions = {
    version, kit: KIT, cases: results.map(({ id, gate, pass }) => ({ id, gate, pass })),
    rounds: Object.fromEntries(results.filter(result => "rounds" in result).map(result => [result.id, result.rounds])),
    signatures: Object.fromEntries(results.flatMap(result => "profiles" in result && result.profiles ? [[result.id, {
      empty: result.profiles.empty.map(run => run.signature), form: result.profiles.form.map(run => run.signature),
    }]] : [])),
  };
  await writeFile(join(options.output, "result.json"), JSON.stringify({ dry: options.dry, complete, eligible, questions }, null, 2) + "\n", { mode: 0o600 });
  const failures = results.filter(result => !result.pass).map(result => result.id);
  const direct = results.find(result => result.id === "direct");
  const content = direct && "evidence" in direct && direct.evidence;
  const contentNote = content ? ` Completed question updates with content: ${content.completedQuestionUpdatesWithContent}/${content.completedQuestionUpdates}.` : "";
  const summary = `Antigravity CLI ${version}, ${KIT} (${options.dry ? "fixture" : "live"}): ${passed}/${results.length} passed. Version admission ${eligible ? "passed" : "pending"}.` +
    contentNote + (failures.length ? ` Failed cases: ${failures.join(", ")}.` : "");
  await writeFile(join(options.output, "release-note.txt"), summary + "\n", { mode: 0o600 });
  return { summary, results, passed, eligible };
}

if (import.meta.main) {
  const { parseArgs } = await import("node:util");
  try {
    const { values } = parseArgs({ options: { dry: { type: "boolean" }, agy: { type: "string" },
      output: { type: "string", default: "agy-conformance-results" }, case: { type: "string" } } });
    if (values.dry && values.agy) throw new Error("Use either --dry or --agy.");
    const result = await execute({ dry: values.dry ?? false, ...(values.agy && { binary: values.agy }), output: values.output!, ...(values.case && { only: values.case }) });
    console.log(result.summary);
    if (result.passed !== result.results.length) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Conformance setup failed.");
    process.exitCode = 1;
  }
}
