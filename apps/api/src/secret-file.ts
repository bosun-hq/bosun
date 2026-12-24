export async function readSecretFile(
  setting: string,
  exact = false,
  env: Record<string, string | undefined> = Bun.env,
): Promise<string | undefined> {
  const path = env[setting];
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

/**
 * Reads a private push provider credential file (regular file with no group/other
 * permission bits set) without ever surfacing file paths or secret contents.
 */
export async function readPrivateSecretFile(
  setting: string,
  exact = false,
  env: Record<string, string | undefined> = Bun.env,
): Promise<string> {
  const path = env[setting];
  if (!path) throw new Error(`Missing credential file configured by ${setting}`);
  let stat: Awaited<ReturnType<ReturnType<typeof Bun.file>["stat"]>>;
  try {
    stat = await Bun.file(path).stat();
  } catch {
    throw new Error(`Unable to read the private credential file configured by ${setting}`);
  }
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Credential file configured by ${setting} must be a private regular file (mode 0400 or 0600)`);
  }
  if (stat.size > 65_536) {
    throw new Error(`Credential file configured by ${setting} exceeds maximum size`);
  }
  try {
    const text = await Bun.file(path).text();
    const value = exact ? text : text.trim();
    if (!value) throw new Error();
    return value;
  } catch {
    throw new Error(`Unable to read the private credential file configured by ${setting}`);
  }
}
