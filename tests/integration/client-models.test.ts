import { expect, test } from "bun:test";
import type { ModelEffort } from "@bosun/identity";
import { chooseModel, newThreadPreference, runtimeCatalogs, validChoice, withDefaultEffort, type ModelChoice } from "../../apps/client/src/models.ts";

function codexCatalog(defaultEffort: ModelEffort, efforts: ModelEffort[] = ["low", "medium", "high"]) {
  return runtimeCatalogs({ id: "mini", name: "Fixture Mini", online: true, lastSeen: "", runtimes: [
    { id: "codex", version: "fixture", healthy: true, accountCount: 1, limits: [], login: "logged_in", models: [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", default: true, efforts, defaultEffort },
      { id: "codex-other", label: "Other model", efforts: ["low", "high"], defaultEffort: "low" },
    ] },
  ] }, ["Codex"])[0]!;
}

test("new threads start or switch to Medium when the selected model advertises Low", () => {
  const catalog = codexCatalog("low");
  const [sol, previous] = catalog.models;
  const prior = chooseModel(catalog, previous!);
  const medium: ModelChoice = { runtime: "Codex", model: "gpt-6.2-sol", effort: "medium" };

  expect(prior.effort).toBe("low");
  expect(chooseModel(catalog, sol!, prior)).toEqual(medium);
  expect(validChoice([catalog])).toEqual(medium);
  expect(validChoice([{ ...catalog, models: [sol!] }], prior)).toEqual(medium);
});

test("a valid saved effort still applies to the same model and to an existing thread's model switch", () => {
  const catalog = codexCatalog("low");
  const [sol, previous] = catalog.models;
  const saved: ModelChoice = { runtime: "Codex", model: sol!.id, effort: "low" };

  expect(validChoice([catalog], saved)).toEqual(saved);
  expect(chooseModel(catalog, sol!, saved)).toEqual(saved);
  expect(chooseModel(catalog, sol!, chooseModel(catalog, previous!), true)).toEqual(saved);
});

test("the advertised effort is used when Medium is absent", () => {
  expect(validChoice([codexCatalog("high", ["low", "high"])])).toEqual({
    runtime: "Codex", model: "gpt-6.2-sol", effort: "high",
  });
});

test("existing threads still use the catalog default when their effort is unknown", () => {
  const catalog = codexCatalog("low");
  const [sol] = catalog.models;
  const unknown: ModelChoice = { runtime: "Codex", model: sol!.id };
  expect(withDefaultEffort([catalog], unknown, true)).toEqual({ ...unknown, effort: "low" });
  expect(chooseModel(catalog, sol!, undefined, true)).toEqual({ ...unknown, effort: "low" });
});

test("sending a thread without an effort choice remembers only the model", () => {
  const lowOnlyCatalog = codexCatalog("low", ["low", "high"]);
  const chosen = validChoice([lowOnlyCatalog])!;
  const saved = newThreadPreference(chosen);
  expect(saved).toEqual({ runtime: "Codex", model: "gpt-6.2-sol" });
  const catalog = codexCatalog("low");
  expect(validChoice([catalog], saved)).toEqual({ ...saved, effort: "medium" });
  const picked = newThreadPreference(chosen, saved, true);
  expect(newThreadPreference(validChoice([catalog], picked)!, picked)).toEqual(chosen);
});
