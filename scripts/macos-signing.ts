import { join } from "node:path";

export const identityVariable = "BOSUN_MACOS_SIGNING_IDENTITY";
export const codesign = "/usr/bin/codesign";

type Run = (argv: string[]) => Promise<string>;

export async function signingIdentity(pin: string | undefined, run: Run) {
  const fingerprint = pin?.trim().toUpperCase();
  if (!fingerprint || !/^[A-F0-9]{40}$/.test(fingerprint)) {
    throw new Error(`Set ${identityVariable} to the approved signing certificate's 40-digit SHA-1 fingerprint. See docs/packaging.md.`);
  }
  const identities = await run(["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"]);
  const identity = identities.split(/\r?\n/).find((line) =>
    line.trimStart().match(/^\d+\)\s+([A-F0-9]{40})\s+"/)?.[1] === fingerprint,
  );
  if (!identity) {
    throw new Error("The pinned macOS signing identity is unavailable. See docs/packaging.md.");
  }
  return { fingerprint, developerId: identity.includes('"Developer ID Application: ') };
}

export async function signMacosBosund(binary: string, id: string, fingerprint: string, run: Run): Promise<void> {
  const requirement = `identifier "${id}" and certificate leaf = H"${fingerprint.toLowerCase()}"`;
  const entitlements = join(import.meta.dir, "bosund-macos.entitlements");
  await run([codesign, "--force", "--sign", fingerprint, "--identifier", id, "--options", "runtime",
    "--entitlements", entitlements, "--timestamp", `-r=designated => ${requirement}`, "--", binary]);
  try {
    // "exists" rejects a missing entitlement and an explicit Boolean false.
    await run([codesign, "--verify", "--strict",
      `-R=${requirement} and entitlement["com.apple.security.cs.allow-jit"] exists`, "--", binary]);
  } catch (error) {
    throw new Error("The macOS daemon signature must match the pinned identity and enable allow-jit.", { cause: error });
  }
}
