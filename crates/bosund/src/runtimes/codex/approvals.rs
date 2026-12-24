//! Codex's approval requests: commands, network access, file changes and extra permissions, matching
//! `apps/bosund/src/adapters/codex/approvals.ts`.

use super::*;

/// What every request of one turn shares.
pub(super) struct ApprovalRequests {
    pub rpc: Arc<CodexRpc>,
    pub req_id: Value,
    /// The Bosun thread, not the native one.
    pub thread_id: String,
    pub cwd: PathBuf,
    pub runtime_gen: String,
    pub mode: PermissionMode,
    pub interaction: Option<RuntimeInteractionCtx>,
    pub events: Option<mpsc::UnboundedSender<TurnEvent>>,
    pub req_turn_gen: u64,
    pub turn_gen: Arc<AtomicU64>,
    /// A subagent's request. Its answer never becomes a rule.
    pub child: bool,
    pub withdrawn: oneshot::Receiver<()>,
}

struct Card {
    kind: ApprovalType,
    action_kind: ActionKind,
    tool: String,
    action: Value,
    choices: Vec<ApprovalChoice>,
    scopes: Vec<ApprovalScope>,
    summary: String,
    cwd: String,
    command: Option<Value>,
    changes: Option<Value>,
    exact_key: Option<String>,
}

impl ApprovalRequests {
    async fn reply(&self, result: Value) {
        write_codex_reply(&self.rpc.stdin, &json!({ "id": self.req_id, "result": result })).await;
    }

    async fn decide(&self, decision: &str) {
        self.reply(json!({ "decision": decision })).await;
    }

    fn evaluate(&self, ctx: &RuntimeInteractionCtx, action: &ApprovalPolicyAction) -> RuleEffect {
        ctx.permissions.evaluate(
            self.mode,
            action,
            &PolicyEvalContext {
                project: ctx.project_id.clone(),
                thread: Some(self.thread_id.clone()),
                runtime_gen: Some(self.runtime_gen.clone()),
            },
        )
    }

    fn exact_key(&self, ctx: &RuntimeInteractionCtx, cwd: &str, kind: ApprovalType, action: &Value) -> Option<String> {
        compute_exact_action_key(ctx.project_id.as_deref(), Some(cwd), Some("codex"), kind, action).ok()
    }

    fn scopes(&self, ctx: &RuntimeInteractionCtx, rememberable: bool) -> Vec<ApprovalScope> {
        let mut scopes = vec![ApprovalScope::Once];
        if rememberable && !self.child {
            scopes.push(ApprovalScope::Session);
            if ctx.project_id.is_some() {
                scopes.push(ApprovalScope::Project);
            }
            scopes.push(ApprovalScope::Machine);
        }
        scopes
    }

    pub(super) async fn command(self, params: Value) {
        if self.mode == PermissionMode::FullAccess {
            return self.decide("acceptForSession").await;
        }
        // Input to a running program, and checkpoints an organization manages, are not commands.
        // Their cards would show the person something else than what they allow.
        if params["kind"].as_str().is_some_and(|kind| kind != "command") {
            return self.decide("decline").await;
        }
        let Some(ctx) = self.interaction.clone() else {
            return self.decide("decline").await;
        };
        let raw_cmd = params.get("command").cloned().unwrap_or(Value::Null);
        let cwd = params["cwd"].as_str().map(str::to_owned)
            .unwrap_or_else(|| self.cwd.to_string_lossy().into_owned());
        let mut policy_action = ApprovalPolicyAction {
            kind: Some(ActionKind::Command),
            tool: "Bash".to_owned(),
            ..Default::default()
        };
        let (mut summary, command) = match &raw_cmd {
            Value::Array(parts) => {
                let argv: Vec<String> =
                    parts.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect();
                policy_action = ApprovalPolicyAction::command("Bash", argv.clone());
                (argv.join(" "), json!(argv))
            }
            Value::String(shell) => {
                policy_action.shell_segments = parse_shell_command_segments(shell);
                (shell.clone(), json!({ "shell": shell }))
            }
            _ => ("command".to_owned(), Value::Null),
        };
        let field = |name: &str| params.get(name).cloned().unwrap_or(Value::Null);
        let network = field("networkApprovalContext");
        let mut action = json!({
            "command": command,
            "cwd": cwd,
            "env": field("env"),
            "additionalPermissions": field("additionalPermissions"),
            "network": network,
            "environmentId": field("environmentId"),
            "policyAmendment": field("proposedExecpolicyAmendment"),
            "networkPolicyAmendments": field("proposedNetworkPolicyAmendments"),
        });
        let mut kind = ApprovalType::Command;
        if let Some(host) = network["host"].as_str() {
            kind = ApprovalType::Network;
            action["hosts"] = json!([host]);
            action["ports"] = network.get("port").filter(|p| !p.is_null()).map_or_else(|| json!([]), |p| json!([p]));
            summary = host.to_owned();
            // A rule for the command does not allow the host it wants to reach.
            policy_action = ApprovalPolicyAction { tool: "network".to_owned(), ..Default::default() };
        } else if !params["additionalPermissions"].is_null() {
            policy_action.shell_segments = None;
            policy_action.argv = None;
            policy_action.argv_segments = None;
        }
        let exact_key = self.exact_key(&ctx, &cwd, kind, &action);
        policy_action.exact_action_key = exact_key.clone();
        match self.evaluate(&ctx, &policy_action) {
            RuleEffect::Allow => return self.decide("accept").await,
            RuleEffect::Deny => return self.decide("decline").await,
            RuleEffect::Ask => {}
        }
        let session_offered = params["availableDecisions"].as_array()
            .is_none_or(|offered| offered.iter().any(|d| d == "acceptForSession"));
        let rememberable = kind == ApprovalType::Command && !self.child;
        let mut choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline, ApprovalChoice::Cancel];
        if rememberable {
            choices.insert(1, ApprovalChoice::ApproveSession);
        }
        // Bind the optional Bosun follow-up to the exact native approval.
        // The command rule key above does not include presentation metadata.
        let feedback = kind == ApprovalType::Command
            && params["itemId"].as_str().is_some_and(|id| !id.is_empty());
        if feedback {
            action["declineFeedback"] = json!(NATIVE_DECLINE_FEEDBACK);
        }
        let card = Card {
            kind,
            action_kind: if kind == ApprovalType::Network { ActionKind::Unknown } else { ActionKind::Command },
            tool: if kind == ApprovalType::Network { "network" } else { "Bash" }.to_owned(),
            action,
            choices,
            scopes: self.scopes(&ctx, rememberable),
            summary: summary.chars().take(200).collect(),
            cwd,
            command: (!command.is_null()).then_some(command),
            changes: None,
            exact_key,
        };
        self.ask(ctx, &params, card, feedback, |choice| json!({ "decision": match choice {
            Some(ApprovalChoice::ApproveOnce) => "accept",
            // Bosun remembers the command itself. Name only decisions that Codex offered.
            Some(ApprovalChoice::ApproveSession) if session_offered => "acceptForSession",
            Some(ApprovalChoice::ApproveSession) => "accept",
            Some(ApprovalChoice::Decline) => "decline",
            Some(ApprovalChoice::Cancel) | None => "cancel",
        }})).await;
    }

    pub(super) async fn file_change(self, params: Value, patches: &Mutex<HashMap<String, Value>>) {
        if self.mode == PermissionMode::FullAccess {
            return self.decide("accept").await;
        }
        let changes = match params.get("changes").filter(|v| v.is_array()) {
            Some(changes) => changes.clone(),
            None => match params["itemId"].as_str() {
                Some(id) => {
                    let key = super::patch_key(&params, id);
                    patches.lock().await.get(&key).cloned().unwrap_or_else(|| json!([]))
                }
                None => json!([]),
            },
        };
        // Nobody can decide about a change they cannot see.
        if changes.as_array().is_none_or(Vec::is_empty) {
            return self.decide("decline").await;
        }
        let Some(ctx) = self.interaction.clone() else {
            return self.decide("decline").await;
        };
        let root = ctx.project_root.clone().unwrap_or_else(|| self.cwd.clone());
        let target = FileTargets::read(&root, &params, &changes);
        let action = json!({
            "changes": target.bound,
            "grantRoot": params.get("grantRoot").cloned().unwrap_or(Value::Null),
        });
        let cwd = self.cwd.to_string_lossy().into_owned();
        let exact_key = self.exact_key(&ctx, &cwd, ApprovalType::FileChange, &action);
        let mut policy_action = target.policy;
        policy_action.exact_action_key = exact_key.clone();
        match self.evaluate(&ctx, &policy_action) {
            RuleEffect::Allow => return self.decide("accept").await,
            RuleEffect::Deny => return self.decide("decline").await,
            RuleEffect::Ask => {}
        }
        let rememberable = !policy_action.protected_edit && !policy_action.outside_project && !self.child;
        let mut choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline, ApprovalChoice::Cancel];
        if rememberable {
            choices.insert(1, ApprovalChoice::ApproveSession);
        }
        let tool = policy_action.tool.clone();
        let card = Card {
            kind: ApprovalType::FileChange,
            action_kind: policy_action.action_kind(),
            summary: changes[0]["path"].as_str()
                .map_or_else(|| "fileChange".to_owned(), |path| format!("{tool} {path}")),
            tool,
            action,
            choices,
            scopes: self.scopes(&ctx, rememberable),
            cwd,
            command: None,
            changes: Some(changes),
            exact_key,
        };
        self.ask(ctx, &params, card, false, |choice| json!({ "decision": match choice {
            Some(ApprovalChoice::ApproveOnce) => "accept",
            Some(ApprovalChoice::ApproveSession) => "acceptForSession",
            Some(ApprovalChoice::Decline) => "decline",
            Some(ApprovalChoice::Cancel) | None => "cancel",
        }})).await;
    }

    /// More sandbox permissions for the rest of the turn.
    pub(super) async fn permissions(self, params: Value) {
        let requested = &params["permissions"];
        let mut granted = Map::new();
        for key in ["network", "fileSystem"] {
            if let Some(value) = requested.get(key).filter(|v| !v.is_null()) {
                granted.insert(key.to_owned(), value.clone());
            }
        }
        let answer = |granted: Map<String, Value>| json!({ "permissions": granted, "scope": "turn" });
        if self.mode == PermissionMode::FullAccess {
            return self.reply(answer(granted)).await;
        }
        let (Some(ctx), Some(cwd), true, true) = (
            self.interaction.clone(),
            params["cwd"].as_str().map(str::to_owned),
            requested.is_object(),
            self.mode != PermissionMode::ReadOnly,
        ) else {
            return self.reply(answer(Map::new())).await;
        };
        let card = Card {
            kind: ApprovalType::Permissions,
            action_kind: ActionKind::Unknown,
            tool: "permissions".to_owned(),
            action: json!({ "permissions": requested, "cwd": cwd, "scopes": ["once"] }),
            choices: vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline],
            scopes: vec![ApprovalScope::Once],
            summary: "permissions".to_owned(),
            cwd,
            command: None,
            changes: None,
            exact_key: None,
        };
        self.ask(ctx, &params, card, false, |choice| {
            answer(if choice == Some(ApprovalChoice::ApproveOnce) { granted } else { Map::new() })
        }).await;
    }

    /// Shows the card, waits, records the answer and replies. `None` is a cancelled request.
    async fn ask(
        mut self,
        ctx: RuntimeInteractionCtx,
        params: &Value,
        card: Card,
        feedback: bool,
        result: impl FnOnce(Option<ApprovalChoice>) -> Value,
    ) {
        let request = new_interaction_id("apr");
        let item = new_interaction_id("itm");
        let native = json!({
            "provider": "codex",
            "thread": self.thread_id,
            "item": params.get("itemId").cloned().unwrap_or(Value::Null),
            "requestId": self.req_id,
        });
        let mut detail = json!({
            "action": card.action,
            "native": native,
            "choices": card.choices.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "scopes": card.scopes.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        });
        if let Some(changes) = &card.changes {
            detail["diff"] = json!(combine_codex_changes_diff(Some(changes)));
            detail["changes"] = changes.clone();
        } else {
            detail["command"] = card.command.clone().unwrap_or(Value::Null);
            detail["cwd"] = json!(card.cwd);
        }
        let details = PendingApprovalDetails {
            item_id: item.clone(),
            run_id: None,
            approval_type: card.kind,
            action_kind: Some(card.action_kind),
            tool: Some(card.tool.clone()),
            action: card.action,
            choices: card.choices,
            scopes: card.scopes,
            native,
            runtime_gen: self.runtime_gen.clone(),
            project: ctx.project_id.clone(),
            workspace: Some(card.cwd.clone()),
            runtime: Some("codex".to_owned()),
            reason: params["reason"].as_str().map(str::to_owned),
            title: None,
            cwd: Some(card.cwd),
            path: None,
            command: card.command,
            changes: card.changes,
            plan_hash: None,
            plan_modes: Vec::new(),
            exact_action_key: card.exact_key,
            profile: None,
        };
        let bind = compute_bind_digest(&details.bind_input(&request))
            .unwrap_or_else(|_| sha256_b64u(&request));
        if self.turn_gen.load(Ordering::SeqCst) != self.req_turn_gen {
            return self.reply(result(None)).await;
        }
        // A subagent can outlive the turn that shows its cards.
        let Some(tx) = self.events.clone().filter(|tx| !tx.is_closed()) else {
            return self.reply(result(Some(ApprovalChoice::Decline))).await;
        };
        let answer = ctx.broker.register_approval(&self.thread_id, &request, &bind, details);
        let _ = tx.send(TurnEvent::ApprovalRequested {
            item_id: item.clone(),
            request_id: request.clone(),
            bind,
            approval_type: card.kind.as_str().to_owned(),
            tool: card.tool,
            summary: card.summary,
            detail,
        });
        let resolution = tokio::select! {
            resolution = answer => resolution.ok(),
            Ok(()) = &mut self.withdrawn => {
                ctx.broker.cancel_approval(&self.thread_id, &request, "resolved_elsewhere");
                None
            }
        }
        .filter(|resolution| !resolution.cancelled);
        let choice = resolution.as_ref().map(|r| r.decision);
        // Publish before replying: a runtime may finish immediately on decline.
        let decision = choice.unwrap_or(ApprovalChoice::Cancel).as_str().to_owned();
        let _ = tx.send(codex_approval_outcome(item, request, decision, resolution.filter(|_| {
            feedback && self.turn_gen.load(Ordering::SeqCst) == self.req_turn_gen
        })));
        self.reply(result(choice)).await;
    }
}

struct FileTargets {
    policy: ApprovalPolicyAction,
    bound: Vec<Value>,
}

impl FileTargets {
    /// Fails closed: a path outside the project, a protected or hidden one, a symlink, a move, a
    /// delete, a wider write root or an unreadable entry always asks.
    fn read(root: &Path, params: &Value, changes: &Value) -> Self {
        let mut policy = ApprovalPolicyAction::default();
        let mut bound = Vec::new();
        let (mut all_add, mut any_delete, mut unknown) = (true, false, false);
        let inspect = |policy: &mut ApprovalPolicyAction, path: &str| {
            let target = classify_approval_path(root, path);
            policy.outside_project |= target.outside_project;
            policy.path_targets_unknown |= !target.resolved || target.canonical.is_none();
            policy.protected_edit |= target.protected_path
                || target.regular_file_or_new != Some(true)
                || [&target.canonical, &target.lexical].into_iter().flatten()
                    .any(|path| is_hidden_or_linked(root, path));
            policy.paths.extend(target.canonical);
            policy.lexical_paths.extend(target.lexical);
        };
        let entries = changes.as_array().map(Vec::as_slice).unwrap_or_default();
        for entry in entries {
            let kind = entry.pointer("/kind/type").or_else(|| entry.get("kind"))
                .and_then(Value::as_str).unwrap_or("");
            let path = entry["path"].as_str().unwrap_or("");
            match kind {
                "add" => {}
                "update" => all_add = false,
                "delete" => (all_add, any_delete) = (false, true),
                _ => (all_add, unknown) = (false, true),
            }
            inspect(&mut policy, path);
            let mut change = json!({
                "path": path,
                "kind": kind,
                "diffSha256": sha256_b64u(entry["diff"].as_str().unwrap_or("")),
            });
            if let Some(moved) = entry.pointer("/kind/move_path").and_then(Value::as_str) {
                all_add = false;
                policy.protected_edit = true;
                inspect(&mut policy, moved);
                change["movePath"] = json!(moved);
            }
            bound.push(change);
        }
        policy.path_targets_unknown |= entries.is_empty() || unknown;
        policy.protected_edit |= any_delete || !params["grantRoot"].is_null();
        policy.tool = if any_delete { "Delete" } else if all_add && !entries.is_empty() { "Write" } else { "Edit" }.to_owned();
        policy.kind = Some(match (unknown || entries.is_empty(), all_add) {
            (true, _) => ActionKind::Unknown,
            (_, true) => ActionKind::Create,
            _ => ActionKind::Edit,
        });
        Self { policy, bound }
    }
}

/// `path` is relative to `root`.
fn is_hidden_or_linked(root: &Path, path: &str) -> bool {
    let Ok(mut current) = root.canonicalize() else { return true };
    for part in path.split('/').filter(|part| !part.is_empty()) {
        if part.starts_with('.') {
            return true;
        }
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return true,
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return true,
        }
    }
    false
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn only_plain_edits_inside_the_project_are_free_of_a_question() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "a").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
        let effect = |params: Value, changes: Value| {
            let action = FileTargets::read(root, &params, &changes).policy;
            crate::approvals::evaluate_approval_policy(PermissionMode::AutoEdit, &action, &[], false)
        };
        let change = |path: &str, kind: Value| json!([{ "path": path, "kind": kind, "diff": "+x" }]);
        let update = || json!({ "type": "update", "move_path": null });
        assert_eq!(effect(json!({}), change("a.txt", update())), RuleEffect::Allow);
        assert_eq!(effect(json!({}), change("new/b.txt", json!("add"))), RuleEffect::Allow);
        assert_eq!(effect(json!({}), change(&root.join("a.txt").to_string_lossy(), update())), RuleEffect::Allow);
        let outside_file = outside.path().join("x").to_string_lossy().into_owned();
        for (params, changes) in [
            (json!({}), change(&outside_file, json!("add"))),
            (json!({}), change("../x", json!("add"))),
            (json!({}), change("link/x", json!("add"))),
            (json!({}), change(".env", update())),
            (json!({}), change("a.txt", json!({ "type": "delete" }))),
            (json!({}), change("a.txt", json!({ "type": "update", "move_path": "c.txt" }))),
            (json!({}), change("a.txt", json!("rewrite"))),
            (json!({ "grantRoot": "/etc" }), change("a.txt", update())),
            (json!({}), json!([])),
        ] {
            assert_eq!(effect(params.clone(), changes.clone()), RuleEffect::Ask, "{params} {changes}");
        }
    }
}
