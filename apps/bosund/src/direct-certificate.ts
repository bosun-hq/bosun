import { createHash, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type DirectCertificate = { key: string; cert: string; pin: string; expiresAt: number };

const CURRENT = "tls.pem";
const STAGED = "tls-next.pem";

export class DirectCertificates {
  private readonly dir: string;

  constructor(home: string) { this.dir = join(home, "direct-tls"); }

  private checkDirectory(): void {
    try { mkdirSync(this.dir, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = lstatSync(this.dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error("private TLS directory is not owner-only");
    }
  }

  read(staged = false): DirectCertificate | undefined {
    this.checkDirectory();
    let file: number;
    try { file = openSync(join(this.dir, staged ? STAGED : CURRENT), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const info = fstatSync(file);
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 8192) {
        throw new Error("private TLS key file is not owner-only");
      }
      const pem = readFileSync(file, "utf8");
      const cert = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(pem)?.[0];
      const key = /-----BEGIN (?:EC )?PRIVATE KEY-----[\s\S]*?-----END (?:EC )?PRIVATE KEY-----/.exec(pem)?.[0];
      if (!cert || !key) throw new Error("invalid private TLS material");
      const leaf = new X509Certificate(cert);
      const spki = leaf.publicKey.export({ format: "der", type: "spki" });
      const derived = createPublicKey(createPrivateKey(key)).export({ format: "der", type: "spki" });
      const curve = leaf.publicKey.asymmetricKeyDetails?.namedCurve;
      if (!spki.equals(derived) || (curve !== "prime256v1" && curve !== "P-256")) {
        throw new Error("invalid private TLS key");
      }
      const expiresAt = Date.parse(leaf.validTo);
      if (!Number.isFinite(expiresAt)) throw new Error("invalid private TLS certificate expiry");
      const pin = createHash("sha256").update(spki).digest("base64url");
      return { key, cert, pin, expiresAt };
    } finally { closeSync(file); }
  }

  async stage(): Promise<DirectCertificate> {
    this.checkDirectory();
    const binary = ["/usr/bin/openssl", "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl"].find(existsSync);
    if (!binary) throw new Error("local certificate generator is unavailable");
    const work = mkdtempSync(join(this.dir, ".key-"));
    const keyFile = join(work, "key.pem");
    const certFile = join(work, "cert.pem");
    const bundle = join(work, "bundle.pem");
    try {
      // OpenSSL, including macOS LibreSSL, obtains entropy from the OS.
      const subprocess = Bun.spawn([binary, "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-pkeyopt", "ec_param_enc:named_curve",
        "-x509", "-nodes", "-sha256", "-days", "365", "-subj", "/CN=Bosun Direct", "-keyout", keyFile, "-out", certFile],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: {}, timeout: 5_000 });
      if (await subprocess.exited !== 0) throw new Error("local certificate generation failed");
      writeFileSync(bundle, readFileSync(keyFile, "utf8") + readFileSync(certFile, "utf8"), { mode: 0o600, flag: "wx" });
      renameSync(bundle, join(this.dir, STAGED));
      const issued = this.read(true);
      if (!issued) throw new Error("private TLS material was not written");
      return issued;
    } finally {
      for (const path of [keyFile, certFile, bundle]) {
        try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      rmdirSync(work);
    }
  }

  promote(): void { renameSync(join(this.dir, STAGED), join(this.dir, CURRENT)); }
}
