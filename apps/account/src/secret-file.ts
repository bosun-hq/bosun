export async function readSecretFile(setting: string, exact = false): Promise<string | undefined> {
  const path = Bun.env[setting];
  if (path === undefined) return undefined;
  try {
    const file = Bun.file(path);
    if (file.size > 65_536) throw new Error();
    const text = await file.text();
    const value = exact ? text : text.trim();
    if (!value) throw new Error();
    return value;
  } catch {
    throw new Error(`Unable to read the mounted file configured by ${setting}`);
  }
}
