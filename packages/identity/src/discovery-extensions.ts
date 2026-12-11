import type { RuntimeBillingSnapshot, RuntimeQuotaSnapshot } from "@bosun/protocol";

function skipWhitespace(text: string, at: number): number {
  while (/\s/.test(text.charAt(at))) at++;
  return at;
}

function skipString(text: string, at: number): number {
  for (at++; at < text.length; at++) {
    if (text[at] === '"') return at + 1;
    if (text[at] === "\\") at++;
  }
  return at;
}

function skipValue(text: string, at: number): number {
  if (text[at] === '"') return skipString(text, at);
  if (text[at] !== "{" && text[at] !== "[") {
    while (at < text.length && !/[,\]}\s]/.test(text.charAt(at))) at++;
    return at;
  }
  let depth = 1;
  while (depth > 0 && ++at < text.length) {
    const char = text[at];
    if (char === '"') at = skipString(text, at) - 1;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
  }
  return at + 1;
}

/** Walk direct members of an object in JSON that has already passed JSON.parse. Nested values are skipped iteratively. */
function* objectMembers(text: string, start: number): Generator<[key: string, valueAt: number]> {
  if (text[start] !== "{") return;
  let at = skipWhitespace(text, start + 1);
  while (text[at] === '"') {
    const keyEnd = skipString(text, at);
    const key = JSON.parse(text.slice(at, keyEnd)) as string;
    const valueAt = skipWhitespace(text, skipWhitespace(text, keyEnd) + 1);
    yield [key, valueAt];
    const separator = skipWhitespace(text, skipValue(text, valueAt));
    if (text[separator] !== ",") return;
    at = skipWhitespace(text, separator + 1);
  }
}

function hasDuplicateMembers(text: string, start: number): boolean {
  const seen = new Set<string>();
  for (const [key] of objectMembers(text, start)) {
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * Whether each member along each of `paths` appears at most once in its object, for JSON that has already passed
 * JSON.parse. JSON.parse keeps only the last of a repeated key, so a repeated one makes the value ambiguous.
 */
export function hasUniqueJsonMembers(text: string, paths: readonly (readonly string[])[]): boolean {
  return paths.every(path => {
    let at = skipWhitespace(text, 0);
    for (const name of path) {
      let found: number | undefined;
      for (const [key, valueAt] of objectMembers(text, at)) {
        if (key !== name) continue;
        if (found !== undefined) return false;
        found = valueAt;
      }
      if (found === undefined) return true;
      at = found;
    }
    return true;
  });
}

/** JSON.parse retains only the last value. Check keys in the authenticated raw inventory, bounded by its ciphertext cap. */
export function readInventoryRuntimeBilling(text: string, billing: RuntimeBillingSnapshot): RuntimeBillingSnapshot | undefined {
  let start: number | undefined;
  for (const [key, valueAt] of objectMembers(text, skipWhitespace(text, 0))) {
    if (key !== "runtimeBilling") continue;
    if (start !== undefined) return;
    start = valueAt;
  }
  if (start === undefined) return;

  const snapshot = { ...billing };
  const seen = new Set<string>();
  for (const [key, valueAt] of objectMembers(text, start)) {
    if (key === "v" && seen.has(key)) return;
    if (key === "claude" || key === "codex") {
      if (snapshot[key] && (seen.has(key) || hasDuplicateMembers(text, valueAt))) delete snapshot[key];
    } else if (key !== "v") continue;
    seen.add(key);
  }
  return snapshot.claude || snapshot.codex ? snapshot : undefined;
}

function* arrayMembers(text: string, start: number): Generator<number> {
  let at = skipWhitespace(text, start + 1);
  while (text[at] !== "]") {
    yield at;
    const separator = skipWhitespace(text, skipValue(text, at));
    if (text[separator] !== ",") return;
    at = skipWhitespace(text, separator + 1);
  }
}

function hasNestedDuplicateMembers(text: string, start: number): boolean {
  const pending = [start];
  while (pending.length) {
    const at = pending.pop()!;
    if (text[at] === "[") {
      for (const valueAt of arrayMembers(text, at)) pending.push(valueAt);
    } else if (text[at] === "{") {
      const seen = new Set<string>();
      for (const [key, valueAt] of objectMembers(text, at)) {
        if (seen.has(key)) return true;
        seen.add(key);
        pending.push(valueAt);
      }
    }
  }
  return false;
}

/** Reject ambiguous extensions and independently discard runtime rows with duplicate members. */
export function readInventoryRuntimeQuota(text: string, quota: RuntimeQuotaSnapshot | undefined): {
  unambiguousCapability: boolean;
  quota?: RuntimeQuotaSnapshot;
} {
  let capabilityCount = 0;
  let quotaCount = 0;
  let start = 0;
  for (const [key, valueAt] of objectMembers(text, skipWhitespace(text, 0))) {
    if (key === "runtimeQuotaV1") capabilityCount++;
    if (key === "runtimeQuota") {
      quotaCount++;
      start = valueAt;
    }
  }
  const unambiguousCapability = capabilityCount === 1;
  if (!quota || quotaCount !== 1) return { unambiguousCapability };
  const snapshot = { ...quota };
  const seen = new Set<string>();
  for (const [key, valueAt] of objectMembers(text, start)) {
    if (key === "v" && seen.has(key)) return { unambiguousCapability };
    if (key === "claude" || key === "codex") {
      if (snapshot[key] && (seen.has(key) || hasNestedDuplicateMembers(text, valueAt))) delete snapshot[key];
    } else if (key !== "v") continue;
    seen.add(key);
  }
  return { unambiguousCapability, ...(snapshot.claude || snapshot.codex ? { quota: snapshot } : {}) };
}
