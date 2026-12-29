//! Codex's approval requests: commands, network access, file changes and extra permissions, matching
//! `apps/bosund/src/adapters/codex/approvals.ts`.

use super::*;
use crate::approvals::canonical_permission_mode;
use crate::runtimes::risky_command;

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

/// The patch of each file change that runs, by item.
#[derive(Default)]
pub(super) struct Patches {
    items: StdMutex<HashMap<String, Value>>,
    changed: watch::Sender<()>,
}

impl Patches {
    fn get(&self, item: &str) -> Option<Value> {
        self.items.lock().unwrap_or_else(|e| e.into_inner()).get(item).cloned()
    }

    pub(super) fn set(&self, item: &str, changes: Option<Value>) {
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        match changes {
            Some(changes) => items.insert(item.to_owned(), changes),
            None => items.remove(item),
        };
        self.changed.send_replace(());
    }

    /// Waits until the item has another patch than `shown`, or none.
    async fn changed(&self, item: &str, shown: Option<&Value>) -> Option<Value> {
        let mut changes = self.changed.subscribe();
        loop {
            let now = self.get(item);
            if now.as_ref() != shown {
                return now;
            }
            if changes.changed().await.is_err() {
                return None;
            }
        }
    }
}

enum Asked {
    /// `None` is a cancelled request.
    Answered(Option<ApprovalChoice>),
    /// The request asks for something else than the card shows.
    Changed,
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
    /// What the card says about a command besides its text.
    effects: Value,
}

impl ApprovalRequests {
    async fn reply(&self, result: Value) {
        write_codex_reply(&self.rpc.stdin, &json!({ "id": self.req_id, "result": result })).await;
    }

    async fn decide(&self, decision: &str) {
        self.reply(json!({ "decision": decision })).await;
    }

    /// Codex's reviewer already decided what automatic mode does alone, and left this to the person.
    fn is_left_to_person(&self) -> bool {
        self.rpc.reviewed.load(Ordering::SeqCst) && canonical_permission_mode(self.mode) == PermissionMode::AutoEdit
    }

    fn evaluate(&self, ctx: &RuntimeInteractionCtx, action: &ApprovalPolicyAction) -> RuleEffect {
        ctx.permissions.evaluate(
            if self.is_left_to_person() { PermissionMode::ApprovalRequired } else { self.mode },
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

    pub(super) async fn command(mut self, params: Value) {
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
        let root = ctx.project_root.clone().unwrap_or_else(|| self.cwd.clone());
        let place = risky_command::Place { cwd: Path::new(&cwd), project: &root };
        let (mut summary, command) = match &raw_cmd {
            Value::Array(parts) => {
                let argv: Vec<String> =
                    parts.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect();
                match shell_script_argv(&argv) {
                    Some((shell, script)) => {
                        policy_action.shell_segments = parse_shell_command_segments(&script);
                        policy_action.shell = Some(shell);
                    }
                    None => policy_action = ApprovalPolicyAction::command("Bash", argv.clone()),
                }
                policy_action.needs_person = risky_command::argv_needs_person(&argv, &place);
                (argv.join(" "), json!(argv))
            }
            Value::String(shell) => {
                // Codex names the shell that runs the command, which says nothing about the command.
                let script = shell_script(shell);
                policy_action.shell_segments = parse_shell_command_segments(script.as_ref().map_or(shell, |(_, script)| script));
                policy_action.shell = script.map(|(shell, _)| shell);
                policy_action.needs_person = risky_command::needs_person(shell, &place);
                (shell.clone(), json!({ "shell": shell }))
            }
            _ => {
                policy_action.needs_person = true;
                ("command".to_owned(), Value::Null)
            }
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
        let item = params["itemId"].as_str().unwrap_or("").to_owned();
        let bound = json!([action["command"], action["cwd"], action["additionalPermissions"]]);
        let again = params["reason"].as_str().is_some_and(|reason| reason.contains("retry without sandbox"))
            && kind == ApprovalType::Command
            && self.rpc.approved.lock().unwrap_or_else(|e| e.into_inner()).get(&item) == Some(&bound);
        match self.evaluate(&ctx, &policy_action) {
            RuleEffect::Ask if again => return self.decide("accept").await,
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
        let effects =
            if kind == ApprovalType::Command { risky_command::card_effects(&raw_cmd, &place) } else { Value::Null };
        let card = Card {
            kind,
            action_kind: if kind == ApprovalType::Network { ActionKind::Unknown } else { ActionKind::Command },
            tool: if kind == ApprovalType::Network { "network" } else { "Bash" }.to_owned(),
            action,
            choices,
            scopes: self.scopes(&ctx, rememberable),
            summary: summary.chars().take(200).collect(),
            cwd,
            effects,
            command: (!command.is_null()).then_some(command),
            changes: None,
            exact_key,
        };
        let Asked::Answered(choice) = self.ask(&ctx, &params, card, feedback, std::future::pending()).await else {
            return;
        };
        let approved = matches!(choice, Some(ApprovalChoice::ApproveOnce | ApprovalChoice::ApproveSession));
        if approved && kind == ApprovalType::Command && !item.is_empty() {
            self.rpc.approved.lock().unwrap_or_else(|e| e.into_inner()).insert(item, bound);
        }
        self.decide(match choice {
            Some(ApprovalChoice::ApproveOnce) => "accept",
            // Bosun remembers the command itself. Name only decisions that Codex offered.
            Some(ApprovalChoice::ApproveSession) if session_offered => "acceptForSession",
            Some(ApprovalChoice::ApproveSession) => "accept",
            Some(ApprovalChoice::Decline) => "decline",
            Some(ApprovalChoice::Cancel) | None => "cancel",
        }).await;
    }

    pub(super) async fn file_change(mut self, params: Value, patches: &Patches) {
        if self.mode == PermissionMode::FullAccess {
            return self.decide("accept").await;
        }
        let Some(ctx) = self.interaction.clone() else {
            return self.decide("decline").await;
        };
        if let Some(changes) = params.get("changes").filter(|v| v.is_array()) {
            self.file_changes(&ctx, &params, changes, std::future::pending()).await;
            return;
        }
        let item = super::patch_key(&params, params["itemId"].as_str().unwrap_or(""));
        // The patch can come after the request, but nobody can decide without it.
        let Ok(mut patch) = tokio::time::timeout(Duration::from_secs(5), patches.changed(&item, None)).await else {
            return self.decide("decline").await;
        };
        while let Some(shown) = patch {
            if !self.file_changes(&ctx, &params, &shown, patches.changed(&item, Some(&shown))).await {
                return;
            }
            patch = patches.get(&item);
        }
    }

    /// Decides about one patch. Returns true when `changed` came first and nothing was decided.
    async fn file_changes(
        &mut self,
        ctx: &RuntimeInteractionCtx,
        params: &Value,
        changes: &Value,
        changed: impl std::future::Future<Output = Option<Value>>,
    ) -> bool {
        // Nobody can decide about a change they cannot see.
        if changes.as_array().is_none_or(Vec::is_empty) {
            self.decide("decline").await;
            return false;
        }
        let root = ctx.project_root.clone().unwrap_or_else(|| self.cwd.clone());
        let target = FileTargets::read(&root, params, changes);
        let action = json!({
            "changes": target.bound,
            "grantRoot": params.get("grantRoot").cloned().unwrap_or(Value::Null),
        });
        let cwd = self.cwd.to_string_lossy().into_owned();
        let exact_key = self.exact_key(ctx, &cwd, ApprovalType::FileChange, &action);
        let mut policy_action = target.policy;
        let codex_home = crate::runtimes::sign_in::codex_auth_file().parent().map(Path::to_owned);
        crate::runtimes::protected_paths::guard(&mut policy_action, ctx, &root, codex_home).await;
        policy_action.exact_action_key = exact_key.clone();
        match self.evaluate(ctx, &policy_action) {
            RuleEffect::Allow => {
                self.decide("accept").await;
                return false;
            }
            RuleEffect::Deny => {
                self.decide("decline").await;
                return false;
            }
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
            scopes: self.scopes(ctx, rememberable),
            command: None,
            changes: Some(crate::runtimes::approval_display::changes(
                &codex_file_changes(&json!({ "changes": changes })), &self.cwd,
            )),
            cwd,
            exact_key,
            effects: Value::Null,
        };
        let Asked::Answered(choice) = self.ask(ctx, params, card, false, changed).await else {
            return true;
        };
        self.decide(match choice {
            Some(ApprovalChoice::ApproveOnce) => "accept",
            Some(ApprovalChoice::ApproveSession) => "acceptForSession",
            Some(ApprovalChoice::Decline) => "decline",
            Some(ApprovalChoice::Cancel) | None => "cancel",
        }).await;
        false
    }

    /// More sandbox permissions for the rest of the turn.
    pub(super) async fn permissions(mut self, params: Value) {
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
        let mode = canonical_permission_mode(PermissionMode::strictest(self.mode, ctx.permissions.mode_cap()));
        if mode == PermissionMode::AutoEdit && !self.is_left_to_person() && writes_stay_inside(&requested["fileSystem"], ctx.project_root.as_deref().unwrap_or(&self.cwd)) {
            return self.reply(answer(granted)).await;
        }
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
            effects: Value::Null,
        };
        if let Asked::Answered(choice) = self.ask(&ctx, &params, card, false, std::future::pending()).await {
            self.reply(answer(if choice == Some(ApprovalChoice::ApproveOnce) { granted } else { Map::new() })).await;
        }
    }

    /// Shows the card, waits and records the answer. The caller replies.
    async fn ask(
        &mut self,
        ctx: &RuntimeInteractionCtx,
        params: &Value,
        card: Card,
        feedback: bool,
        changed: impl std::future::Future<Output = Option<Value>>,
    ) -> Asked {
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
            if !card.effects.is_null() {
                detail["effects"] = card.effects;
            }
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
            return Asked::Answered(None);
        }
        // A subagent can outlive the turn that shows its cards.
        let Some(tx) = self.events.clone().filter(|tx| !tx.is_closed()) else {
            return Asked::Answered(Some(ApprovalChoice::Decline));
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
        let mut stale = false;
        let resolution = tokio::select! {
            biased;
            _ = changed => {
                stale = true;
                ctx.broker.cancel_approval(&self.thread_id, &request, "action_changed");
                None
            }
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
        if stale { Asked::Changed } else { Asked::Answered(choice) }
    }
}

/// Whether access to more files adds nothing that Bosun would ask about: no credentials, and no writing
/// outside the project. A shape Bosun does not know may hide either.
fn writes_stay_inside(access: &Value, root: &Path) -> bool {
    let Some(access) = access.as_object() else { return access.is_null() };
    access.iter().all(|(kind, paths)| {
        if paths.is_null() {
            return true;
        }
        let (Some(paths), true) = (paths.as_array(), matches!(kind.as_str(), "read" | "write")) else { return false };
        paths.iter().all(|path| path.as_str().is_some_and(|path| {
            let target = classify_approval_path(root, path);
            Path::new(path).is_absolute()
                && !risky_command::is_credential(path)
                && (kind == "read" || risky_command::is_temporary(path) || (!target.outside_project && !target.protected_path))
        }))
    })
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
        policy.needs_person = policy.path_targets_unknown;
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
