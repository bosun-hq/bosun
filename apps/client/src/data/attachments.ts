// Images the client may show: only bytes it holds itself and has checked. An attachment's bytes
// arrive encrypted; once decrypted, their SHA-256 must match the hash the (signed) message carries.
// The check gives an opaque handle with a `blob:` URL of the local bytes, and only handles made
// here render as images. A URL inside a message (Markdown, HTML, a field of an item) is never
// loaded: rendering a message must not make the client reach out to the network.

export type LocalImage = { readonly url: string; readonly sha256: string; readonly bytes: number };

const verified = new WeakSet<object>();

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // `new Uint8Array(bytes)` copies into a plain ArrayBuffer (a Buffer or a view may alias a larger or shared one).
  return hex(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
}

/** Decrypted bytes checked against the hash the message names: a handle to show them, or null when
 * they do not match. */
export async function verifyAttachment(bytes: Uint8Array, expectedSha256: string, type = "application/octet-stream"): Promise<LocalImage | null> {
  // One copy, taken now: the hash and the published blob are of the same bytes, whatever the
  // caller does with its buffer meanwhile.
  // `new Uint8Array(bytes)` copies even when `bytes` is a Node `Buffer`, whose `slice()` aliases it.
  const snapshot = new Uint8Array(bytes);
  const digest = await sha256Hex(snapshot);
  if (digest !== expectedSha256.trim().toLowerCase()) return null;
  const handle: LocalImage = Object.freeze({ url: URL.createObjectURL(new Blob([snapshot], { type })), sha256: digest, bytes: snapshot.length });
  verified.add(handle);
  return handle;
}

/** A file the user picked on this device: its own bytes, hashed here. */
export async function localFile(bytes: Uint8Array, type: string): Promise<LocalImage> {
  return (await verifyAttachment(bytes, await sha256Hex(bytes), type))!;
}

/** The URL an image view may load: a verified handle's local `blob:` URL, else null (a string, an
 * object from a message, anything not made by `verifyAttachment`). */
export function localUrl(handle: unknown): string | null {
  if (!handle || typeof handle !== "object" || !verified.has(handle)) return null;
  const url = (handle as LocalImage).url;
  return url.startsWith("blob:") ? url : null;
}
