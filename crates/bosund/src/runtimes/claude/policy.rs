//! Bosun's answer to a tool call before Claude Code applies its own rules, matching
//! `guardNativePermission`, `toolDecision` and `fileOptions` in `apps/bosund/src/adapters/claude/`.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Component, Path};

use super::*;

/// Calls that the hook left to Claude Code. If one comes back, it wants a person's answer.
#[derive(Default)]
pub(super) struct Left {
    /// To its plan mode, whatever Bosun's mode allows.
    pub plan: HashSet<String>,
    /// To its own safety check, in automatic mode.
    pub reviewed: HashSet<String>,
}

pub(super) type Checks = Arc<StdMutex<Left>>;

/// Tools that only manage the session itself. What a subagent does is checked call by call.
fn manages_session(tool: &str) -> bool {
    matches!(
        tool,
        "TodoWrite" | "Task" | "Agent" | "TaskCreate" | "TaskGet" | "TaskList" | "TaskUpdate" | "TaskOutput"
            | "TaskStop" | "BashOutput" | "KillBash" | "KillShell" | "ListAgents" | "ToolSearch" | "EnterPlanMode"
    )
}

/// `reviewed` says that Claude Code's own check decides in automatic mode. Then Bosun allows only what the person
/// allowed before, and what is no more than a read in the project.
pub(super) fn decide(
    ctx: &RuntimeInteractionCtx,
    thread: &str,
    runtime_gen: &str,
    tool: &str,
    input: &Value,
    action: &ApprovalPolicyAction,
    reviewed: bool,
) -> RuleEffect {
    if tool == "Bash" && !matches!(input["dangerouslyDisableSandbox"], Value::Null | Value::Bool(false)) {
        return RuleEffect::Deny;
    }
    let mode = strictest_mode(ctx.permissions.thread_mode(thread).unwrap_or(ctx.mode), ctx.permissions.mode_cap());
    let scope = PolicyEvalContext {
        project: ctx.project_id.clone(),
        thread: Some(thread.to_owned()),
        runtime_gen: Some(runtime_gen.to_owned()),
    };
    if mode != PermissionMode::FullAccess && manages_session(tool) {
        return match ctx.permissions.evaluate(PermissionMode::ApprovalRequired, action, &scope) {
            RuleEffect::Deny => RuleEffect::Deny,
            _ => RuleEffect::Allow,
        };
    }
    let mode = if reviewed && crate::approvals::canonical_permission_mode(mode) == PermissionMode::AutoEdit { PermissionMode::ApprovalRequired } else { mode };
    ctx.permissions.decide(mode, action, &scope)
}

/// Whether Bosun's mode is the automatic one now. The CLI learns of another one only with the next turn.
fn is_automatic(ctx: &RuntimeInteractionCtx, thread: &str) -> bool {
    let mode = strictest_mode(ctx.permissions.thread_mode(thread).unwrap_or(ctx.mode), ctx.permissions.mode_cap());
    crate::approvals::canonical_permission_mode(mode) == PermissionMode::AutoEdit
}

/// Answers a `PreToolUse` hook. It runs for every call, also those Claude Code would allow itself.
pub(super) fn pre_tool_use(
    ctx: &RuntimeInteractionCtx,
    thread: &str,
    cwd: &Path,
    runtime_gen: &str,
    has_task_mcp: bool,
    checks: &Checks,
    hook: &Value,
) -> Value {
    let tool = hook["tool_name"].as_str().unwrap_or("");
    let input = &hook["tool_input"];
    let answer = |decision: &str, reason: Option<&str>| {
        let mut output = json!({ "hookEventName": "PreToolUse", "permissionDecision": decision });
        if let Some(reason) = reason {
            output["permissionDecisionReason"] = json!(reason);
        }
        json!({ "hookSpecificOutput": output })
    };
    if hook["hook_event_name"] != "PreToolUse" {
        return json!({});
    }
    let (server, name) = split_claude_tool_name(tool);
    if has_task_mcp && server == crate::task_mcp::TASK_MCP_NAME && crate::task_mcp::is_bosun_task_tool(name) {
        if hook["agent_id"].as_str().is_some_and(|id| !id.is_empty()) {
            return answer("deny", Some("Bosun tools belong to this session."));
        }
        return answer("allow", None);
    }
    if matches!(classify_claude_tool(tool), "question" | "plan_review") {
        return answer("ask", None);
    }
    let planning = hook["permission_mode"] == "plan";
    if planning && writes_plan_file(tool, input) {
        return json!({}); // Claude Code allows only the plan of this session.
    }
    let root = ctx.project_root.as_deref().unwrap_or(cwd);
    let (action, ..) = build_claude_policy_and_binding(
        tool, input, cwd, root, ctx.project_id.as_deref(), ctx.permissions.attachments_dir(thread).as_deref(),
    );
    // The CLI says in each call whether its check is on, also for a subagent and after a change of its mode.
    let reviewed = hook["permission_mode"] == REVIEWED_MODE && is_automatic(ctx, thread);
    let effect = decide(ctx, thread, runtime_gen, tool, input, &action, reviewed);
    if reviewed && effect == RuleEffect::Ask {
        let scope = PolicyEvalContext { project: ctx.project_id.clone(), thread: Some(thread.to_owned()), runtime_gen: None };
        if ctx.permissions.has_ask_rule(&action, &scope) {
            return answer("ask", None);
        }
        if let Some(id) = hook["tool_use_id"].as_str() {
            checks.lock().unwrap_or_else(|e| e.into_inner()).reviewed.insert(id.to_owned());
        }
        return json!({});
    }
    if planning && effect != RuleEffect::Deny && action.kind != Some(ActionKind::Read) && !manages_session(tool) {
        if let Some(id) = hook["tool_use_id"].as_str() {
            checks.lock().unwrap_or_else(|e| e.into_inner()).plan.insert(id.to_owned());
        }
        if effect == RuleEffect::Allow {
            return json!({});
        }
    }
    match effect {
        RuleEffect::Allow => answer("allow", None),
        RuleEffect::Ask => answer("ask", None),
        RuleEffect::Deny => answer("deny", Some("Bosun policy denies this action.")),
    }
}

fn writes_plan_file(tool: &str, input: &Value) -> bool {
    let plans = claude_config_dir().join("plans");
    classify_claude_tool(tool) == "file_change"
        && file_tool_path(input).map(Path::new).is_some_and(|path| {
            path.parent() == Some(plans.as_path()) && path.extension().is_some_and(|e| e == "md")
        })
}

/// The fields of a file call that change what it does, besides the path and the text in the diff.
/// `Err` says why the call can't be shown exactly; such a call is declined.
pub(super) fn file_options(tool: &str, input: &Value) -> Result<Value, String> {
    let fail = |problem: String| Err(format!("{tool}: {problem}"));
    let only = |value: &Value, allowed: &[&str], place: &str| -> Result<(), String> {
        let extra: Vec<String> = value.as_object().into_iter().flatten()
            .filter(|(k, _)| !allowed.contains(&k.as_str())).map(|(k, _)| format!("{k:?}")).collect();
        if extra.is_empty() { Ok(()) } else { Err(format!("unsupported field {} in {place}", extra.join(", "))) }
    };
    let string = |value: &Value, field: &str| {
        if value.is_string() { Ok(()) } else { Err(format!("{field} must be a string")) }
    };
    let flag = |value: &Value, field: &str| match value {
        Value::Null | Value::Bool(_) => Ok(()),
        _ => Err(format!("{field} must be a boolean")),
    };
    let one_of = |field: &str, values: &[&str]| match &input[field] {
        Value::Null => Ok(()),
        Value::String(s) if values.contains(&s.as_str()) => Ok(()),
        _ => Err(format!("{field} must be one of {}", values.join(", "))),
    };
    let field = if tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
    let check = || -> Result<Value, String> {
        native_path(&input[field], field)?;
        match tool {
            "Edit" => {
                only(input, &["file_path", "old_string", "new_string", "replace_all"], tool)?;
                string(&input["old_string"], "old_string")?;
                string(&input["new_string"], "new_string")?;
                flag(&input["replace_all"], "replace_all")?;
                Ok(json!({ "replace_all": input["replace_all"] }))
            }
            "MultiEdit" => {
                only(input, &["file_path", "edits"], tool)?;
                let edits = input["edits"].as_array().filter(|e| !e.is_empty())
                    .ok_or("edits must be a non-empty array")?;
                for (i, edit) in edits.iter().enumerate() {
                    let place = format!("edits[{i}]");
                    if !edit.is_object() {
                        return Err(format!("{place} must be an object"));
                    }
                    only(edit, &["old_string", "new_string", "replace_all"], &place)?;
                    string(&edit["old_string"], &format!("{place}.old_string"))?;
                    string(&edit["new_string"], &format!("{place}.new_string"))?;
                    flag(&edit["replace_all"], &format!("{place}.replace_all"))?;
                }
                Ok(json!({ "edits": edits.iter().map(|e| json!({ "replace_all": e["replace_all"] })).collect::<Vec<_>>() }))
            }
            "Write" => {
                only(input, &["file_path", "content"], tool)?;
                string(&input["content"], "content")?;
                Ok(json!({}))
            }
            _ => {
                only(input, &["notebook_path", "new_source", "cell_id", "cell_type", "edit_mode"], tool)?;
                string(&input["new_source"], "new_source")?;
                if !matches!(input["cell_id"], Value::Null | Value::String(_)) {
                    return Err("cell_id must be a string".to_owned());
                }
                one_of("cell_type", &["code", "markdown"])?;
                one_of("edit_mode", &["replace", "insert", "delete"])?;
                Ok(json!({ "cell_id": input["cell_id"], "cell_type": input["cell_type"], "edit_mode": input["edit_mode"] }))
            }
        }
    };
    check().or_else(fail)
}

/// The path is bound as it is, so it must read the same to a person and to the file system.
fn native_path(value: &Value, field: &str) -> Result<(), String> {
    let Some(path) = value.as_str().filter(|p| p.starts_with('/')) else {
        return Err(format!("{field} must be an absolute path"));
    };
    if path.contains('\0') {
        return Err(format!("{field} must not contain NUL"));
    }
    let dots = Path::new(path).components().any(|c| c == Component::ParentDir)
        || path.split('/').any(|part| part == ".");
    if dots || path.contains("//") || (path.len() > 1 && path.ends_with('/')) {
        return Err(format!("{field} must be normalized (no \".\", \"..\", \"//\" or trailing \"/\")"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::{InteractionBroker, PermissionPolicyStore};

    struct Setup {
        dir: tempfile::TempDir,
        ctx: RuntimeInteractionCtx,
        checks: Checks,
    }

    fn setup(mode: PermissionMode) -> Setup {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "x").unwrap();
        let permissions = Arc::new(PermissionPolicyStore::open(dir.path(), "dev", PermissionMode::FullAccess).unwrap());
        let ctx = RuntimeInteractionCtx {
            broker: Arc::new(InteractionBroker::new("dev", Some(Arc::clone(&permissions)))),
            permissions,
            project_id: None,
            project_root: Some(dir.path().canonicalize().unwrap()),
            mode,
        };
        Setup { dir, ctx, checks: Checks::default() }
    }

    impl Setup {
        fn hook(&self, tool: &str, input: Value, extra: Value) -> String {
            let mut hook = json!({ "hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": input,
                "tool_use_id": "tu", "permission_mode": "default" });
            hook.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            let answer = pre_tool_use(&self.ctx, "thr", self.dir.path(), "gen", true, &self.checks, &hook);
            answer["hookSpecificOutput"]["permissionDecision"].as_str().unwrap_or("none").to_owned()
        }
    }

    #[test]
    fn files_attached_to_this_conversation_are_read_without_a_question() {
        let mut s = setup(PermissionMode::AutoEdit);
        let home = s.dir.path().canonicalize().unwrap();
        let project = home.join("project");
        std::fs::create_dir(&project).unwrap();
        s.ctx.project_root = Some(project);
        for thread in ["thr", "thr_other"] {
            std::fs::create_dir_all(home.join("attachments").join(thread)).unwrap();
            std::fs::write(home.join("attachments").join(thread).join("build.log"), "x").unwrap();
        }
        let own = home.join("attachments/thr");
        std::os::unix::fs::symlink(home.join("a.txt"), own.join("link")).unwrap();
        let read = |s: &Setup, path: &Path| s.hook("Read", json!({ "file_path": path }), json!({}));
        // 自动 reads files outside the project, but nothing of Bosun's own.
        let state = crate::config::bosun_home();
        for path in ["attachments/thr_other/build.log", "keys.json"].map(|name| state.join(name)) {
            assert_eq!(read(&s, &path), "ask", "{}", path.display());
        }
        assert_eq!(s.hook("Bash", json!({ "command": format!("cat {}/keys.json", state.display()) }), json!({})), "ask");
        let others = [home.join("attachments/thr_other/build.log"), own.join("../thr_other/build.log")];
        assert_eq!(read(&s, &home.join("a.txt")), "allow");
        s.ctx.mode = PermissionMode::ApprovalRequired;
        assert_eq!(read(&s, &own.join("build.log")), "allow");
        assert_eq!(s.hook("Grep", json!({ "path": own.join("build.log"), "pattern": "x" }), json!({})), "allow");
        for path in others.into_iter().chain([own.join("link"), own.join("missing"), home.join("a.txt")]) {
            assert_eq!(read(&s, &path), "ask", "{}", path.display());
        }
        let edit = json!({ "file_path": own.join("build.log"), "old_string": "x", "new_string": "y" });
        assert_eq!(s.hook("Edit", edit, json!({})), "ask");
        s.ctx.mode = PermissionMode::ReadOnly;
        assert_eq!(read(&s, &own.join("build.log")), "allow");
        assert_eq!(read(&s, &home.join("a.txt")), "deny");
    }

    #[test]
    fn every_mode_decides_calls_claude_would_allow_itself() {
        for (mode, read, edit, bash, web, outside) in [
            (PermissionMode::ReadOnly, "allow", "deny", "deny", "deny", "deny"),
            (PermissionMode::ApprovalRequired, "allow", "ask", "ask", "ask", "ask"),
            (PermissionMode::AutoEdit, "allow", "allow", "allow", "allow", "ask"),
            (PermissionMode::FullAccess, "allow", "allow", "allow", "allow", "allow"),
        ] {
            let s = setup(mode);
            let file = s.dir.path().canonicalize().unwrap().join("a.txt");
            let no = json!({});
            assert_eq!(s.hook("Read", json!({ "file_path": file }), no.clone()), read, "{mode:?}");
            assert_eq!(s.hook("Edit", json!({ "file_path": file, "old_string": "x", "new_string": "y" }), no.clone()), edit, "{mode:?}");
            assert_eq!(s.hook("Bash", json!({ "command": "make" }), no.clone()), bash, "{mode:?}");
            assert_eq!(s.hook("WebFetch", json!({ "url": "https://x" }), no.clone()), web, "{mode:?}");
            assert_eq!(s.hook("Write", json!({ "file_path": "/etc/x", "content": "" }), no.clone()), outside, "{mode:?}");
            assert_eq!(s.hook("TodoWrite", json!({ "todos": [] }), no.clone()), "allow", "{mode:?}");
            assert_eq!(s.hook("Bash", json!({ "command": "make", "dangerouslyDisableSandbox": true }), no.clone()), "deny");
            assert_eq!(s.hook("mcp__bosun__list_targets", no.clone(), no.clone()), "allow");
            assert_eq!(s.hook("mcp__bosun__list_targets", no.clone(), json!({ "agent_id": "a" })), "deny");
            assert_eq!(s.hook("Grep", json!({ "pattern": "k" }), no.clone()), match mode {
                PermissionMode::ReadOnly => "deny",
                PermissionMode::ApprovalRequired => "ask",
                _ => "allow",
            });
        }
    }

    #[test]
    fn auto_asks_only_about_protected_places_and_destruction_outside_the_project() {
        let s = setup(PermissionMode::AutoEdit);
        let root = s.dir.path().canonicalize().unwrap();
        let bash = |command: &str| s.hook("Bash", json!({ "command": command }), json!({}));
        for command in ["npm install && npm test", "if true; then make; fi", "rm -rf build", "curl https://x"] {
            assert_eq!(bash(command), "allow", "{command}");
        }
        for command in ["rm -rf ~/x", "cat ~/.ssh/id_rsa", "echo x > .git/hooks/pre-push"] {
            assert_eq!(bash(command), "ask", "{command}");
        }
        for (tool, input, expected) in [
            ("WebSearch", json!({ "query": "x" }), "allow"),
            ("Skill", json!({ "skill": "x" }), "allow"),
            ("Read", json!({ "file_path": "/etc/hosts" }), "allow"),
            ("Read", json!({ "file_path": user_home().join(".ssh/id_rsa") }), "ask"),
            ("Read", json!({ "file_path": root.join(".env") }), "ask"),
            ("Write", json!({ "file_path": root.join("src/hooks/a.ts"), "content": "" }), "allow"),
            ("Write", json!({ "file_path": root.join(".claude/settings.json"), "content": "" }), "ask"),
            ("Write", json!({ "file_path": "/tmp/bosun-note.txt", "content": "" }), "allow"),
        ] {
            assert_eq!(s.hook(tool, input.clone(), json!({})), expected, "{tool} {input}");
        }
        let rule = crate::approvals::RuleInput {
            target: crate::approvals::RuleTarget::Machine,
            effect: RuleEffect::Ask,
            tool: "Bash".to_owned(),
            pattern: crate::approvals::RulePattern::ArgvPrefix { argv: vec!["git".to_owned()] },
        };
        s.ctx.permissions.upsert_rule(rule, None, None, "dev", "git", 1).unwrap();
        assert_eq!(bash("git push"), "ask", "the person's own rule holds");
    }

    /// Claude Code's own check decides where it is on. Bosun adds only what the person decided before.
    #[test]
    fn where_claude_checks_calls_itself_only_the_persons_rules_come_first() {
        let s = setup(PermissionMode::AutoEdit);
        let root = s.dir.path().canonicalize().unwrap();
        for (word, effect) in [("rm", RuleEffect::Deny), ("git", RuleEffect::Ask)] {
            let rule = crate::approvals::RuleInput {
                target: crate::approvals::RuleTarget::Machine,
                effect,
                tool: "Bash".to_owned(),
                pattern: crate::approvals::RulePattern::ArgvPrefix { argv: vec![word.to_owned()] },
            };
            s.ctx.permissions.upsert_rule(rule, None, None, "dev", word, 1).unwrap();
        }
        let env = json!({ "file_path": root.join(".env") });
        let settings = json!({ "file_path": root.join(".claude/settings.json"), "content": "" });
        for (tool, input, reviewed, own) in [
            ("Bash", json!({ "command": "make" }), "none", "allow"),
            ("Bash", json!({ "command": "cp a.txt /etc/x" }), "none", "ask"),
            ("Bash", json!({ "command": "rm x" }), "deny", "deny"),
            ("Bash", json!({ "command": "git push" }), "ask", "ask"),
            ("Bash", json!({ "command": "make", "dangerouslyDisableSandbox": true }), "deny", "deny"),
            ("Write", settings, "none", "ask"),
            ("Write", json!({ "file_path": "/etc/x", "content": "" }), "none", "ask"),
            ("Read", env, "none", "ask"),
            ("Read", json!({ "file_path": root.join("a.txt") }), "allow", "allow"),
            ("AskUserQuestion", json!({}), "ask", "ask"),
            ("mcp__bosun__list_targets", json!({}), "allow", "allow"),
        ] {
            s.checks.lock().unwrap().reviewed.clear();
            assert_eq!(s.hook(tool, input.clone(), json!({ "permission_mode": "auto" })), reviewed, "{tool} {input}");
            // What comes back from Claude is for the person.
            assert_eq!(s.checks.lock().unwrap().reviewed.contains("tu"), reviewed == "none", "{tool} {input}");
            assert_eq!(s.hook(tool, input.clone(), json!({ "permission_mode": "acceptEdits" })), own, "{tool} {input}");
        }
        // The person chose a narrower mode during the turn. The CLI is still in its own.
        s.ctx.permissions.set_thread_mode("thr", PermissionMode::ApprovalRequired);
        assert_eq!(s.hook("Bash", json!({ "command": "make" }), json!({ "permission_mode": "auto" })), "ask");
    }

    #[test]
    fn an_allowed_command_runs_without_a_question_unless_something_else_is_in_it() {
        let mut s = setup(PermissionMode::ApprovalRequired);
        let rule = |words: &[&str], effect| {
            let rule = crate::approvals::RuleInput {
                target: crate::approvals::RuleTarget::Machine,
                effect,
                tool: "Bash".to_owned(),
                pattern: crate::approvals::RulePattern::ArgvPrefix { argv: words.iter().map(|word| word.to_string()).collect() },
            };
            s.ctx.permissions.upsert_rule(rule, None, None, "dev", &words.join("_"), 1).unwrap();
        };
        rule(&["pnpm"], RuleEffect::Allow);
        rule(&["git"], RuleEffect::Allow);
        rule(&["pnpm", "publish"], RuleEffect::Deny);
        rule(&["pnpm", "add"], RuleEffect::Ask);
        for mode in [PermissionMode::ApprovalRequired, PermissionMode::AutoEdit] {
            s.ctx.mode = mode;
            let own = mode == PermissionMode::ApprovalRequired;
            // In automatic mode Claude's own check decides about the rest.
            let bash = |command: &str| {
                s.hook("Bash", json!({ "command": command }), json!({ "permission_mode": if own { "default" } else { "auto" } }))
            };
            for command in ["pnpm test", "pnpm test && pnpm build"] {
                assert_eq!(bash(command), "allow", "{mode:?} {command}");
            }
            for command in [
                "pnpm test && rm x", "pnpm test | tee x", "./pnpm test", "git push",
            ] {
                assert_eq!(bash(command), if own { "ask" } else { "none" }, "{mode:?} {command}");
            }
            // Where a rule denies something, what cannot be read is denied, too.
            for command in ["pnpm test > /etc/x", "pnpm $(rm x)", "env pnpm test", "bash -c 'pnpm test'"] {
                assert_eq!(bash(command), "deny", "{mode:?} {command}");
            }
            assert_eq!(bash("pnpm publish"), "deny");
            assert_eq!(bash("pnpm test && pnpm publish"), "deny");
            assert_eq!(bash("pnpm add x"), "ask");
        }
    }

    #[test]
    fn full_access_still_honours_the_persons_rules() {
        let s = setup(PermissionMode::FullAccess);
        for (word, effect) in [("rm", RuleEffect::Deny), ("git", RuleEffect::Ask)] {
            let rule = crate::approvals::RuleInput {
                target: crate::approvals::RuleTarget::Machine,
                effect,
                tool: "Bash".to_owned(),
                pattern: crate::approvals::RulePattern::ArgvPrefix { argv: vec![word.to_owned()] },
            };
            s.ctx.permissions.upsert_rule(rule, None, None, "dev", word, 1).unwrap();
        }
        for (command, expected) in [("rm x", "deny"), ("git push", "ask"), ("make", "allow")] {
            assert_eq!(s.hook("Bash", json!({ "command": command }), json!({})), expected, "{command}");
        }
    }

    #[test]
    fn plan_mode_leaves_edits_to_a_person_even_when_bosun_would_allow_them() {
        let s = setup(PermissionMode::AutoEdit);
        let file = s.dir.path().canonicalize().unwrap().join("a.txt");
        let plan = json!({ "permission_mode": "plan" });
        assert_eq!(s.hook("Write", json!({ "file_path": file, "content": "" }), plan.clone()), "none");
        assert!(s.checks.lock().unwrap().plan.remove("tu"));
        let own = user_home().join(".claude/plans/some-plan.md");
        if std::env::var_os("CLAUDE_CONFIG_DIR").is_none() {
            assert_eq!(s.hook("Write", json!({ "file_path": own, "content": "" }), plan), "none");
            assert_eq!(s.hook("Write", json!({ "file_path": own, "content": "" }), json!({})), "ask");
        }
        assert!(s.checks.lock().unwrap().plan.is_empty());
    }

    #[test]
    fn a_file_call_bosun_cannot_show_exactly_is_refused() {
        let ok = |tool, input: Value| file_options(tool, &input);
        assert_eq!(ok("Edit", json!({ "file_path": "/a", "old_string": "", "new_string": "" })), Ok(json!({ "replace_all": null })));
        assert_eq!(ok("MultiEdit", json!({ "file_path": "/a", "edits": [{ "old_string": "a", "new_string": "b", "replace_all": true }] })),
            Ok(json!({ "edits": [{ "replace_all": true }] })));
        for (tool, input) in [
            ("Edit", json!({ "file_path": "/a", "old_string": "", "new_string": "", "chmod": 1 })),
            ("Edit", json!({ "file_path": "/a/../b", "old_string": "", "new_string": "" })),
            ("Write", json!({ "file_path": "a", "content": "" })),
            ("MultiEdit", json!({ "file_path": "/a", "edits": [] })),
            ("NotebookEdit", json!({ "notebook_path": "/a", "new_source": "", "edit_mode": "wipe" })),
        ] {
            assert!(ok(tool, input.clone()).is_err(), "{tool} {input}");
        }
    }
}
