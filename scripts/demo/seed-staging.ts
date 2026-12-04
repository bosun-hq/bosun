import { Database } from "bun:sqlite";
import { existsSync, linkSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { DeviceList, openGrant, parseGrant, restoreAccount } from "@bosun/identity";
import { stagingAccountEndpoint, stagingEmails, stagingOtp, stagingOtpHeader } from "../../apps/account/src/staging-otp";
import { firstDevice } from "../../apps/client/src/enrollment/first-device";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";

type EnrollmentRow = { recovery: string; journal: string | null };

export async function seedStaging(relayUrl: string, outputPath: string) {
  const endpoint = stagingAccountEndpoint(relayUrl);
  const output = resolve(outputPath);
  const repo = resolve(import.meta.dir, "../..");
  if (output.startsWith(repo + sep) || existsSync(output)) {
    throw new Error("Choose a new output file outside the Bosun checkout.");
  }

  const health = await fetch(endpoint.origin.replace(/^ws/, "http") + "/health", {
    redirect: "error", signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  await health?.body?.cancel();
  if (!health?.ok || health.headers.get(stagingOtpHeader) !== "1") {
    throw new Error("The relay is not ready with staging email OTP enabled.");
  }

  const scratch = output + ".seed-state";
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const permissions = lstatSync(scratch);
  if (!permissions.isDirectory() || permissions.mode & 0o077 || permissions.uid !== process.getuid?.()) {
    throw new Error("The seed-state directory must be private and owned by the current user.");
  }
  const dbPath = resolve(scratch, "enrollment.sqlite");
  // The exclusive lock stays held across commits. The journal survives an interrupted enrollment.
  const db = new Database(dbPath);
  let published = false;
  try {
    db.exec(`PRAGMA locking_mode = EXCLUSIVE;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS endpoint (id INTEGER PRIMARY KEY CHECK (id = 1), url TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS enrollment (email TEXT PRIMARY KEY, recovery TEXT NOT NULL, journal TEXT);
      COMMIT;`);
    if (existsSync(output)) throw new Error("The account file already exists.");
    db.run("INSERT OR IGNORE INTO endpoint VALUES (1, ?)", [endpoint.href]);
    if (db.query<{ url: string }, []>("SELECT url FROM endpoint").get()?.url !== endpoint.href) {
      throw new Error("The existing seed state belongs to a different relay.");
    }

    const relay = provisioningRelay(endpoint.href);
    const row = db.query<EnrollmentRow, [string]>("SELECT recovery, journal FROM enrollment WHERE email = ?");
    for (const email of stagingEmails) {
      const signal = AbortSignal.timeout(60_000);
      try {
        await relay.sendCode(email, signal);
        const binding = await relay.signIn(email, stagingOtp, signal);
        try {
          const provisioning = firstDevice({
            relay: endpoint.href,
            journal: {
              async read() { return row.get(email)?.journal ?? null; },
              async save(value) { db.run("UPDATE enrollment SET journal = ? WHERE email = ?", [value, email]); },
              async clear() { db.run("UPDATE enrollment SET journal = NULL WHERE email = ?", [email]); },
            },
            async hasIdentity() { return false; },
            connect: relay.connect,
            async restore() { return null; },
            async finish(_device, list) { return { account: list.account, close() {} }; },
          });
          let account = binding.accountId;
          const resumed = await provisioning.resumeWith(binding, signal);
          if (resumed) {
            account = resumed.account;
            resumed.close();
          } else if (!account) {
            const draft = provisioning.prepare(binding, signal);
            try {
              const groups = draft.revealRecoveryCode();
              // Save the code before confirming, which can bind the account on the server.
              db.run("INSERT INTO enrollment (email, recovery) VALUES (?, ?) ON CONFLICT (email) DO UPDATE SET recovery = excluded.recovery",
                [email, groups.join("-")]);
              const verified = await draft.confirm(groups[draft.challengeGroup - 1]!, signal);
              account = verified.account;
              verified.close();
            } finally { draft.close(); }
          }
          const recovery = row.get(email)?.recovery;
          if (!account || !recovery) {
            throw new Error("An existing account has no local recovery code");
          }
          await checkRecovery(relay, account, recovery, signal);
        } finally { binding.close(); }
      } catch {
        throw new Error(`Enrollment or recovery verification failed for ${email}. Rerun with the same relay URL and output path to resume.`);
      }
    }

    const notes = [
      "Bosun 测试账号",
      `Staging relay：${endpoint.href}`,
      "",
      ...stagingEmails.flatMap(email => [
        `邮箱：${email}`, `验证码：${stagingOtp}（不会发邮件）`, `恢复码：${row.get(email)!.recovery}`, "",
      ]),
      "使用绑定到上述 relay 的 Developer ID 版 Bosun Staging.app。",
      '启动命令：/usr/bin/open -n "/Applications/Bosun Staging.app"',
      `打包参数：bun run package:macos --staging '${endpoint.href}'`,
      "选择邮箱登录，输入验证码，然后选择使用恢复码。",
      "",
    ].join("\n");
    const pending = resolve(scratch, "accounts.txt");
    rmSync(pending, { force: true });
    writeFileSync(pending, notes, { mode: 0o600, flag: "wx", flush: true });
    linkSync(pending, output); // Publish atomically without replacing an existing file.
    published = true;
  } finally {
    try {
      // Remove the working copies while this run still owns the exclusive lock.
      if (published) rmSync(scratch, { recursive: true });
    } finally { db.close(); }
  }
  return output;
}

async function checkRecovery(
  relay: ReturnType<typeof provisioningRelay>, account: string, code: string, signal: AbortSignal,
) {
  const root = restoreAccount(code);
  try {
    if (root.account !== account) throw new Error("The recovery code belongs to a different account");
    const socket = await relay.connect(account, root, signal);
    try {
      const page = await socket.devices(account, 0);
      const list = DeviceList.verify(page.entries, { account });
      if (list.checkRemoteHead(page.head) || !list.activeAccountKey) throw new Error("The account key is not active");
      const escrow = (await socket.grants()).map(parseGrant)
        .find(grant => grant.scope === account && grant.key === list.activeAccountKey);
      if (!escrow) throw new Error("The account recovery grant is missing");
      openGrant(escrow, { list, reader: root }).secret.fill(0);
    } finally { socket.close(); }
  } finally {
    root.root.seed.fill(0);
    root.rbox.secretKey.fill(0);
  }
}

if (import.meta.main) {
  const [relayUrl, output, ...extra] = process.argv.slice(2);
  if (!relayUrl || !output || extra.length) {
    console.error("Usage: bun scripts/demo/seed-staging.ts <staging-relay-url> <Bosun-测试账号.txt path>");
    process.exitCode = 1;
  } else {
    process.umask(0o077);
    try {
      console.log(await seedStaging(relayUrl, output));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Staging enrollment failed.");
      process.exitCode = 1;
    }
  }
}
