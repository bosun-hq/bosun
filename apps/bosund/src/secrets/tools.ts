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

// ── Questions a runtime asks (§10.5, Questions) ─────────────────────────────────────────────────────────────────────

/**
 * Words that mark a question as being about a credential. This is a heuristic, not a detector: it refuses harmless questions
 * that use one of the words (`SECRET_FALSE_POSITIVES`) and misses a credential asked for in other words (`SECRET_MISSES`).
 * Latin terms match whole words, singular or plural, after camelCase, snake_case, kebab-case and punctuation are split; CJK
 * terms match as substrings, since CJK text has no spaces. `PIN` alone matches only in upper case (`PIN`, `PINs`).
 */
export const SECRET_TERMS = {
  latin: [
    "password", "passwords", "passwd", "passwds", "passphrase", "passphrases", "passcode", "passcodes", "pin code", "pin codes",
    "secret", "secrets", "token", "tokens", "api key", "api keys", "apikey", "apikeys", "access key", "access keys",
    "private key", "private keys", "signing key", "signing keys", "ssh key", "ssh keys", "client secret", "client secrets",
    "credential", "credentials", "auth code", "auth codes", "authorization code", "authorization codes", "bearer", "bearers",
    "cookie", "cookies", "session id", "session ids", "otp", "otps", "totp", "totps", "2fa", "mfa", "verification code",
    "verification codes", "one-time code", "one-time codes", "recovery code", "recovery codes", "seed phrase", "seed phrases",
    "mnemonic", "mnemonics",
  ],
  upperCase: ["PIN", "PINs", "PINS"],
  cjk: ["密码", "口令", "密钥", "秘钥", "令牌", "验证码", "私钥", "凭据", "凭证", "助记词", "授权码"],
} as const;

/** Harmless questions the heuristic refuses all the same: refusing one costs a typed reply. */
export const SECRET_FALSE_POSITIVES: readonly string[] = [
  "Should I rotate the API key?",
  "Which token budget?",
  "Where should the password reset link point?",
  "Name the session cookie of the demo site",
  "Keep the secret santa feature?",
  "密码输入框要放在左边吗？",
  "How many tokens should the context window hold?",
  "Merge the two passwords screens?",
  "Rename the API keys page?",
  "Which access keys should the menu underline?",
  "Drop the third-party cookies banner?",
  "Cluster the map PINs together?",
];

/** Requests for credentials, which the heuristic refuses. */
export const SECRET_REQUESTS: readonly string[] = [
  "Enter your passwords",
  "Paste your API keys",
];

/** Credential requests the heuristic does not catch. A test asserts each one, so a change to the heuristic is seen. */
export const SECRET_MISSES: readonly string[] = [
  "What is the string you log in with?",
  "Paste the value from your authenticator app",
  "Type the long random value the dashboard showed once",
  "Which words did you write down when you set up the wallet?",
  "Enter the pin",
  "那串登录用的东西是什么？",
  "把后台只显示一次的那一长串贴过来",
];

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const phrase = (parts: string[]) => ` ${parts.join(" ")} `;
const latinPhrases = SECRET_TERMS.latin.map(term => phrase(words(term)));
const upperCaseTerms: ReadonlySet<string> = new Set(SECRET_TERMS.upperCase);

/** Whether text reads as being about a password, token or key (see `SECRET_TERMS`). */
export function isSecretText(text: string): boolean {
  const normal = text.normalize("NFKC");
  const lower = normal.toLowerCase();
  if (SECRET_TERMS.cjk.some(term => lower.includes(term))) return true;
  if (normal.split(/[^\p{L}\p{N}]+/u).some(word => upperCaseTerms.has(word))) return true;
  // Both as written and with camel case split, so `apiKey` and `PassWord` each match.
  const split = normal.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{N})(\p{Lu}\p{Ll})/gu, "$1 $2");
  return [lower, split].some(variant => {
    const found = phrase(words(variant));
    return latinPhrases.some(term => found.includes(term));
  });
}

/** Every string and property name in a value, to depth 12, judged by `isSecretText`. */
export function hasSecretText(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return isSecretText(value);
  if (!value || typeof value !== "object" || depth > 12) return false;
  return Object.entries(value).some(([key, part]) =>
    (!Array.isArray(value) && isSecretText(key)) || hasSecretText(part, depth + 1));
}

const FLAGS = ["isSecret", "secret", "sensitive"] as const;

/** An explicit marker anywhere in a form, or a credential word in the text a form puts in front of the person. */
function secretPart(value: unknown, depth: number): boolean {
  if (!value || typeof value !== "object" || depth > 12) return false;
  if (Array.isArray(value)) return value.some(part => secretPart(part, depth + 1));
  const part = value as Record<string, unknown>;
  if (Object.hasOwn(part, "format") || part.writeOnly === true || FLAGS.some(flag => part[flag] === true)) return true;
  if (part._meta && typeof part._meta === "object" && secretKey(part._meta, 0)) return true;
  if ([part.title, part.description].some(text => typeof text === "string" && isSecretText(text))) return true;
  const { properties } = part;
  if (properties && typeof properties === "object" && Object.keys(properties).some(isSecretText)) return true;
  return Object.values(part).some(child => secretPart(child, depth + 1));
}

function secretKey(value: object, depth: number): boolean {
  if (depth > 12) return false;
  return Object.entries(value).some(([key, child]) =>
    (!Array.isArray(value) && isSecretText(key)) || (!!child && typeof child === "object" && secretKey(child, depth + 1)));
}

/** The params of an `elicitation/create` request: its markers, its message and every field's names, titles and descriptions. */
export function isSecretForm(params: unknown): boolean {
  if (isNativeSecretPrompt(params)) return true;
  const message = (params as { message?: unknown } | null)?.message;
  return (typeof message === "string" && isSecretText(message)) || secretPart(params, 0);
}
