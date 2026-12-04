import { basename } from "node:path";
import type { PermissionMode, RuleEffect } from "@bosun/protocol";
import { approvalPathMatches, classifyApprovalPath } from "./approval-path-policy.ts";
import { validProjectPath } from "./files/path-policy.ts";

export type ApprovalPolicyMode = PermissionMode;
export type ApprovalPolicyDecision = RuleEffect;

interface ApprovalPolicyPaths {
  /** Every target must be resolved within the project. Omit if any target is unverified. */
  paths?: readonly string[];
  lexicalPaths?: readonly string[];
  outsideProject?: boolean;
  pathTargetsUnknown?: boolean;
}

export interface ApprovalPolicyAction extends ApprovalPolicyPaths {
  kind: "read" | "edit" | "create" | "command" | "mcp" | "unknown";
  tool: string;
  /** Checkout-relative path basis when the runtime cwd is nested. */
  projectRuleTarget?: ApprovalPolicyPaths;
  protectedEdit?: boolean;
  /** Structured executable and arguments from the runtime, never a split shell string. */
  argv?: readonly string[];
  /** All statically verified executable invocations, including nested invocations. */
  argvSegments?: readonly (readonly string[])[];
  /** Syntactic segments supply deny/ask evidence only. */
  shellSegments?: readonly (readonly string[])[];
  mcp?: { server: string; tool: string };
  /** Set only for an independently classified read-only MCP tool. */
  readOnly?: boolean;
}

/** Return only a verified confined physical target. */
export function projectRelativeApprovalPath(projectRoot: string, path: string): string | undefined {
  const target = classifyApprovalPath(projectRoot, path);
  return target.outsideProject ? undefined : target.canonical;
}

export type ApprovalRulePattern =
  | { kind: "argv_prefix"; argv: readonly string[] }
  | { kind: "path_glob"; glob: string }
  | { kind: "mcp_tool"; server: string; name: string };

export interface ApprovalPolicyRule {
  id: string;
  effect: ApprovalPolicyDecision;
  tool: string;
  pattern: ApprovalRulePattern;
  scope: "session" | "project" | "machine";
  machine: string;
  project?: string;
  thread?: string;
  source: { device: string; at: number };
}

export { normalizePermissionMode as normalizeApprovalMode } from "@bosun/protocol";

const fileReaders = new Set(["Read", "Glob", "Grep", "LS"]);

function ruleMatches(rule: ApprovalPolicyRule, action: ApprovalPolicyAction): boolean {
  const pattern = rule.pattern;
  const sharedReadDeny = pattern.kind === "path_glob" && rule.effect === "deny" &&
    fileReaders.has(rule.tool) && fileReaders.has(action.tool);
  if (rule.tool !== action.tool && !sharedReadDeny) return false;
  switch (pattern.kind) {
    case "argv_prefix":
      if (action.kind !== "command" && action.kind !== "read" || pattern.argv.length === 0) return false;
      if (rule.effect === "allow") return false;
      const segments = commandSegments(action);
      if (segments) return segments.some(segment => argvMatches(pattern.argv, segment));
      return !action.shellSegments?.length || action.shellSegments.some(segment => shellMatches(pattern.argv, segment));
    case "path_glob": {
      if (!validProjectPath(pattern.glob, false)) return false;
      const target = action.projectRuleTarget ?? action;
      const paths = target.paths ?? [];
      if (rule.effect === "allow") {
        return !action.outsideProject && !action.pathTargetsUnknown && !target.outsideProject &&
          !target.pathTargetsUnknown && paths.length > 0 &&
          paths.every(path => approvalPathMatches(pattern.glob, path, "allow"));
      }
      if (target.pathTargetsUnknown && !target.outsideProject) return true;
      return [...paths, ...(target.lexicalPaths ?? [])].some(path =>
        approvalPathMatches(pattern.glob, path, rule.effect));
    }
    case "mcp_tool":
      if (action.kind !== "mcp") return false;
      if (!action.mcp) return rule.effect !== "allow";
      return action.mcp.server === pattern.server && action.mcp.tool === pattern.name;
  }
}

function commandSegments(action: ApprovalPolicyAction): readonly (readonly string[])[] | undefined {
  const segments = action.argvSegments ?? (action.argv ? [action.argv] : undefined);
  return segments?.length && segments.every(segment => segment.length > 0) ? segments : undefined;
}

function shellMatches(prefix: readonly string[], segment: readonly string[]): boolean {
  const executable = segment[0];
  return !!prefix[0] && !!executable && basename(prefix[0]) === basename(executable) &&
    prefix.slice(1).every((arg, index) => segment[index + 1] === arg);
}

function argvMatches(prefix: readonly string[], segment: readonly string[]): boolean {
  return prefix.length > 0 && prefix.every((arg, index) => segment[index] === arg);
}

/** Rules must come from the verified store and already match this runtime's scope. */
export function evaluateApprovalPolicy(
  mode: ApprovalPolicyMode | "auto",
  action: ApprovalPolicyAction,
  rules: readonly ApprovalPolicyRule[],
  remembered = false,
): ApprovalPolicyDecision {
  const intrinsicRead = action.kind === "read" || (action.kind === "mcp" && action.readOnly === true);
  if (mode === "read_only" && (!intrinsicRead || action.outsideProject)) return "deny";

  if (rules.some(rule => rule.effect === "deny" && ruleMatches(rule, action))) return "deny";
  if (action.outsideProject || action.protectedEdit) return "ask";
  if (intrinsicRead) return "allow";
  if (rules.some(rule => rule.effect === "ask" && ruleMatches(rule, action))) return "ask";

  // Exact remembered grants for confined built-in read tools still honor deny/ask/read_only above.
  if (remembered && fileReaders.has(action.tool)) return "allow";
  if (action.kind === "unknown") return "ask";
  if (action.kind === "command") {
    const segments = commandSegments(action);
    if (!segments) return "ask";
    const allows = rules.filter(rule => rule.effect === "allow" && rule.tool === action.tool &&
      rule.pattern.kind === "argv_prefix").map(rule => rule.pattern as Extract<ApprovalRulePattern, { kind: "argv_prefix" }>);
    if (allows.length > 0) {
      return segments.every(segment => allows.some(rule => argvMatches(rule.argv, segment))) ? "allow" : "ask";
    }
  }
  if (rules.some(rule => rule.effect === "allow" && ruleMatches(rule, action)) || remembered) return "allow";
  if (mode === "full_access") return "allow";
  if ((mode === "auto_edit" || mode === "auto") && (action.kind === "edit" || action.kind === "create") &&
    !action.pathTargetsUnknown && action.paths?.length && action.paths.every(path => validProjectPath(path, false))) return "allow";
  return "ask";
}
