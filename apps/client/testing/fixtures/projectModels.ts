import type { RuntimeSummary } from "@bosun/identity";
import { FakeDataSource, type FakeOptions } from "./fake";
import type { Machine } from "../../src/data/types";

const claude: RuntimeSummary = {
  id: "claude", version: "2.1.0", login: "logged_in", accountCount: 1, limits: [],
  models: [
    { id: "claude-opus-5-5", label: "Opus 5.5", default: true, efforts: ["low", "medium", "high", "max"], defaultEffort: "medium" },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "medium", "high", "max"], defaultEffort: "medium" },
    { id: "claude-fable-5-2", label: "Fable 5.2" },
    { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  ],
};
const codex: RuntimeSummary = {
  id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, limits: [],
  models: [
    { id: "gpt-6.2-sol", label: "gpt-6.2-sol", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", fast: true },
    { id: "gpt-6.2-astra", label: "gpt-6.2-astra" },
    { id: "gpt-6-luna", label: "gpt-6-luna" },
  ],
};
/** DSH's row lists its execution profile, as a writer that runs DSH under it advertises (§11.5). */
const dsh: RuntimeSummary = { id: "dsh", version: null, login: "logged_in", accountCount: 1, limits: [], profiles: ["dsh_native_default"] };
const inventory: Record<string, RuntimeSummary[]> = {
  "mac-mini": [claude, dsh], "dev-vm": [codex], mbp: [claude],
};

/** Synthetic runtime inventory for the project and model-picker screens. DSH has only its runtime default. */
export class ProjectModelSource extends FakeDataSource {
  constructor(options: FakeOptions = {}, private readonly advertiseModels = true) {
    super(options);
  }

  override async machines(): Promise<Machine[]> {
    return (await super.machines()).map(machine => {
      const runtimes = inventory[machine.id] ?? [];
      return {
        ...machine,
        runtimes: this.advertiseModels ? runtimes : runtimes.map(({ models: _models, ...runtime }) => runtime),
      };
    });
  }
}
