import { readFileSync, statSync } from "node:fs";
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { isProjectId } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import type { ManagedMcpRegistration } from "./management.ts";
import type { McpOAuthRegistration } from "./oauth.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const name = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.-]{1,96}$/.test(value);
const https = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search;
  } catch {
    return false;
  }
};

function oauth(value: unknown): McpOAuthRegistration | undefined {
  if (!object(value)) return;
  const { issuer, authorizeUrl, tokenUrl, clientId, redirectMode, redirectUri, scopes, resource } = value;
  if (!https(issuer) || !https(authorizeUrl) || !https(tokenUrl) ||
      typeof clientId !== "string" || !clientId || clientId.length > 256 ||
      (redirectMode !== "local" && redirectMode !== "client") ||
      typeof redirectUri !== "string" || redirectUri.length > 2048 ||
      (resource !== undefined && !https(resource)) ||
      (scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 64 ||
        !scopes.every(scope => typeof scope === "string" && /^[!-~]{1,128}$/.test(scope))))) return;
  return { issuer, authorizeUrl, tokenUrl, clientId, redirectMode, redirectUri,
    ...(scopes !== undefined && { scopes }), ...(resource !== undefined && { resource }) };
}

/** Read the local owner's managed HTTPS registrations. Tool names in this manifest establish inventory only. */
export function readMcpRegistrations(path: string): ManagedMcpRegistration[] {
  let raw: unknown;
  try {
    if (statSync(path).size > 512 * 1024) return [];
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const servers = new Map<string, ManagedMcpRegistration>();
  for (const entry of raw.slice(0, 64)) {
    if (!object(entry) || !name(entry.name) || !https(entry.endpoint) ||
        (entry.scope !== "user" && entry.scope !== "project") ||
        (entry.scope === "project" && !isProjectId(entry.project)) ||
        !Array.isArray(entry.tools)) continue;
    const registrationOAuth = oauth(entry.oauth);
    if (entry.oauth !== undefined && !registrationOAuth) continue;
    const project = entry.scope === "project" && isProjectId(entry.project) ? entry.project : undefined;
    const scope: ManagedMcpRegistration["scope"] = entry.scope;
    const registration = {
      name: entry.name, scope, ...(project && { project }), endpoint: entry.endpoint,
      ...(registrationOAuth && { oauth: registrationOAuth }),
    };
    const id = "mcp_" + b64u(sha256(canonicalBytes(registration)));
    const tools = [...new Set(entry.tools.filter(name))].slice(0, 256)
      .map(tool => ({ id: tool, name: tool, metadataRisk: "unclassified" as const }));
    servers.set(id, { ...registration, id, tools, enforcesRules: true,
      status: entry.disabled === true ? "disabled" : registrationOAuth ? "needs_auth" : "connected" });
  }
  return [...servers.values()];
}
