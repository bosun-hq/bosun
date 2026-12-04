/** MCP discovery metadata. The per-session handler supplies the active run and caller identity. */
export const secretTools = [
  {
    name: "request_secret",
    description: "Ask the user for a credential. Returns the approved delivery and a request ID, or the path if the user chose a file.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["label", "reason"],
      properties: {
        label: { type: "string", minLength: 1, maxLength: 256 },
        reason: { type: "string", minLength: 1, maxLength: 4096 },
        url: { type: "string", maxLength: 2048 },
        ttlSec: { type: "integer", minimum: 1, default: 86400 },
        consumer: {
          type: ["object", "null"],
          additionalProperties: false,
          required: ["kind", "host", "header", "scheme"],
          properties: {
            kind: { const: "http" },
            host: { type: "string", description: "Exact dotted HTTPS hostname." },
            header: { type: "string" },
            scheme: { type: "string", description: "Credential prefix, such as Bearer. Use an empty string for a raw header." },
          },
        },
      },
    },
  },
  {
    name: "secret_fetch",
    description: "Make an HTTPS request through an approved credential grant for this session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["request", "method", "path"],
      properties: {
        request: { type: "string" },
        method: { enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] },
        path: { type: "string", description: "Origin-relative path, beginning with a single slash." },
        query: { type: "object", additionalProperties: { type: "string" } },
        body: { type: "string" },
      },
    },
  },
] as const;

export function toolResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], ...(isError ? { isError: true as const } : {}) };
}

export function hasOnly(input: unknown, keys: readonly string[]): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).every(key => keys.includes(key));
}

/** Native prompt/schema markers are only used to decline and publish a fixed notice. */
export function isNativeSecretPrompt(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 12) return false;
  const prompt = value as Record<string, unknown>;
  if (prompt.isSecret === true || prompt.format === "password") return true;
  const properties = prompt.properties && typeof prompt.properties === "object"
    ? Object.values(prompt.properties) : [];
  const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
  return [prompt.requestedSchema, ...questions, ...properties].some(part => isNativeSecretPrompt(part, depth + 1));
}
