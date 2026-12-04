// What the person typed during sign-in, kept by the flow and not by the step that shows it (#302). A step unmounts when the flow
// moves on (back, forward, an error, a resend), so a draft held by the step is lost with it. This module decides when a draft is
// cleared; nothing else clears one. It has no UI imports, so a root `bun test` covers the rules.

export type Drafts = {
  /** The address typed on the email step; kept for every step change, error and retry. */
  email: string;
  /** The six digits of the code step. */
  otp: string;
  /** The recovery code typed to join an existing account. */
  recovery: string;
  /** The recovery groups 3 and 6 typed to confirm a new account's code. */
  third: string;
  sixth: string;
};

export const emptyDrafts = (): Drafts => ({ email: "", otp: "", recovery: "", third: "", sixth: "" });

/** The moments at which a draft stops being useful. Every other change of step, every error and every retry keeps all of them. */
export type DraftEvent =
  /** A code was sent (or sent again): the digits typed for the earlier one are no longer valid. */
  | "code-sent"
  /** The relay accepted the code: it is spent. */
  | "code-accepted"
  /** The generated recovery code was released: groups typed against it mean nothing now. */
  | "recovery-released"
  /** The sign-in session was released: a recovery code typed for it must not outlive it. */
  | "session-released"
  /** The account is open, or the person discarded the sign-in, or signed out: nothing typed is kept. */
  | "finished";

export function afterEvent(drafts: Drafts, event: DraftEvent): Drafts {
  switch (event) {
    case "code-sent":
    case "code-accepted":
      return { ...drafts, otp: "" };
    case "recovery-released":
      return { ...drafts, third: "", sixth: "" };
    case "session-released":
      return { ...drafts, recovery: "" };
    case "finished":
      return emptyDrafts();
  }
}
