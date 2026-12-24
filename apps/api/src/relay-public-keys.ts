import { decodeRelayAccessKey, ed25519PublicKey } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";

type Keys = ReadonlyMap<string, Uint8Array>;
const validKid = /^[\u0021-\u007e]{1,128}$/;
const keyCount = 4;
const maxFileBytes = 16_384;

export async function loadRelayPublicKeys(path: string): Promise<Keys> {
  const file = Bun.file(path);
  if (file.size > maxFileBytes) throw new Error("Relay verification keys file is too large");
  return parseRelayPublicKeys(await file.text());
}

export function parseRelayPublicKeys(text: string): Keys {
  if (Buffer.byteLength(text) > maxFileBytes) throw new Error("Relay verification keys file is too large");
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid relay verification keys file");
  }
  const entries = Object.entries(value);
  // The file is a flat object of strings. Count object keys before JSON.parse's
  // last-value behavior can hide a duplicate signing key ID.
  if (entries.length > keyCount || [...text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*:/g)].length !== entries.length) {
    throw new Error("Invalid relay verification keys file");
  }
  return new Map(entries.map(([kid, pub]) => {
    if (!validKid.test(kid) || typeof pub !== "string") throw new Error("Invalid relay verification key");
    return [kid, decodeRelayAccessKey(pub)];
  }));
}

export class RelayPublicKeys {
  private readonly retired = new Set<string>();
  private entries = new Map<string, string>();
  private readonly signingPublicKey: string;
  private wire: { kid: string; pub: string }[] = [];

  constructor(private readonly signingKid: string, seed: Uint8Array, initial?: Keys) {
    const pub = ed25519PublicKey(seed);
    this.signingPublicKey = b64u(pub);
    if (!this.replace(initial ?? new Map([[signingKid, pub]]))) throw new Error("Invalid relay verification key set");
  }

  replace(updated: Keys): boolean {
    if (updated.size > keyCount) return false;
    const next = new Map<string, string>();
    for (const [kid, key] of updated) {
      if (!validKid.test(kid) || key.length !== 32 || this.retired.has(kid)) return false;
      const pub = b64u(key);
      const known = kid === this.signingKid ? this.signingPublicKey : this.entries.get(kid);
      if (known !== undefined && pub !== known) return false;
      next.set(kid, pub);
    }
    for (const kid of this.entries.keys()) if (!next.has(kid)) this.retired.add(kid);
    this.entries = next;
    this.wire = [...next].map(([kid, pub]) => ({ kid, pub }));
    return true;
  }

  get canSign(): boolean { return this.entries.has(this.signingKid); }
  get published(): readonly { kid: string; pub: string }[] { return this.wire; }
}
