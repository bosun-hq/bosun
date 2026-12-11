// The Antigravity CLI model catalog (protocol §11.5.2): the managed-ACP observed catalog over agy's `model` and
// `thought_level` configuration options. Nothing but what one reported version said while Bosun used it is a source.
import type { ModelEffort } from "../../inventory/types.ts";
import { listedEfforts as listed, ManagedAcpCatalog, type CatalogData } from "../managed-acp/catalog.ts";
import { AGY_DIALECT } from "./dialect.ts";

export { configOption, currentValue, type CatalogSource } from "../managed-acp/catalog.ts";

export type AgyCatalogData = CatalogData;

/** The levels a `thought_level` option lists, kept only where the name equals a Bosun effort, in Bosun's order. */
export function listedEfforts(configOptions: unknown): ModelEffort[] | undefined {
  return listed(configOptions, AGY_DIALECT.config.effort);
}

type Options = ConstructorParameters<typeof ManagedAcpCatalog>[0];

export class AgyCatalog extends ManagedAcpCatalog {
  constructor(options: Omit<Options, "ids" | "logPrefix">) {
    super({ ...options, ids: AGY_DIALECT.config, logPrefix: AGY_DIALECT.logPrefix });
  }
}
