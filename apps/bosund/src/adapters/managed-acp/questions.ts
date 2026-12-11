// A managed ACP runtime's questions (protocol §10.5, Questions), for a dialect that has them: which `elicitation/create`
// request becomes a card, the open cards, and what is written about a call of the question tool. Such a call is never
// shown while its run goes on and never with its raw input. At the end of its run it is shown once: as the card it opened
// (already written), as a follow-up the user answers with a new message, as a tool call without its input, or, when it
// reads as asking for a credential, not at all.
import { hasSecretText } from "../../secrets/tools.ts";
import {
  AcpQuestions, parseForm, type AcpQuestionIo, type QuestionCloseReason, type QuestionHooks, type QuestionNotice,
} from "../acp/elicitation.ts";
import { logName } from "../acp/acp.ts";
import type { RpcId } from "../acp/peer.ts";
import type { CommandResult, RecordBody, VerifiedAnswer } from "../types.ts";

type Json = Record<string, unknown>;

/** What became of one form that named a call: a card, a refusal over the question count alone, or any other refusal. */
type FormOutcome = "card" | "over_cap" | "refused";

/** A question tool call, from its first report in a run. */
export interface QuestionCall {
  /** Every form received for it. A call gets one: a repeat is refused. */
  forms: FormOutcome[];
  /** The heuristic matched it or a form for it: nothing about it is written but its one notice. */
  secret: boolean;
  /** The notice codes already written for it. */
  noticed: Set<string>;
  /** The `data` of its content-free row, from when it was first recognised. */
  readonly withheld: Record<string, unknown>;
}

/** The part of a run the relay reads and writes. */
export interface QuestionRun {
  /** The live tool calls by id, merged from every update. */
  readonly tools: Map<string, Json>;
  /** The question tool calls first reported in this run, by tool call id. */
  readonly questions: Map<string, QuestionCall>;
}

export interface QuestionRelayHost<Run> extends AcpQuestionIo<Run> {
  /** A line in the daemon log about a request that opened nothing: names only. */
  trace(run: Run | null, what: string): void;
}

/** Calls remembered after their run, so that a later report of one is not taken for a call of a later run. */
const SEEN_CALLS = 256;

const terminal = (call: Json) => call.status === "completed" || call.status === "failed";

/** The heuristic over every string of a call that could name what is asked, whatever the call's shape. */
const secretCall = (call: Json) => hasSecretText([call.title, call.rawInput, call.args]);

export class QuestionRelay<Run extends QuestionRun> {
  private readonly open: AcpQuestions<Run>;
  private readonly seen = new Set<string>();

  constructor(private readonly hooks: QuestionHooks, private readonly host: QuestionRelayHost<Run>) {
    this.open = new AcpQuestions<Run>(host);
  }

  isQuestionTool(call: Json): boolean {
    return this.hooks.questionTool(call) !== undefined;
  }

  refusePermission(merged: Json, params: Json) {
    return this.hooks.refusePermission(merged, params);
  }

  /** Writes `notice` in `run`, about the call `tool` when it is a question call of that run. */
  notice(run: Run, notice: QuestionNotice, tool?: string): void {
    if (tool !== undefined) run.questions.get(tool)?.noticed.add(notice.notice);
    this.host.emit(this.host.record(run, "notice", "completed", { level: "warning", code: notice.notice, text: notice.text }));
  }

  /**
   * Takes a call of the question tool out of the ordinary tool rows. True for such a call: it gets no row now, and its
   * presentation is decided when the run that first reported it is finalised.
   */
  track(run: Run, tool: string, merged: Json): boolean {
    // Once a question call, always one: a later report without its name is not an ordinary call.
    if (run.questions.has(tool) || this.seen.has(tool)) return true;
    const view = this.hooks.questionTool({ ...merged, toolCallId: tool });
    if (!view) return false;
    this.remember(tool);
    run.questions.set(tool, { forms: [], secret: false, noticed: new Set(), withheld: view.contentFreeRow() });
    return true;
  }

  /** A report outside any run: a question call first reported there never counts as a call of a later run. */
  outside(tool: string, update: Json): void {
    if (this.isQuestionTool({ ...update, toolCallId: tool })) this.remember(tool);
  }

  private remember(tool: string): void {
    this.seen.add(tool);
    if (this.seen.size > SEEN_CALLS) this.seen.delete(this.seen.values().next().value!);
  }

  /**
   * An `elicitation/create` of a process the relay is active for. `own`: it names the adapter's session. `accepting`: the
   * run is open, was not interrupted or stopped, and grants are not refused. Every request is answered here with `cancel`
   * unless it opens a card.
   */
  form(run: Run | null, id: RpcId, params: Json, { own, accepting }: { own: boolean; accepting: boolean }): void {
    const toolCallId = typeof params.toolCallId === "string" ? params.toolCallId : undefined;
    const call = toolCallId === undefined ? undefined : run?.questions.get(toolCallId);
    const cancel = () => {
      try { this.host.reply(id, { action: "cancel" }); } catch { /* The process is gone. */ }
    };
    const refuse = (outcome: FormOutcome, notice?: QuestionNotice) => {
      call?.forms.push(outcome);
      cancel();
      if (run && notice) this.notice(run, notice, toolCallId);
    };
    const { unavailable, secret } = this.hooks.notices;
    if (!own) {
      this.host.trace(run, `foreign_elicitation keys=${Object.keys(params).slice(0, 16).map(logName).sort().join(",") || "-"}`);
      return refuse("refused");
    }
    if (!run) return cancel();
    if (!accepting) return refuse("refused", unavailable);
    const parsed = parseForm(params, this.hooks);
    const state = toolCallId === undefined ? undefined : run.tools.get(toolCallId);
    // A URL is never opened, shown or followed, and so never read either.
    if (!parsed.ok && parsed.refusal === "mode") return refuse("refused", unavailable);
    if ((!parsed.ok && parsed.refusal === "secret") || call?.secret || (call && state && secretCall(state))) {
      const first = !call?.noticed.has(secret.notice);
      if (call) call.secret = true;
      return refuse("refused", first ? secret : undefined);
    }
    if (!call || !state || terminal(state) || call.forms.length) return refuse("refused", unavailable);
    if (!parsed.ok) return refuse(parsed.refusal === "too_many" ? "over_cap" : "refused", unavailable);
    if (!this.open.open(run, id, toolCallId!, parsed.form)) return refuse("refused", unavailable);
    call.forms.push("card");
  }

  answer(input: VerifiedAnswer): CommandResult {
    return this.open.answer(input);
  }

  /** `$/cancel_request`. False when it names no open card. */
  cancelRequest(id: unknown): boolean {
    return this.open.cancelRequest(id);
  }

  /** Closes every open card. False if a reply or a record could not be written. */
  closeAll(reason: QuestionCloseReason, reply: boolean): boolean {
    return this.open.cancelAll(reason, reply);
  }

  flush(): void {
    this.open.flushClosing();
  }

  /**
   * The presentation of each question call of a finalised run, decided once from its final state. `relaying`: the relay was
   * active for the process. `canPrompt`: a next message can run on this thread.
   */
  present(run: Run, { relaying, canPrompt }: { relaying: boolean; canPrompt: boolean }): void {
    const { unavailable, secret } = this.hooks.notices;
    for (const [tool, call] of run.questions) {
      const state: Json = { ...run.tools.get(tool), toolCallId: tool };
      if (call.secret || secretCall(state)) {
        if (!call.noticed.has(secret.notice)) this.notice(run, secret, tool);
        continue;
      }
      // A call renamed after it was first recognised has no view, and is shown without its input like any other shape.
      const view = this.hooks.questionTool(state);
      const exact = view?.shape === "exact";
      // The card stands for the call.
      if (exact && call.forms.includes("card")) continue;
      const formless = !relaying || call.forms.length === 0 || (call.forms.length === 1 && call.forms[0] === "over_cap");
      if (view && exact && formless && this.hooks.followUps && canPrompt) {
        for (const data of view.followUps(this.host.runtimeGen)) {
          this.host.emit(this.host.record(run, "question", "completed", data, this.host.newId("itm"), { item: tool }));
        }
        continue;
      }
      const status = state.status === "completed" || state.status === "failed" ? state.status : "cancelled";
      this.host.emit(this.host.record(run, "tool_call", status, call.withheld, this.host.newId("itm"), { item: tool }));
      if (!call.noticed.has(unavailable.notice)) this.notice(run, unavailable, tool);
    }
  }
}
