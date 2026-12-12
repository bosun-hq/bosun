import { join } from "node:path";
import { bosunHome, type Env } from "../../config.ts";
import { ManagedAcpCatalog } from "../managed-acp/catalog.ts";

export function dshCatalog(env: Env) {
  return new ManagedAcpCatalog({ file: join(bosunHome(env), "runtime-cache", "dsh-catalog.json"),
    ids: { model: "model", effort: "effort", mode: "mode" }, now: Date.now, logPrefix: "dsh" });
}
