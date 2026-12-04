// Synthetic board data only. Production uses authenticated machine discovery.
import type { ModelCatalog } from "../src/models";
const efforts = [{ id: "low", label: "低" }, { id: "medium", label: "中" }, { id: "high", label: "高" }, { id: "max", label: "极高" }];
export const modelCatalogs: ModelCatalog[] = [
  { runtime: "Claude Code", version: "2.1.326", defaultModel: "opus", models: [
    { id: "opus", name: "Opus 5.5", description: "最强，适合复杂任务", efforts, defaultEffort: "medium" },
    { id: "sonnet", name: "Sonnet 5.5", description: "日常编码", efforts, defaultEffort: "medium" },
    { id: "fable", name: "Fable 5.2", description: "长上下文", efforts, defaultEffort: "high" },
    { id: "haiku", name: "Haiku 5.5", description: "最快" },
  ] },
  { runtime: "Codex", version: "0.172.0", defaultModel: "sol", models: [
    { id: "sol", name: "gpt-6.2-sol", description: "默认", efforts, defaultEffort: "high", fastOutput: true },
    { id: "astra", name: "gpt-6.2-astra", description: "推理更强，较慢", efforts, defaultEffort: "high", fastOutput: true },
    { id: "luna", name: "gpt-6.2-luna", description: "最快" },
  ] },
];

/** A 25-model Claude catalog: the first four match the board, the rest only exist to overflow the list. */
const claude = modelCatalogs[0]!;
const claudeModels = claude.models;
export const longModelCatalogs: ModelCatalog[] = [
  { ...claude, models: [
    ...claudeModels,
    ...Array.from({ length: 21 }, (_, i) => {
      const n = String(i + 5).padStart(2, "0");
      return { id: `long-${n}`, name: `Claude ${n}`, description: "目录溢出测试", efforts, defaultEffort: "medium" };
    }),
  ] },
  modelCatalogs[1]!,
];
