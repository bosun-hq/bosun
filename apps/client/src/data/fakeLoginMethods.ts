// A scripted account service for tests and board screenshots. Synthetic data only; never supplied to a live account.
import {
  LoginMethodsFailure, removalDecision, type LoginMethod, type LoginMethodsFailureKind, type LoginMethodsPort, type RecoveryRegeneration,
} from "../enrollment/login-methods";

/** Every call, with arguments that carry no secret (a code is recorded by length only). */
export type FakeCall = { op: string; detail?: string };

export type FakeLoginMethodsOptions = {
  methods?: LoginMethod[];
  canAddPasskey?: boolean;
  /** The next call of this operation rejects with this kind (once). */
  failNext?: Partial<Record<"list" | "add" | "remove" | "unlink" | "start" | "confirm" | "regenerate" | "save", LoginMethodsFailureKind>>;
  /** The operation applies its change and then rejects, as a lost reply would. */
  applyThenFail?: Partial<Record<"remove" | "unlink" | "confirm" | "save", LoginMethodsFailureKind>>;
  /** A call that waits for `release()` before it settles. */
  hold?: Partial<Record<"list" | "add" | "remove" | "unlink" | "start" | "confirm" | "regenerate", boolean>>;
  /** Every list call after this many succeeded rejects as offline (a refresh that cannot be read). */
  failListAfter?: number;
  /** What `startChangeEmail` reports as the wait before a resend (default 60 s). */
  resendAfterMs?: number;
  code?: string;
  /** Defines `probe`: what the server answers to "do you have these endpoints?". Absent: no probe, as for a port that never asks. */
  support?: "supported" | "unsupported" | "forbidden";
  /** Defines `reauth`: the list stays closed (`reauth_required`) until `verifyCode` is given `code`. `email`: the address the client knows. */
  reauth?: { email?: string; passkey?: boolean };
  /** Defines `stagedRecovery`: a rotation that was journalled and did not finish, as the page finds it on opening. */
  staged?: "pending" | "active" | "ended";
  /** The first read of the staged rotation fails (offline); later reads answer. */
  stagedReadFailsOnce?: boolean;
  /** A commit already on its way lands after the person abandoned a pending rotation: the next read finds it active. */
  landsAfterAbandon?: boolean;
  /** Defines `recoveryStepUp`: regenerating needs this current code and `code` as the one-time code, and the new code must be typed again. */
  stepUp?: { email?: string; currentCode?: string };
};

export type FakeLoginMethods = LoginMethodsPort & {
  readonly calls: FakeCall[];
  readonly methods: () => readonly LoginMethod[];
  /** Lets every held call settle. */
  release(): void;
  fail(op: keyof NonNullable<FakeLoginMethodsOptions["failNext"]>, kind: LoginMethodsFailureKind): void;
  /** The groups of the last regenerated code, or empty after its dialog wiped them. */
  readonly lastGroups: () => readonly string[];
  readonly saved: () => boolean;
  /** "old": the account's code is the original; "staged": a new one waits for confirmSaved (the old one is still valid); "new": it was activated. */
  readonly recovery: () => "old" | "staged" | "new";
  /** Whether the verification the list asks for was given. */
  readonly verified: () => boolean;
  /** What the staged rotation is now: "pending" until finished or abandoned. */
  readonly stagedNow: () => "none" | "pending" | "active" | "ended";
};

export const sampleMethods = (): LoginMethod[] => [
  { kind: "email", id: "email", address: "user@example.test", addedAt: new Date(2026, 8, 3).getTime() },
  { kind: "passkey", id: "pk-icloud", name: "iCloud 钥匙串", createdOn: { name: "Mac mini", thisDevice: true }, lastUsedAt: Date.now() },
  { kind: "passkey", id: "pk-1password", name: "1Password", createdOn: { name: "MacBook Pro" }, lastUsedAt: new Date(2026, 10, 20, 8, 0).getTime() },
  { kind: "github", id: "github", login: "demo-gh", linkedAt: new Date(2026, 9, 12).getTime() },
];

export function fakeLoginMethods(options: FakeLoginMethodsOptions = {}): FakeLoginMethods {
  let methods: LoginMethod[] = options.methods ? [...options.methods] : sampleMethods();
  const calls: FakeCall[] = [];
  const failNext = { ...options.failNext };
  const applyThenFail = { ...options.applyThenFail };
  let waiting: (() => void)[] = [];
  let holding = { ...options.hold };
  let groups: string[] = [];
  let saved = false;
  let lists = 0;
  let recovery: "old" | "staged" | "new" = "old";
  let verified = !options.reauth;
  let staged: "none" | "pending" | "active" | "ended" = options.staged ?? "none";
  let readFailed = false;
  const code = options.code ?? "123456";
  const gate = async (op: keyof typeof holding) => {
    if (!holding[op]) return;
    await new Promise<void>(resolve => waiting.push(resolve));
  };
  const maybeFail = (op: keyof typeof failNext) => {
    const kind = failNext[op];
    if (!kind) return;
    delete failNext[op];
    throw new LoginMethodsFailure(kind);
  };
  const lateFail = (op: keyof typeof applyThenFail) => {
    const kind = applyThenFail[op];
    if (!kind) return;
    delete applyThenFail[op];
    throw new LoginMethodsFailure(kind);
  };
  const port: FakeLoginMethods = {
    canAddPasskey: options.canAddPasskey ?? true,
    calls,
    methods: () => methods,
    release() { holding = {}; const pending = waiting; waiting = []; for (const resolve of pending) resolve(); },
    fail(op, kind) { failNext[op] = kind; },
    lastGroups: () => groups,
    saved: () => saved,
    recovery: () => recovery,
    verified: () => verified,
    stagedNow: () => staged,
    ...(options.staged && { stagedRecovery: {
      async status() {
        calls.push({ op: "staged-status" });
        if (options.stagedReadFailsOnce && !readFailed) { readFailed = true; throw new LoginMethodsFailure("offline"); }
        const now = staged;
        if (now === "ended") staged = "none";
        return now;
      },
      async finish(input: { newCode: string; currentCode?: string; email?: string; otp?: string }) {
        calls.push({ op: "staged-finish", detail: `new:${input.newCode.length} current:${input.currentCode?.length ?? 0} code:${input.otp?.length ?? 0}` });
        if (staged === "pending") {
          if (input.currentCode !== (options.stepUp?.currentCode ?? "CURRENT-CODE")) throw new LoginMethodsFailure("invalid_recovery_code");
          if (input.otp !== code) throw new LoginMethodsFailure("invalid_code");
        }
        if (input.newCode !== "NEW-CODE") throw new LoginMethodsFailure("invalid_recovery_code");
        staged = "none";
        recovery = "new";
      },
      // The service cannot fence a commit: a pending rotation stays pending (and may land), so it is never cleared by giving up.
      async abandon() {
        calls.push({ op: "staged-abandon" });
        const was = staged;
        if (was === "pending" && options.landsAfterAbandon) staged = "active";
        return was === "ended" ? "none" as const : was === "none" ? "none" as const : was;
      },
    } }),
    ...(options.support && { async probe() { calls.push({ op: "probe" }); return options.support!; } }),
    ...(options.reauth && { reauth: {
      ...(options.reauth.email && { email: options.reauth.email }),
      async sendCode(email: string) { calls.push({ op: "reauth-send", detail: `address:${email.length}` }); },
      async verifyCode(email: string, entered: string) {
        calls.push({ op: "reauth-verify", detail: `address:${email.length} code:${entered.length}` });
        if (entered !== code) throw new LoginMethodsFailure("invalid_code");
        verified = true;
      },
      ...(options.reauth.passkey && { async verifyPasskey() { calls.push({ op: "reauth-passkey" }); verified = true; } }),
    } }),
    ...(options.stepUp && { recoveryStepUp: {
      ...(options.stepUp.email && { email: options.stepUp.email }),
      async sendCode(email: string) { calls.push({ op: "step-send", detail: `address:${email.length}` }); },
    } }),
    close() { calls.push({ op: "close" }); },
    async listMethods() {
      calls.push({ op: "list" });
      await gate("list");
      maybeFail("list");
      if (!verified) throw new LoginMethodsFailure("reauth_required");
      lists += 1;
      if (options.failListAfter !== undefined && lists > options.failListAfter) throw new LoginMethodsFailure("offline");
      return methods.map(method => ({ ...method }));
    },
    async addPasskey(signal) {
      calls.push({ op: "add" });
      await gate("add");
      if (signal?.aborted) throw new LoginMethodsFailure("cancelled");
      maybeFail("add");
      methods = [...methods, { kind: "passkey", id: `pk-new-${methods.length}`, name: "新的通行密钥", createdOn: { name: "Mac mini", thisDevice: true } }];
    },
    async removePasskey(id) {
      calls.push({ op: "remove", detail: id });
      await gate("remove");
      maybeFail("remove");
      if (removalDecision(methods, id) === "last") throw new LoginMethodsFailure("last_method");
      methods = methods.filter(method => method.id !== id);
      lateFail("remove");
    },
    async unlinkGitHub(_id?: string) {
      calls.push({ op: "unlink" });
      await gate("unlink");
      maybeFail("unlink");
      const github = methods.find(method => method.kind === "github");
      if (github && removalDecision(methods, github.id) === "last") throw new LoginMethodsFailure("last_method");
      methods = methods.filter(method => method.kind !== "github");
      lateFail("unlink");
    },
    async startChangeEmail(address) {
      calls.push({ op: "start", detail: `address:${address.length}` });
      await gate("start");
      maybeFail("start");
      return { resendAfterMs: options.resendAfterMs ?? 60_000 };
    },
    async confirmChangeEmail(address, entered) {
      calls.push({ op: "confirm", detail: `address:${address.length} code:${entered.length}` });
      await gate("confirm");
      maybeFail("confirm");
      if (entered !== code) throw new LoginMethodsFailure("invalid_code");
      methods = methods.map(method => method.kind === "email" ? { ...method, address, addedAt: Date.now() } : method);
      lateFail("confirm");
    },
    async regenerateRecoveryCode(credentials?: { currentCode: string; email: string; otp: string }): Promise<RecoveryRegeneration> {
      calls.push({ op: "regenerate", ...(credentials && { detail: `current:${credentials.currentCode.length} code:${credentials.otp.length}` }) });
      await gate("regenerate");
      maybeFail("regenerate");
      if (options.stepUp) {
        if (!credentials || credentials.currentCode !== (options.stepUp.currentCode ?? "CURRENT-CODE")) throw new LoginMethodsFailure("invalid_recovery_code");
        if (credentials.otp !== code) throw new LoginMethodsFailure("invalid_code");
      }
      saved = false;
      if (recovery !== "new") recovery = "staged";
      groups = options.stepUp
        ? ["B1", "ABCDEFGHJKMNPQRSTVWXYZ2345", "ABCD", "EFGH", "JKMN", "PQRS", "TVWX", "YZ23", "4567", "89AB"]
        : ["ABCD", "EFGH", "JKMN", "PQRS", "TVWX", "YZ23", "4567", "89AB"];
      const issued = groups;
      const typed = [...groups].join("-");
      return {
        groups: issued,
        ...(options.stepUp && { requiresReentry: true }),
        discard() { calls.push({ op: "discard" }); },
        async confirmSaved(reentered?: string) {
          calls.push({ op: "save" });
          maybeFail("save");
          if (options.stepUp && reentered !== typed) throw new LoginMethodsFailure("invalid_recovery_code");
          saved = true;
          recovery = "new";
          lateFail("save");
        },
      };
    },
  };
  return port;
}
