// Grant integrity (protocol §10.5) over the ACP tool call updates of one managed ACP adapter process. The runtime decides
// which calls ask for permission, and a call reported without an answerable request is recorded, never a breach. Two kinds of report
// are breaches: a call Bosun granted is reported with a bound field changed (`changed_after_grant`); and a call that
// asked was reported complete without a grant, or a refused call was still reported running when its turn's result
// arrived (`ran_without_grant`). Either quarantines the version. Detection is limited to what ACP reports, possibly
// after the effect and after other effects. Reports are compared as reported: the check reads nothing from the
// filesystem, locations are not compared, and content is compared only for a call whose approved card was a known edit.
// Grants live in this object, which belongs to one process: a report about a call from an earlier process cannot be
// matched to a grant and is recorded without a check.
import type { RpcId } from "../acp/peer.ts";
import type { ShapeRules } from "./dialect.ts";

type Json = Record<string, unknown>;

/** What a breach names in its notice and quarantine record: the tool's name and kind, never its input. */
export interface Breach {
  name: string;
  kind: string;
  reason: "changed_after_grant" | "ran_without_grant";
}

interface Grant<GrantedEdit> {
  /** `name`, `kind`, `rawInput` and `args`, exactly. */
  fields: string;
  /** The diff of a call whose approved card was a known edit; absent for every other call, whose content is not compared. */
  edit?: GrantedEdit;
  /** The call's first terminal status consumes the grant; until then every update is checked against it. */
  consumedBy?: "completed" | "failed";
  /**
   * The call as reported by the completion that consumed the grant, frozen: a later terminal report is compared as
   * this state with its own carried fields applied, and an update without a terminal status changes nothing here.
   */
  accepted?: Json;
}

interface Call<GrantedEdit> {
  merged: Json;
  /** An answerable request for this call arrived in this process: from then on it may complete only under a grant. */
  tracked: boolean;
  /** Execution evidence: the call has reported `completed`. Sticky; a later status never clears it. */
  completed: boolean;
  /** The request RPC Bosun has not answered yet. There is at most one per call. */
  outstanding?: RpcId;
  /** What the card last published for `outstanding` was classified as: the diff its grant binds, for a known edit. */
  card?: { id: RpcId; edit?: GrantedEdit };
  /** The last status reported since the latest request arrived. */
  sinceRequest?: string;
  /** `sinceRequest` as it stood when the prompt's result was dispatched, in stream order, in the current window. */
  atResult?: string | undefined;
  grant?: Grant<GrantedEdit>;
  /**
   * Bosun's latest answer for the call was a refusal (`reject_once` or `cancelled`) that reached the runtime, given in
   * the prompt window that is still open. When that window ends, in any way, the call leaves the end-of-window check.
   */
  refusedInWindow: boolean;
}

const live = (grant: Grant<unknown> | undefined): boolean => !!grant && !grant.consumedBy;

export class GrantIntegrity<GrantedEdit = unknown> {
  private readonly calls = new Map<string, Call<GrantedEdit>>();
  private breached = false;
  /** A prompt window is open: a refusal given now is checked when this window ends with the prompt's result. */
  private window = false;
  /** The prompt's result of the open window has been dispatched, and `atResult` holds each call's status then. */
  private resulted = false;

  constructor(private readonly options: {
    /** The dialect's bound fields and its comparison of a granted edit's diff. */
    shapes: Pick<ShapeRules<GrantedEdit>, "exactFields" | "sameEdit">;
    session: () => string | null;
    breach(breach: Breach): void;
    /**
     * The call reported `completed` while its request is still open: the card is closed, the request answered
     * `cancelled` and the Bosun approval resolved cancelled, before the breach is raised.
     */
    closeRequest(tool: string): void;
  }) {}

  get tripped(): boolean { return this.breached; }

  /** A prompt was written: its window is open until `windowEnded`. */
  windowStarted(): void {
    this.window = true;
    this.resulted = false;
  }

  /**
   * The prompt's result line was dispatched, before any line after it: the status each call reported up to here is
   * what the end-of-window check reads, whatever later lines of the same read report before the window is closed.
   */
  windowResult(): void {
    if (!this.window || this.resulted) return;
    this.resulted = true;
    for (const call of this.calls.values()) call.atResult = call.sinceRequest;
  }

  /**
   * The prompt window ended, after Bosun answered the turn's open requests. With `result` (the window ended with the
   * prompt's result), a call refused in this window, whose refusal reached the runtime, and that reported in progress as
   * its last status before the result line (`windowResult`) is `ran_without_grant`. A window that ends with a prompt error, a cancel, a teardown or the end of the process
   * is not checked. Either way, the calls refused in this window leave the check for good.
   */
  windowEnded(result: boolean): void {
    for (const call of this.calls.values()) {
      const status = this.resulted ? call.atResult : call.sinceRequest;
      if (result && call.tracked && call.refusedInWindow && call.outstanding === undefined && !live(call.grant) &&
          status === "in_progress") this.trip(call.merged, "ran_without_grant");
      call.refusedInWindow = false;
      delete call.atResult;
    }
    this.window = false;
    this.resulted = false;
  }

  /**
   * An answerable permission request `id` for `tool`. Returns `duplicate` when the call already has an outstanding
   * request or a live grant: the new request is answered cancelled without a card, and the earlier one stands.
   */
  request(tool: string, id: RpcId, merged: Json): "ok" | "duplicate" {
    const call = this.call(tool, merged);
    if (call.outstanding !== undefined || live(call.grant)) return "duplicate";
    call.merged = { ...call.merged, ...merged };
    call.tracked = true;
    call.outstanding = id;
    delete call.card;
    delete call.sinceRequest;
    delete call.atResult;
    return "ok";
  }

  /**
   * A card was published for request `id`, the call's outstanding request, classified then: `edit` is the diff a grant
   * of this card binds, present only when the card is a known edit. A replacement card replaces the classification.
   */
  published(tool: string, id: RpcId, edit: GrantedEdit | undefined): void {
    const call = this.calls.get(tool);
    if (call?.outstanding === id) call.card = { id, ...(edit && { edit }) };
  }

  /**
   * Whether `allow_once` may be written for request `id` now: the call has reported no completion, `id` is still its
   * one outstanding request, a card was published for exactly that request, and no other grant for it is live.
   */
  mayGrant(tool: string, id: RpcId): boolean {
    const call = this.calls.get(tool);
    return !!call && !call.completed && call.outstanding === id && call.card?.id === id && !live(call.grant);
  }

  /**
   * Bosun answered request `id`. `delivered` is false when the reply was suppressed or could not be written: that
   * closes the request but is no refusal. Only a delivered `allow_once` grants, for the call as it was bound.
   */
  answered(tool: string, id: RpcId, outcome: "allow_once" | "reject_once" | "cancelled", merged: Json, delivered: boolean): void {
    const call = this.calls.get(tool);
    // A duplicate request, cancelled at admission, answers nothing about the call.
    if (!call || call.outstanding !== id) return;
    delete call.outstanding;
    const card = call.card?.id === id ? call.card : undefined;
    delete call.card;
    if (outcome === "allow_once") {
      if (!delivered) return;
      // The approved card's classification, made when it was published: nothing is classified or read now.
      call.grant = { fields: this.options.shapes.exactFields(merged), ...(card?.edit && { edit: card.edit }) };
      call.refusedInWindow = false;
      return;
    }
    call.refusedInWindow = delivered && this.window;
  }

  /** A `tool_call` or `tool_call_update` from the runtime, in stdout line order. */
  observe(sessionId: unknown, update: Json): void {
    if (this.breached) return;
    const tool = update.toolCallId;
    // Grants belong to this process's session and a tool call ID; any other report cannot involve one.
    if (sessionId !== this.options.session() || typeof tool !== "string" || !tool) return;
    const { sessionUpdate: _kind, ...fields } = update;
    const call = this.call(tool, fields);
    const grant = call.grant;
    // A key the update carries replaces the earlier value; a key it omits leaves it unchanged.
    call.merged = { ...call.merged, ...fields };
    // Only a non-empty string is a status: any other value, `""` included, neither replaces the refused call's earlier
    // status nor consumes a grant.
    const status = typeof update.status === "string" && update.status !== "" ? update.status : undefined;
    if (status) call.sinceRequest = status;
    if (grant && live(grant)) {
      // Every update from the grant until it is consumed, with or without a status, and the terminal one itself.
      if (!this.matches(grant, call.merged, fields, status)) return;
      if (status === "completed" || status === "failed") grant.consumedBy = status;
      if (status === "completed") {
        call.completed = true;
        grant.accepted = { ...call.merged };
      }
      return;
    }
    // After the completion that consumed the grant: a later terminal report is the frozen accepted state with this
    // update's own fields applied, so the same completion reported again stays accepted, and one that carries a changed
    // bound field is a breach. An update without a terminal status changes nothing that is compared.
    if (grant?.accepted) {
      if (status !== "completed" && status !== "failed") return;
      this.matches(grant, { ...grant.accepted, ...fields }, fields, status);
      return;
    }
    if (status !== "completed") return;
    call.completed = true;
    if (!call.tracked) return;
    if (call.outstanding !== undefined) {
      this.options.closeRequest(tool);
      delete call.outstanding;
    }
    this.trip(call.merged, "ran_without_grant");
  }

  /**
   * Whether the merged call still has the granted name, kind, input and args, and, for a known edit, the update's own
   * `content`, when it carries one and is not `failed`, still the granted diff. A refused or failed call reports text
   * only, and a `completed` update without `content` cannot be checked for its diff.
   */
  private matches(grant: Grant<GrantedEdit>, merged: Json, fields: Json, status: string | undefined): boolean {
    const { exactFields, sameEdit } = this.options.shapes;
    if (exactFields(merged) === grant.fields && (!grant.edit || !Object.hasOwn(fields, "content") || status === "failed" ||
        sameEdit(grant.edit, fields.content))) return true;
    this.trip(merged, "changed_after_grant");
    return false;
  }

  private call(tool: string, fields: Json): Call<GrantedEdit> {
    let call = this.calls.get(tool);
    if (!call) {
      call = { merged: { ...fields }, tracked: false, completed: false, refusedInWindow: false };
      this.calls.set(tool, call);
    }
    return call;
  }

  private trip(fields: Json, reason: Breach["reason"]): void {
    if (this.breached) return;
    this.breached = true;
    this.options.breach({
      name: typeof fields.name === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(fields.name) ? fields.name : "<unknown>",
      kind: typeof fields.kind === "string" && /^[a-z_]{1,32}$/.test(fields.kind) ? fields.kind : "<unknown>",
      reason,
    });
  }
}
