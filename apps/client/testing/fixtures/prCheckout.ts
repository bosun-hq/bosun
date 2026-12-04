// A scripted `checkoutPullRequest` (#688) for the PR panel tests: it asks for the confirmation exactly as the signed source does,
// records what would have been signed, then answers with the scripted outcome (`applied`, or a refusal reason / `delivery_unknown`).
// The data is invented; no production entry imports this file.
import { ProtocolError } from "@bosun/protocol";
import type { DataSource } from "../../src/data/source";

type Run = NonNullable<DataSource["checkoutPullRequest"]>;
export type Signed = { thread: string; repo: string; number: number; expectedHeadSha: string; writer: string };

export class ScriptedCheckout {
  readonly signed: Signed[] = [];
  /** Confirmations asked for, whether or not they were given. */
  asked = 0;

  constructor(readonly outcome: string, private readonly delayMs = 0, private readonly beforeConfirm?: () => void) {}

  readonly run: Run = async (thread, target, confirm) => {
    this.asked += 1;
    const binding = Object.freeze({ thread, writer: "dev_scripted", ...target });
    this.beforeConfirm?.();
    if (!await confirm(binding)) return undefined;
    this.signed.push({ ...binding });
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.outcome === "applied") return { repo: target.repo, number: target.number, headSha: target.expectedHeadSha };
    // "unavailable.partial_clone" is a refusal that says why (contract #800): the detail rides on the error.
    const [code, detail] = this.outcome.split(".");
    throw Object.assign(new ProtocolError(code!, code!), detail ? { detail } : {});
  };
}
