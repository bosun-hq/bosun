use bosun_client_core::CreateThreadRequest;
use bosun_protocol::{RuntimeId, WorkspaceMode};
use serde_json::{json, Value};

fn fields(workspace_mode: WorkspaceMode, base: Option<&str>, worktree: Option<&str>) -> Value {
    let request: CreateThreadRequest = serde_json::from_value(json!({
        "machineId": "dev_a", "projectId": "prj_a", "workspaceMode": workspace_mode,
        "runtime": RuntimeId::Claude, "permissionMode": "auto_edit",
        "base": base, "worktree": worktree,
    }))
    .unwrap();
    Value::Object(request.workspace_fields())
}

#[test]
fn says_where_a_thread_works() {
    assert_eq!(fields(WorkspaceMode::MainDir, Some("main"), None), json!({ "workspace": "shared" }));
    assert_eq!(fields(WorkspaceMode::Worktree, None, None), json!({ "workspace": "worktree" }));
    assert_eq!(
        fields(WorkspaceMode::Worktree, Some("refs/heads/main"), None),
        json!({ "workspace": "worktree", "base": "refs/heads/main" })
    );
    assert_eq!(
        fields(WorkspaceMode::Worktree, None, Some("wtl_1")),
        json!({ "workspace": "attach", "worktree": "wtl_1" })
    );
}
