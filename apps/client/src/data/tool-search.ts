// Claude Code's ToolSearch asks before it looks up deferred tools. Its input (pinned SDK 0.3.332, `ToolSearch` schema) is
// `{ query: string, max_results?: number }`: `select:<name>,<name>` loads those tools by name, anything else is a keyword
// search. Finding a tool does not approve running it. The terms are the agent's text: plain, no invisible or
// direction-changing character, shown whole. Pure; nothing is logged.
import { cutAt, cutNote, plainValue, stripUntrusted } from "./network-host";

export const TOOL_SEARCH_TOOL = "ToolSearch";
export const TOOL_SEARCH_TITLE = "查找可用工具";
export const TOOL_SEARCH_NOTE = "只是查找工具，不会运行它们。";

export type ToolSearchTerms = {
  /** The tool names of a `select:` list, one each; a keyword query is its own single entry. */
  names: string[];
  /** Whether `names` are tool names the agent selected, or the words it searches for. */
  select: boolean;
  /** `max_results`, when the input has one. */
  maxResults?: number;
  /** Why the shown terms are not exactly what was sent. */
  note?: string;
};

const MAX_QUERY = 20_000;

export function toolSearchTerms(input: unknown): ToolSearchTerms {
  const fields = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const full = typeof fields.query === "string" ? fields.query : "";
  const sent = cutAt(full, MAX_QUERY);
  const removed = stripUntrusted(sent).removed;
  const query = plainValue(sent).trim();
  const select = /^select:/i.test(query);
  const names = select
    ? query.slice("select:".length).split(",").map((name) => name.trim()).filter(Boolean)
    : query ? [query] : [];
  const max = fields.max_results;
  return {
    names: names.length ? names : ["（没有给出）"], select,
    ...(typeof max === "number" && Number.isSafeInteger(max) && max >= 0 && { maxResults: max }),
    ...((removed || sent.length < full.length) && {
      note: [...(removed ? ["已移除不可见字符"] : []), ...(sent.length < full.length ? [cutNote(full.length)] : [])].join("；"),
    }),
  };
}

/** The terms as one line, for a summary or a name read aloud: whole. */
export const toolSearchLine = (terms: ToolSearchTerms): string => terms.names.join("、");
