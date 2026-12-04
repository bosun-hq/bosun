import { isStagingAccountOrigin } from "@bosun/identity";

export const stagingOtp = "121212";
export const stagingDeletionFixtureEmail = "test3@bosun.test";
export const stagingEmails: readonly string[] = ["test1@bosun.test", "test2@bosun.test", stagingDeletionFixtureEmail];
export const stagingOtpHeader = "x-bosun-staging-otp";
export const stagingEmailHeader = "x-bosun-staging-email";
export const stagingTestersHeader = "x-bosun-staging-testers";

export interface StagingOtpConfig {
  code?: string;
  emails: ReadonlySet<string>;
  claims: ReadonlyMap<string, { code: string; expiresAt: number }>;
}

const mailbox = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const sixDigits = /^\d{6}$/;

export function isPrivateStagingOtp(code: string): boolean {
  if (!sixDigits.test(code) || code === code.slice(0, 2).repeat(3) || code === code.slice(0, 3).repeat(2)) return false;
  return !/^(\d)\1(\d)\2(\d)\3$/.test(code) && !"012345678901234".includes(code) && !"987654321098765".includes(code);
}

export function stagingOtpConfig(emailList?: string, codeFile?: string, claimsFile?: string): StagingOtpConfig {
  if (codeFile !== undefined && !isPrivateStagingOtp(codeFile)) {
    throw new Error("Use a random six-digit private staging tester OTP without repeated or sequential patterns");
  }
  const emails = new Set<string>();
  const entries = emailList?.trim() ? emailList.split(",") : [];
  for (const entry of entries) {
    const email = entry.trim().toLowerCase();
    if (email.length > 254 || !mailbox.test(email)) throw new Error("Expected exact staging tester email addresses");
    if (!stagingEmails.includes(email)) emails.add(email);
  }
  if (emails.size > 100) throw new Error("Too many staging tester addresses");
  if (entries.length && codeFile === undefined) throw new Error("The staging tester list requires a private staging tester OTP file");
  const claims = new Map<string, { code: string; expiresAt: number }>();
  if (claimsFile !== undefined) {
    const reserved = new Set([codeFile, stagingOtp]);
    const invalid = () => new Error("Invalid staging tester claims file");
    let entries: unknown;
    try { entries = JSON.parse(claimsFile); } catch { throw invalid(); }
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw invalid();
    for (const [email, claim] of Object.entries(entries)) {
      if (!emails.has(email) || !claim || typeof claim !== "object" || Object.keys(claim).length !== 2 ||
          typeof claim.code !== "string" || !sixDigits.test(claim.code) || reserved.has(claim.code) ||
          !Number.isSafeInteger(claim.expiresAt) || claim.expiresAt <= 0) throw invalid();
      claims.set(email, { code: claim.code, expiresAt: claim.expiresAt });
      reserved.add(claim.code);
    }
  }
  return { ...(codeFile !== undefined && { code: codeFile }), emails, claims };
}

/** A uniform six-digit code, excluding fixed staging codes. */
export function randomEmailOtp(fixed = stagingOtp): string {
  const sample = new Uint32Array(1);
  const codes = 1_000_000;
  const ceiling = 2 ** 32 - (2 ** 32 % codes);
  let value: number;
  do {
    crypto.getRandomValues(sample);
    value = sample[0]! % codes;
  } while (sample[0]! >= ceiling || value === Number(stagingOtp) || value === Number(fixed));
  return String(value).padStart(6, "0");
}

const production = /(?:^|[.-])(?:prod|production)(?:[.-]|$)/i;

export { isStagingAccountOrigin, stagingAccountEndpoint } from "@bosun/identity";

export function configureStagingOtp(env: Record<string, string | undefined>, warn = console.warn): boolean {
  const enabled = env.BOSUN_ACCOUNT_FIXED_OTP;
  if (enabled === undefined || enabled === "0") return false;
  if (enabled !== "1") throw new Error("BOSUN_ACCOUNT_FIXED_OTP must be 0 or 1");

  if ([env.NODE_ENV, env.BERTH_ENV, env.BERTH_ENVIRONMENT, env.BOSUN_DEPLOYMENT_ENV].some(
    value => value && production.test(value.trim()),
  )) throw new Error("Fixed email OTP is forbidden in production");

  if (env.BOSUN_DEPLOYMENT_ENV !== "staging" && env.BOSUN_DEPLOYMENT_ENV !== "preview") {
    throw new Error("Fixed email OTP requires BOSUN_DEPLOYMENT_ENV=staging or preview");
  }
  if (env.BERTH === "1" && env.BERTH_ENV !== "preview") {
    throw new Error("Fixed email OTP requires Berth preview metadata");
  }
  const origin = env.BOSUN_ACCOUNT_ORIGIN;
  if (!isStagingAccountOrigin(origin) || (env.BERTH_PUBLIC_URL !== undefined && env.BERTH_PUBLIC_URL !== origin)) {
    throw new Error("Fixed email OTP requires a matching staging account origin");
  }
  const live = env.BOSUN_LIVE_RELAY_ORIGIN;
  if (env.BOSUN_ACCOUNT_RELAY_TRANSPORT === "1") {
    const relay = live && URL.parse(live);
    const account = origin && URL.parse(origin);
    if (!account || account.protocol !== "https:" || !relay || relay.origin !== live ||
        relay.protocol !== "wss:" || relay.hostname !== account.hostname || relay.port === account.port) {
      throw new Error("Fixed email OTP split routing requires a distinct WSS port on the staging account host");
    }
  } else if (live !== undefined) {
    throw new Error("Fixed email OTP requires split routing to use a live relay origin");
  }
  warn("WARNING: BOSUN STAGING FIXED EMAIL OTP ACTIVE for allowlisted addresses.");
  return true;
}
