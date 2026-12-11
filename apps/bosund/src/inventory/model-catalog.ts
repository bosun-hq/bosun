import { claudeLaunchEnv } from "../adapters/claude/launch.ts";
import { type Env, userHome } from "../config.ts";
import { spawnProject } from "../project-spawn.ts";
import { MODEL_EFFORTS, type RuntimeModel } from "./types.ts";
import { descriptor } from "../runtimes/registry.ts";
import type { CLAUDE } from "../runtimes/claude.ts";
import type { CODEX } from "../runtimes/codex.ts";

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (!normalized || /[\u0000-\u001f\u007f]/u.test(normalized)) return undefined;
  return normalized.slice(0, max);
}

/** A runtime whose catalog Bosun reads from its SDK initialization or its app-server model list. */
export type CatalogRuntime = typeof CLAUDE.id | typeof CODEX.id;

function model(raw: Json, source: "sdk_init" | "app_server_list"): RuntimeModel | undefined {
  const sdk = source === "sdk_init";
  const id = sdk ? raw.value : raw.model;
  const label = text(raw.displayName, 40);
  if (typeof id !== "string" || !id || /[\s\u0000-\u001f\u007f]/u.test(id) || !label) return undefined;
  const description = text(raw.description, 80);
  const sources = sdk
    ? raw.supportedEffortLevels
    : Array.isArray(raw.supportedReasoningEfforts)
      ? raw.supportedReasoningEfforts.map(value => object(value)?.reasoningEffort)
      : undefined;
  const efforts = MODEL_EFFORTS.filter(effort => Array.isArray(sources) && sources.includes(effort));
  const defaultEffort = efforts.find(effort => effort === (
    sdk ? raw.defaultEffort : raw.defaultReasoningEffort
  ));
  const fast = sdk
    ? raw.supportsFastMode === true
    : Array.isArray(raw.serviceTiers)
      ? raw.serviceTiers.some(tier => {
        const id = object(tier)?.id;
        return id === "fast" || id === "priority";
      })
      : Array.isArray(raw.additionalSpeedTiers) && raw.additionalSpeedTiers.includes("fast");
  return {
    id, label,
    ...(description && { description }),
    ...((sdk ? id === "default" : raw.isDefault === true) && { default: true }),
    ...(efforts.length > 0 && { efforts }),
    ...(defaultEffort && { defaultEffort }),
    ...(fast && { fast: true }),
  };
}

export function normalizeModelCatalog(raw: unknown, runtime: CatalogRuntime): RuntimeModel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const source = descriptor(runtime)!.catalog as "sdk_init" | "app_server_list";
  const models: RuntimeModel[] = [];
  const ids = new Set<string>();
  for (const value of raw) {
    const row = object(value);
    if (!row) return undefined;
    if (source === "app_server_list" && row.hidden === true) continue;
    const normalized = model(row, source);
    if (!normalized || ids.has(normalized.id)) return undefined;
    ids.add(normalized.id);
    models.push(normalized);
  }
  const first = models[0];
  if (!first) return undefined;
  const advertisedDefault = models.find(row => row.default);
  if (source === "sdk_init" && !advertisedDefault) return undefined;
  // Discovery needs one picker default. Prefer the first native default, then the first visible model.
  const selected = advertisedDefault ?? first;
  const visible = models.slice(0, 32);
  if (!visible.includes(selected)) visible[31] = selected;
  return visible.map(({ default: _, ...row }) => row.id === selected.id ? { ...row, default: true } : row);
}

const CLAUDE_INITIALIZE_ID = "bosun_model_catalog";
const CLAUDE_SETTINGS_ID = "bosun_effort_settings";
const CLAUDE_CATALOG_REQUESTS = [
  { request_id: CLAUDE_INITIALIZE_ID, request: { subtype: "initialize", hooks: {}, sdkMcpServers: [] } },
  { request_id: CLAUDE_SETTINGS_ID, request: { subtype: "get_settings" } },
].map(request => JSON.stringify({ type: "control_request", ...request }) + "\n").join("");

function effortRank(value: unknown): number {
  return MODEL_EFFORTS.findIndex(effort => effort === value);
}

function canonicalClaudeModel(value: string): string {
  const id = value.trim().toLowerCase().replace(/\[1m\]$/u, "");
  return id.match(/claude-[a-z]+(?:-\d+)+/u)?.[0].replace(/-\d{8}$/u, "") ?? id;
}

function capClaudeEfforts(catalog: Json | undefined, settings: Json | undefined): unknown {
  const models = catalog?.models;
  if (!Array.isArray(models) || !settings) return models;
  const aliases = new Map<string, string>();
  for (const entry of models) {
    const row = object(entry);
    const appliedModel = row?.value === "default" ? object(settings.applied)?.model : undefined;
    const resolved = row?.resolvedModel ?? appliedModel;
    if (typeof row?.value === "string" && typeof resolved === "string") {
      aliases.set(canonicalClaudeModel(row.value), canonicalClaudeModel(resolved));
    }
  }
  const modelKey = (id: string) => {
    const canonical = canonicalClaudeModel(id);
    return aliases.get(canonical) ?? canonical;
  };
  const parseSource = (raw: unknown) => {
    const source = object(raw);
    const maximum = effortRank(source?.maxEffortLevel);
    const byModel = new Map<string, number>();
    for (const [id, model] of Object.entries(object(source?.modelSettings) ?? {})) {
      const rank = effortRank(object(model)?.maxEffortLevel);
      if (rank < 0) continue;
      const key = modelKey(id);
      byModel.set(key, Math.min(rank, byModel.get(key) ?? rank));
    }
    return { maximum, byModel };
  };
  const sources = Array.isArray(settings.sources)
    ? settings.sources.map(row => parseSource(object(row)?.settings))
      .filter(source => source.maximum >= 0 || source.byModel.size > 0)
    : [];
  if (!sources.length) sources.push(parseSource(settings.effective));

  return models.map(entry => {
    const row = object(entry);
    if (typeof row?.value !== "string" || !Array.isArray(row.supportedEffortLevels)) return entry;
    const supported = row.supportedEffortLevels;
    const key = modelKey(row.value);
    let cap = MODEL_EFFORTS.length - 1;
    for (const source of sources) {
      // A model override replaces the maximum from its own source. Sources combine by minimum.
      const rank = source.byModel.get(key) ?? source.maximum;
      if (rank >= 0) cap = Math.min(cap, rank);
    }
    const efforts = MODEL_EFFORTS.filter((effort, rank) => rank <= cap && supported.includes(effort));
    return { ...row, supportedEffortLevels: efforts,
      defaultEffort: effortRank(row.defaultEffort) > cap ? efforts.at(-1) : row.defaultEffort };
  });
}

export type ClaudeModelReader = (binary: string, env: Env, timeoutMs: number) => Promise<unknown>;

/** The installed CLI advertises its model picker during SDK initialization, before any user turn. */
export const readClaudeModels: ClaudeModelReader = async (binary, env, timeoutMs) => {
  const child = spawnProject({ cmd: [
    binary, "--print", "--bare", "--verbose", "--input-format", "stream-json",
    "--output-format", "stream-json", "--no-session-persistence", "--strict-mcp-config",
  ],
    cwd: userHome(env), env: claudeLaunchEnv(env),
    stdin: Buffer.from(CLAUDE_CATALOG_REQUESTS), stdout: "pipe", stderr: "ignore",
  });
  const reader = child.stdout.getReader();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    void reader.cancel().catch(() => {});
  }, timeoutMs);
  const decoder = new TextDecoder();
  let pending = "";
  let bytes = 0;
  let catalog: Json | undefined;
  let settings: Json | undefined;
  let settingsAnswered = false;
  try {
    await child.launched;
    while (true) {
      const part = await reader.read();
      if (part.done) return capClaudeEfforts(catalog, settings);
      bytes += part.value.byteLength;
      if (bytes > 256 * 1024) return catalog?.models;
      pending += decoder.decode(part.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const message = object(JSON.parse(line));
        const reply = object(message?.response);
        if (message?.type !== "control_response" || !reply) continue;
        if (reply.request_id === CLAUDE_INITIALIZE_ID) {
          if (reply.subtype !== "success") return undefined;
          catalog = object(reply.response);
          if (!catalog) return undefined;
        } else if (reply.request_id === CLAUDE_SETTINGS_ID) {
          settingsAnswered = true;
          if (reply.subtype === "success") settings = object(reply.response);
        }
        if (catalog && settingsAnswered) return capClaudeEfforts(catalog, settings);
      }
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGKILL");
    await reader.cancel().catch(() => {});
    await child.exited.catch(() => {});
  }
};
