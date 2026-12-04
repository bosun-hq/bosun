const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();

function quote(value: string): string {
  // With a non-Unicode regex, valid surrogate pairs are checked as two code units.
  if (loneSurrogate.test(value)) throw new TypeError("JCS strings cannot contain lone surrogates");
  return JSON.stringify(value);
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return quote(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JCS numbers must be finite");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError("JCS requires a JSON value");
  if (ancestors.has(value)) throw new TypeError("JCS values cannot contain cycles");

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError("JCS arrays cannot contain holes");
        items.push(serialize(value[index], ancestors));
      }
      return `[${items.join(",")}]`;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("JCS requires plain JSON objects");
    }
    const object = value as Record<string, unknown>;
    // Default string sort uses UTF-16 code units. Emit keys directly so integer-like
    // keys remain in that order instead of being re-ordered by JSON.stringify.
    const members = Object.keys(object).sort().map(key =>
      `${quote(key)}:${serialize(object[key], ancestors)}`,
    );
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** RFC 8785 serialization of an already parsed JSON value. */
export function canonicalize(value: unknown): string {
  return serialize(value, new Set());
}

export function canonicalBytes(value: unknown): Uint8Array {
  return encoder.encode(canonicalize(value));
}
