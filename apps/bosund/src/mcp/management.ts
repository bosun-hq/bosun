import type { CommandEnvelope, McpRuleTarget } from "@bosun/protocol";
import type { CommandDisposition } from "../store.ts";
import { CommandError } from "../commands.ts";
import { McpOAuth, McpOAuthError, type McpOAuthRegistration } from "./oauth.ts";
import { McpRules, isMcpRisk, type McpRisk, type McpRuleBinding } from "./rules.ts";

interface ManagedTool { id: string; name: string; metadataRisk: McpRisk }
export interface ManagedMcpRegistration {
  id: string;
  name: string;
  scope: "user" | "project";
  project?: string;
  status: "connected" | "needs_auth" | "failed" | "disabled";
  tools: readonly ManagedTool[];
  oauth?: McpOAuthRegistration;
  endpoint?: string;
  /** The adapter must consult the same rule store immediately before each invocation. */
  enforcesRules: boolean;
  /** Bosund-owned tools have locally enforced classifications. */
  fixedRisk?: boolean;
}

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const accepted = { outcome: "accepted", disposition: "applied" } as const;

export class McpManagement {
  readonly oauth: McpOAuth;

  constructor(
    readonly rules: McpRules,
    private readonly registrations: () => readonly ManagedMcpRegistration[],
    isActiveClient: (device: string) => boolean,
    onChange: () => void,
    private readonly isLiveSession: (session: string) => boolean,
    readonly projectWorkspace: (project: string) => string | undefined,
    private readonly sessionBinding: (thread: string) => McpRuleBinding | undefined,
    private readonly now: () => number,

  ) {
    this.oauth = new McpOAuth({ registration: id => this.registration(id)?.oauth, isActiveClient, onChange });
  }

  registration(id: string): ManagedMcpRegistration | undefined {
    const matches = this.registrations().filter(server => server.id === id);
    return matches.length === 1 ? matches[0] : undefined;
  }

  target(server: ManagedMcpRegistration): McpRuleTarget {
    return server.scope === "project" && server.project
      ? { scope: "project", project: server.project }
      : { scope: "machine" };
  }

  listManagedRules(cursor?: string) {
    return this.rules.list(cursor, id => {
      const registration = this.registration(id);
      return registration && this.target(registration);
    }, rule => {
      const live = rule.thread && this.sessionBinding(rule.thread);
      return !!live && live.session === rule.session && live.runtimeGen === rule.runtimeGen;
    });
  }

  private permission(body: Record<string, unknown>, envelope: CommandEnvelope,
    closed: (...keys: string[]) => void): CommandDisposition {
    if (body.op === "permission_rule_list") {
      closed("cursor");
      if (body.cursor !== undefined && !identifier(body.cursor)) throw new CommandError("invalid");
      return { ...accepted, permissions: this.listManagedRules(body.cursor as string | undefined) };
    }
    if (body.op === "permission_rule_revoke") {
      closed("rule", "ifRevision");
      if (!identifier(body.rule) || !Number.isSafeInteger(body.ifRevision) || (body.ifRevision as number) < 1) {
        throw new CommandError("invalid");
      }
      return { ...accepted, permissions: { revoked: this.rules.revoke(envelope) } };
    }
    closed("rule", "ifRevision", "effect", "tool", "pattern", "scope", "project", "thread");
    const { rule, ifRevision, effect, scope, pattern, project, thread } = body;
    if (rule === undefined ? ifRevision !== undefined : !identifier(rule) ||
        !Number.isSafeInteger(ifRevision) || (ifRevision as number) < 1) throw new CommandError("invalid");
    if (effect !== "allow" && effect !== "deny" && effect !== "ask") throw new CommandError("invalid");
    if (!pattern || typeof pattern !== "object" || Array.isArray(pattern)) throw new CommandError("invalid");
    const selector = pattern as Record<string, unknown>;
    if (selector.kind === "argv_prefix" || selector.kind === "path_glob") throw new CommandError("unsupported_setting");
    if (selector.kind !== "mcp_tool" || Object.keys(selector).length !== 3 ||
        !identifier(selector.server) || !identifier(selector.name) || body.tool !== selector.name) throw new CommandError("invalid");
    const server = this.registration(selector.server);
    const tool = server?.tools.find(entry => entry.id === selector.name);
    if (!server || !tool || server.status === "disabled") throw new CommandError("invalid");
    let target: McpRuleTarget;
    let binding: McpRuleBinding = {};
    if (scope === "session" && identifier(thread) && project === undefined) {
      const live = this.sessionBinding(thread);
      if (!live) throw new CommandError("not_found");
      target = { scope, thread };
      binding = live;
    } else if (scope === "project" && identifier(project) && thread === undefined) {
      const workspace = this.projectWorkspace(project);
      if (!workspace) throw new CommandError("not_found");
      target = { scope, project };
      binding = { project, workspace };
    } else if (scope === "machine" && project === undefined && thread === undefined) {
      target = { scope };
    } else {
      throw new CommandError("invalid");
    }
    if (server.scope === "project" && scope !== "machine" && binding.project !== server.project) throw new CommandError("invalid");
    if (!server.enforcesRules) throw new CommandError("unsupported_setting");
    const risk = this.rules.effectiveRisk(server.id, tool.id, tool.metadataRisk);
    if (effect === "allow" && risk === "unclassified") throw new CommandError("unclassified_tool");
    return { ...accepted, permissions: { rule: this.rules.edit(server.id, tool.id, risk, effect, target, binding, envelope, this.now(), this.target(server)) } };
  }

  forProject(project: string): readonly ManagedMcpRegistration[] {
    return this.registrations().slice(0, 64).filter(server => server.enforcesRules && server.endpoint &&
      server.status !== "disabled" && (server.scope === "user" || server.project === project));
  }

  inventory() {
    return this.registrations().slice(0, 64).map(({ id, name, scope, project, status, tools, enforcesRules, fixedRisk }) => {
      const risk = (tool: ManagedTool) => fixedRisk ? tool.metadataRisk : this.rules.effectiveRisk(id, tool.id, tool.metadataRisk);
      return {
        id, name, scope, ...(project && { project }),
        status: status === "needs_auth" && this.oauth.connected(id) ? "connected" as const : status,
        tools: tools.slice(0, 256).map(tool => {
          const classification = risk(tool);
          const target: McpRuleTarget = scope === "project" && project ? { scope, project } : { scope: "machine" };
          const workspace = project && this.projectWorkspace(project);
          const decision = this.rules.decision(id, tool.id, classification, undefined, enforcesRules,
            { ...(project && { project }), ...(workspace && { workspace }) }, target);
          const setting = decision === "allow" || (fixedRisk && decision === "ask") ? "always_allow" : decision;
          return { id: tool.id, name: tool.name, risk: classification, setting };
        }),
        rules: this.rules.inventory(id, tool => {
          const current = tools.find(entry => entry.id === tool);
          return current && risk(current);
        }, this.isLiveSession, scope === "project" && project ? { scope, project } : { scope: "machine" }),
      };
    });
  }

  apply(body: Record<string, unknown>, envelope: CommandEnvelope): CommandDisposition | Promise<CommandDisposition> {
    const closed = (...keys: string[]) => {
      if (Object.keys(body).some(key => key !== "op" && !keys.includes(key))) throw new CommandError("invalid");
    };
    if (body.op === "permission_rule_list" || body.op === "permission_rule_edit" || body.op === "permission_rule_revoke") {
      return this.permission(body, envelope, closed);
    }
    if (body.op === "mcp_rule_revoke") {
      closed("rule");
      if (!identifier(body.rule)) throw new CommandError("invalid");
      this.rules.revoke(envelope);
      return accepted;
    }
    if (!identifier(body.server)) throw new CommandError("invalid");
    const server = this.registration(body.server);
    if (!server || server.status === "disabled") throw new CommandError("stale_registration");
    try {
      switch (body.op) {
        case "mcp_auth_start":
          closed("server");
          if (!server.oauth) throw new CommandError("oauth_unavailable");
          return { ...accepted, mcpAuth: this.oauth.start(server.id, envelope.from) };
        case "mcp_auth_callback":
          closed("server", "request", "state", "code");
          if (!identifier(body.request) || typeof body.state !== "string" || !body.state || body.state.length > 512 ||
              typeof body.code !== "string" || !body.code || body.code.length > 8192) throw new CommandError("invalid");
          return this.oauth.callback({ server: server.id, request: body.request, state: body.state, code: body.code }, envelope.from)
            .then(() => accepted, error => {
              if (error instanceof McpOAuthError) throw new CommandError(error.reason);
              throw error;
            });
        case "mcp_tool_classify":
        case "mcp_tool_setting": {
          const tool = server.tools.find(entry => entry.id === body.tool);
          if (!identifier(body.tool)) throw new CommandError("invalid");
          if (!tool) throw new CommandError("not_found");
          if (body.op === "mcp_tool_classify") {
            closed("server", "tool", "risk");
            if (server.fixedRisk) {
              if (!isMcpRisk(body.risk)) throw new CommandError("invalid");
              if (body.risk !== tool.metadataRisk && body.risk !== "unclassified") throw new CommandError("risk_changed");
            } else {
              this.rules.classify(server.id, tool.id, envelope, tool.metadataRisk);
            }
          } else {
            closed("server", "tool", "setting", "expectedRisk");
            const risk = server.fixedRisk ? tool.metadataRisk : this.rules.effectiveRisk(server.id, tool.id, tool.metadataRisk);
            if (!isMcpRisk(risk) || (body.setting !== "always_allow" && body.setting !== "ask" && body.setting !== "deny")) {
              throw new CommandError("invalid");
            }
            if (body.setting === "always_allow") {
              if (risk === "unclassified") throw new CommandError("unclassified_tool");
              if (body.expectedRisk !== risk) throw new CommandError("risk_changed");
            }
            if (!server.enforcesRules) throw new CommandError("mcp_config_update_failed");
            const target = this.target(server);
            const workspace = target.scope === "project" ? this.projectWorkspace(target.project) : undefined;
            if (target.scope === "project" && !workspace) throw new CommandError("mcp_config_update_failed");
            this.rules.set(server.id, tool.id, risk, envelope, target,
              workspace ? { workspace } : {}, this.now());
          }
          return accepted;
        }
        default:
          throw new CommandError("unsupported_op");
      }
    } catch (error) {
      if (error instanceof McpOAuthError) throw new CommandError(error.reason);
      throw error;
    }
  }
}
