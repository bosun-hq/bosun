const PRIVATE_KEY_EXTENSION = /\.(?:key|pem|p12|pfx|ppk|jks)$/;
const SSH_PRIVATE_KEY = /^id_(?:rsa|dsa|ecdsa(?:_sk)?|ed25519(?:_sk)?)$/;

export function deniedProjectComponent(component: string): boolean {
  const name = component.toLowerCase();
  return name === ".git" || name.startsWith(".env") || name === ".netrc" ||
    PRIVATE_KEY_EXTENSION.test(name) || SSH_PRIVATE_KEY.test(name);
}

export function validProjectComponent(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." &&
    !/[\\/\0]/.test(name) && !/[\uD800-\uDFFF]/u.test(name);
}

export function validProjectPath(path: unknown, allowRoot: boolean): path is string {
  if (typeof path !== "string" || Buffer.byteLength(path) > 4096) return false;
  return path === "" ? allowRoot : path.split("/").every(validProjectComponent);
}
