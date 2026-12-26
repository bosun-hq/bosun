import { ProtocolError } from "@bosun/protocol";

/** A machine answered a command with a refusal. */
export class CommandRejection extends ProtocolError {
  /** When the machine may be asked again. */
  readonly retryAt?: number;
  /** Why it refused, when the reason alone does not say. */
  readonly detail?: string;

  constructor(code: string, message: string, reply: Record<string, unknown> = {}) {
    super(code, message);
    if (typeof reply.retryAt === "number") this.retryAt = reply.retryAt;
    if (typeof reply.detail === "string") this.detail = reply.detail;
  }
}
