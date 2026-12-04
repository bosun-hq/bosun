import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Generates a localhost certificate trusted only by the calling test. */
export async function localhostTls() {
  const openssl = Bun.which("openssl");
  if (!openssl) throw new Error("openssl is required for the localhost TLS fixture");
  const dir = await mkdtemp(join(tmpdir(), "bosun-localhost-tls-"));
  try {
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    const configPath = join(dir, "openssl.cnf");
    await Bun.write(configPath, [
      "[req]",
      "distinguished_name = localhost",
      "x509_extensions = extensions",
      "prompt = no",
      "[localhost]",
      "CN = localhost",
      "[extensions]",
      "subjectAltName = DNS:localhost",
      "basicConstraints = critical,CA:TRUE",
    ].join("\n"));
    const generated = Bun.spawn([
      openssl, "req", "-new", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-sha256", "-days", "1", "-config", configPath, "-keyout", keyPath, "-out", certPath,
    ], { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 5_000 });
    const [code, stderr] = await Promise.all([generated.exited, new Response(generated.stderr).text()]);
    if (code !== 0) throw new Error("Could not generate the localhost TLS fixture: " + stderr);
    const [key, cert] = await Promise.all([Bun.file(keyPath).text(), Bun.file(certPath).text()]);
    return { key, cert, ca: cert };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
