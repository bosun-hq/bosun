// Canonical, unpadded base64url (protocol §2). Bun and NSH both expose
// standard base64 through atob/btoa.
export function b64u(bytes: Uint8Array): string {
  let binary = "";
  // Use chunks so encoding a large envelope cannot overflow the argument stack.
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x4000));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromB64u(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new TypeError("not base64url");
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (b64u(bytes) !== text) throw new TypeError("non-canonical base64url");
  return bytes;
}
