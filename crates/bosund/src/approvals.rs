//! Wire-compatible interactive tool approvals, question cards, permission policy store,
//! and MCP policy/inventory manager for native Rust `bosund`.
//!
//! Strictly matches Bosun v0 protocol schemas in:
//! - `packages/protocol/src/permissions.ts` (`PERMISSION_CLIENT_OPS`, `parsePermissionCommand`,
//!   `readPermissionResult`, `readPermissionCaps`)
//! - `packages/protocol/src/mcp.ts` (`MCP_CLIENT_OPS`, `McpAuthResult`, `parseMcpAuthResult`)
//! - `packages/protocol/src/mcp-permission.ts` (`MCP_PERMISSION_OPS`)
//! - `apps/bosund/src/commands.ts` (`approve`, `answer`)
//! - `apps/bosund/src/adapters/bind.ts` (`computeBind`, `computeQuestionBind`, `computePlanBind`,
//!   `planHash`, `sha256B64u`, `sameBind`)
//! - `apps/bosund/src/approval-policy.ts`, `approval-path-policy.ts`, `approval-policy-store.ts`,
//!   `remembered-approval.ts`
//! - `apps/client/src/data/mcp-inventory.ts` (`readMcpServerSummaries`)
//! - `apps/client/src/commands/result.ts` (closed reply validation for `approve`, `answer`,
//!   `permission_*`, `mcp_*`)
//!
//! V1 3-Runtime Lock: only `claude`, `codex`, and `agy` exist. Never reads private
//! Antigravity conversation databases or OAuth token files.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use thiserror::Error;
use tokio::sync::oneshot;

use crate::crypto::{
    b64u, base32_encode, canonical_bytes, random_bytes, sha256_parts, CryptoError,
};
use crate::identity_ext::{is_project_id, is_wire_id};
use crate::protocol::{Checkpoint, PermissionMode, RecordBody, RuntimeId};

// ---------------------------------------------------------------------------
// Wire Constants & Helpers
// ---------------------------------------------------------------------------

/// Canonical permission modes in privilege order (strictest -> widest).
pub const PERMISSION_MODES: [&str; 4] = [
    "read_only",
    "approval_required",
    "auto_edit",
    "full_access",
];

/// Maximum managed permission rules (patterned + remembered + MCP).
pub const MAX_PERMISSION_RULES: usize = 256;
/// Maximum rules per `permission_rule_list` page (`packages/protocol/src/permissions.ts`).
pub const RULE_PAGE_LIMIT: usize = 32;
/// Maximum serialized byte size of one `permission_rule_list` page (`approval-policy-store.ts`).
pub const RULE_PAGE_BYTES: usize = 48 * 1024;
/// Maximum command text length in UTF-16 code units (`packages/protocol/src/types.ts`).
pub const MAX_COMMAND_TEXT_UNITS: usize = 256 * 1024;
/// Maximum number of MCP servers in discovery inventory (`mcp-inventory.ts`).
pub const MAX_MCP_SERVERS: usize = 64;
/// Maximum number of tools or rules per MCP server (`mcp-inventory.ts`).
pub const MAX_MCP_ENTRIES_PER_SERVER: usize = 256;
/// Default OAuth authorization request TTL (10 minutes, matching `apps/bosund/src/mcp/oauth.ts`).
pub const MCP_OAUTH_TTL_MS: i64 = 10 * 60 * 1_000;
/// Maximum concurrent pending MCP OAuth requests (`apps/bosund/src/mcp/oauth.ts`).
pub const MAX_PENDING_MCP_OAUTH: usize = 256;
/// Maximum resolved request IDs retained for duplicate/stale detection per broker.
const MAX_RESOLVED_HISTORY: usize = 4096;
/// Maximum config file size read during read-only MCP discovery (2 MiB).
const MAX_MCP_CONFIG_BYTES: u64 = 2 * 1024 * 1024;

/// Exact wire ops from `packages/protocol/src/permissions.ts` (`PERMISSION_CLIENT_OPS`).
pub const PERMISSION_CLIENT_OPS: [&str; 4] = [
    "permission_mode_set",
    "permission_rule_list",
    "permission_rule_edit",
    "permission_rule_revoke",
];

/// Exact wire op for revoking remembered exact approvals (`apps/bosund/src/bosund.ts:3298`).
pub const NATIVE_RULE_REVOKE_OP: &str = "native_rule_revoke";

/// Exact wire ops from `packages/protocol/src/mcp.ts` (`MCP_CLIENT_OPS`).
pub const MCP_CLIENT_OPS: [&str; 5] = [
    "mcp_auth_start",
    "mcp_auth_callback",
    "mcp_tool_setting",
    "mcp_tool_classify",
    "mcp_rule_revoke",
];

/// Exact wire ops from `packages/protocol/src/mcp-permission.ts` (`MCP_PERMISSION_OPS`).
pub const MCP_PERMISSION_OPS: [&str; 3] = [
    "permission_rule_list",
    "permission_rule_edit",
    "permission_rule_revoke",
];

/// Built-in file tools eligible for `path_glob` rules (`packages/protocol/src/permissions.ts:124`).
pub const FILE_RULE_TOOLS: [&str; 12] = [
    "Read",
    "Glob",
    "Grep",
    "LS",
    "Edit",
    "MultiEdit",
    "Write",
    "NotebookEdit",
    "Delete",
    "Rename",
    "Chmod",
    "Symlink",
];

/// Built-in read-only file tools (`apps/bosund/src/approval-policy.ts:59`).
pub const FILE_READ_TOOLS: [&str; 4] = ["Read", "Glob", "Grep", "LS"];

/// Built-in file editing tools (`apps/client/src/data/record-view.ts:170`).
pub const FILE_EDIT_TOOLS: [&str; 4] = ["Edit", "MultiEdit", "Write", "NotebookEdit"];

/// Protected workspace path components that always ask even under `auto_edit` / `full_access`
/// (`apps/bosund/src/approval-path-policy.ts:5-8`).
const PROTECTED_COMPONENTS: [&str; 8] = [
    ".claude",
    ".codex",
    ".bosun",
    ".bosunrc",
    "bosun.toml",
    "bosun.json",
    ".husky",
    ".githooks",
];

const DISALLOWED_REMEMBER_EXECUTABLES: &[&str] = &[
    // Shells
    "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "rbash", "ash", "mksh", "pwsh", "nu",
    // Wrappers / launchers / privilege / indirection
    "env", "nohup", "nice", "ionice", "timeout", "stdbuf", "setsid", "sudo", "su", "doas", "arch",
    "caffeinate", "xargs", "script", "busybox", "eval", "exec", // Arbitrary-code interpreters
    "python", "python3", "node", "bun", "perl", "ruby", "php", "awk", "gawk", "mawk", "osascript",
    "python2", "nodejs", "sh.exe", "bash.exe",
];

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Error)]
pub enum ApprovalStoreError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("JSON error at {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("crypto error: {0}")]
    Crypto(#[from] CryptoError),
}

pub fn is_permission_client_op(op: &str) -> bool {
    PERMISSION_CLIENT_OPS.contains(&op)
}

pub fn is_mcp_client_op(op: &str) -> bool {
    MCP_CLIENT_OPS.contains(&op)
}

pub fn is_mcp_permission_op(op: &str) -> bool {
    MCP_PERMISSION_OPS.contains(&op)
}

/// Normalizes legacy and canonical permission mode strings matching
/// `normalizePermissionMode` in `packages/protocol/src/permissions.ts:66-68`.
pub fn normalize_permission_mode(value: &str) -> Option<PermissionMode> {
    match value {
        "read_only" => Some(PermissionMode::ReadOnly),
        "approval_required" | "approval-required" => Some(PermissionMode::ApprovalRequired),
        "auto_edit" | "auto" => Some(PermissionMode::AutoEdit),
        "full_access" => Some(PermissionMode::FullAccess),
        _ => None,
    }
}

/// Maps `PermissionMode::Auto` to canonical `PermissionMode::AutoEdit` for wire replies.
pub const fn canonical_permission_mode(mode: PermissionMode) -> PermissionMode {
    match mode {
        PermissionMode::Auto => PermissionMode::AutoEdit,
        other => other,
    }
}

pub const fn permission_mode_str(mode: PermissionMode) -> &'static str {
    match canonical_permission_mode(mode) {
        PermissionMode::ReadOnly => "read_only",
        PermissionMode::ApprovalRequired => "approval_required",
        PermissionMode::AutoEdit | PermissionMode::Auto => "auto_edit",
        PermissionMode::FullAccess => "full_access",
    }
}

const fn canonical_mode_rank(mode: PermissionMode) -> u8 {
    match canonical_permission_mode(mode) {
        PermissionMode::ReadOnly => 0,
        PermissionMode::ApprovalRequired => 1,
        PermissionMode::AutoEdit | PermissionMode::Auto => 2,
        PermissionMode::FullAccess => 3,
    }
}

/// Returns the stricter of two permission modes (permissions only narrow).
pub const fn strictest_mode(a: PermissionMode, b: PermissionMode) -> PermissionMode {
    let ca = canonical_permission_mode(a);
    let cb = canonical_permission_mode(b);
    if canonical_mode_rank(cb) < canonical_mode_rank(ca) {
        cb
    } else {
        ca
    }
}

/// Returns offered plan-review execution modes up to `ceiling` (strictest -> widest),
/// never exceeding `ceiling`.
pub fn plan_modes_for_ceiling(ceiling: PermissionMode) -> Vec<PermissionMode> {
    match canonical_permission_mode(ceiling) {
        PermissionMode::ReadOnly => vec![PermissionMode::ReadOnly],
        PermissionMode::ApprovalRequired => vec![
            PermissionMode::ReadOnly,
            PermissionMode::ApprovalRequired,
        ],
        PermissionMode::AutoEdit | PermissionMode::Auto => vec![
            PermissionMode::ReadOnly,
            PermissionMode::ApprovalRequired,
            PermissionMode::AutoEdit,
        ],
        PermissionMode::FullAccess => vec![
            PermissionMode::ReadOnly,
            PermissionMode::ApprovalRequired,
            PermissionMode::AutoEdit,
            PermissionMode::FullAccess,
        ],
    }
}

fn is_cursor(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_exact_rule_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("exact_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

fn is_arg(s: &str) -> bool {
    s.encode_utf16().count() <= 512 && !s.contains('\0')
}

fn is_unicode_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{0600}'..='\u{0605}'
            | '\u{061C}'
            | '\u{06DD}'
            | '\u{070F}'
            | '\u{0890}'..='\u{0891}'
            | '\u{08E2}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
    )
}

/// Validates a `path_glob` pattern matching `isGlob` in `packages/protocol/src/permissions.ts:98-101`.
pub fn is_valid_glob(value: &str) -> bool {
    if value.is_empty() || value.encode_utf16().count() > 512 {
        return false;
    }
    if value
        .chars()
        .any(|c| c == '\\' || c.is_control() || is_unicode_format_char(c))
    {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    value
        .split('/')
        .all(|part| !part.is_empty() && part != "." && part != "..")
}

/// Validates a project-relative path matching `validProjectPath` in `apps/bosund/src/files/path-policy.ts`.
pub fn valid_project_path(path: &str, allow_root: bool) -> bool {
    if path.len() > 4096 {
        return false;
    }
    if path.is_empty() {
        return allow_root;
    }
    path.split('/').all(|comp| {
        !comp.is_empty()
            && comp != "."
            && comp != ".."
            && !comp.contains('\\')
            && !comp.contains('/')
            && !comp.contains('\0')
    })
}

/// Mirrors `deniedProjectComponent` in `apps/bosund/src/files/path-policy.ts:4-8`.
pub fn denied_project_component(component: &str) -> bool {
    let lower = component.to_ascii_lowercase();
    if lower == ".git" || lower.starts_with(".env") || lower == ".netrc" {
        return true;
    }
    for ext in [".key", ".pem", ".p12", ".pfx", ".ppk", ".jks"] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    matches!(
        lower.as_str(),
        "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ecdsa_sk"
            | "id_ed25519"
            | "id_ed25519_sk"
    )
}

fn is_protected_component(component: &str) -> bool {
    let lower = component.to_ascii_lowercase();
    denied_project_component(&lower)
        || PROTECTED_COMPONENTS.contains(&lower.as_str())
}

fn is_valid_mcp_display_name(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 256
        && !value.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

fn sanitize_mcp_display_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            let cp = *c as u32;
            !(cp <= 0x1f || cp == 0x7f)
        })
        .take(256)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn is_valid_text(value: &str, allow_empty: bool) -> bool {
    (allow_empty || !value.is_empty()) && value.encode_utf16().count() <= MAX_COMMAND_TEXT_UNITS
}

fn is_valid_https_url(raw: &str, max_len: usize, allow_query: bool) -> bool {
    if raw.len() > max_len {
        return false;
    }
    let Some(rest) = raw.strip_prefix("https://") else {
        return false;
    };
    if rest.is_empty()
        || rest.contains('#')
        || (!allow_query && rest.contains('?'))
        || rest.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return false;
    }
    let authority_end = rest.find(['/', '?']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    // Basic host(:port) validation without allowing empty host.
    let (host, port_opt) = if let Some(stripped) = authority.strip_prefix('[') {
        let Some(end) = stripped.find(']') else {
            return false;
        };
        let host = &stripped[..end];
        let after = &stripped[end + 1..];
        let port = if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else if after.is_empty() {
            None
        } else {
            return false;
        };
        (host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        (h, Some(p))
    } else {
        (authority, None)
    };
    if host.is_empty() {
        return false;
    }
    if let Some(port) = port_opt {
        if port.is_empty() || port.parse::<u16>().is_err() {
            return false;
        }
    }
    true
}

fn is_valid_redirect_url(raw: &str, mode: McpAuthRedirectMode) -> bool {
    if raw.len() > 2048
        || raw.contains('#')
        || raw.contains('?')
        || raw.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return false;
    }
    if let Some(rest) = raw.strip_prefix("http://") {
        let authority_end = rest.find('/').unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if authority.contains('@') {
            return false;
        }
        return match mode {
            McpAuthRedirectMode::Local => authority == "127.0.0.1",
            McpAuthRedirectMode::Client => {
                authority == "127.0.0.1"
                    || authority
                        .strip_prefix("127.0.0.1:")
                        .is_some_and(|p| p.parse::<u16>().is_ok())
            }
        };
    }
    match mode {
        McpAuthRedirectMode::Local => false,
        McpAuthRedirectMode::Client => is_valid_https_url(raw, 2048, false),
    }
}

fn percent_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn write_private_file(path: &Path, data: &[u8]) -> Result<(), ApprovalStoreError> {
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|source| ApprovalStoreError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }
    }
    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("bosun-store");
    let tmp = path.with_file_name(format!(".{file_name}.{}.{seq}.tmp", std::process::id()));
    fs::write(&tmp, data).map_err(|source| ApprovalStoreError::Io {
        path: tmp.clone(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(|source| {
            let _ = fs::remove_file(&tmp);
            ApprovalStoreError::Io {
                path: tmp.clone(),
                source,
            }
        })?;
    }
    fs::rename(&tmp, path).map_err(|source| {
        let _ = fs::remove_file(&tmp);
        ApprovalStoreError::Io {
            path: path.to_path_buf(),
            source,
        }
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Exact Bind Digest Calculation (`apps/bosund/src/adapters/bind.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalType {
    Command,
    FileChange,
    Permissions,
    Tool,
    Network,
}

impl ApprovalType {
    pub const fn as_str(self) -> &'static str {
        match self {
            ApprovalType::Command => "command",
            ApprovalType::FileChange => "file_change",
            ApprovalType::Permissions => "permissions",
            ApprovalType::Tool => "tool",
            ApprovalType::Network => "network",
        }
    }
}

/// Input tuple for `compute_bind_digest`, matching `BindInput` in `apps/bosund/src/adapters/bind.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindInput {
    pub request: String,
    #[serde(rename = "type")]
    pub approval_type: ApprovalType,
    pub action: Value,
    pub choices: Vec<String>,
    pub scope: Vec<String>,
    pub native: Value,
    pub runtime_gen: String,
}

/// Computes `b64url(sha256(canonical({request, type, action, choices, scope, native, runtimeGen})))`.
/// Byte-for-byte compatible with `computeBind` in `apps/bosund/src/adapters/bind.ts`.
pub fn compute_bind_digest(input: &BindInput) -> Result<String, CryptoError> {
    let jcs = canonical_bytes(input)?;
    Ok(b64u(&sha256_parts(&[&jcs])))
}

/// Computes `b64url(sha256(canonical({request, questions, runtimeGen})))`.
/// Byte-for-byte compatible with `computeQuestionBind` in `apps/bosund/src/adapters/bind.ts`.
pub fn compute_question_bind(
    request: &str,
    questions: &Value,
    runtime_gen: &str,
) -> Result<String, CryptoError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct QuestionBind<'a> {
        request: &'a str,
        questions: &'a Value,
        runtime_gen: &'a str,
    }
    let jcs = canonical_bytes(&QuestionBind {
        request,
        questions,
        runtime_gen,
    })?;
    Ok(b64u(&sha256_parts(&[&jcs])))
}

/// Computes `b64url(sha256(canonical({request, planHash, modes, runtimeGen})))`.
/// Byte-for-byte compatible with `computePlanBind` in `apps/bosund/src/adapters/bind.ts`.
pub fn compute_plan_bind(
    request: &str,
    plan_hash_digest: &str,
    modes: &[String],
    runtime_gen: &str,
) -> Result<String, CryptoError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PlanBind<'a> {
        request: &'a str,
        plan_hash: &'a str,
        modes: &'a [String],
        runtime_gen: &'a str,
    }
    let jcs = canonical_bytes(&PlanBind {
        request,
        plan_hash: plan_hash_digest,
        modes,
        runtime_gen,
    })?;
    Ok(b64u(&sha256_parts(&[&jcs])))
}

/// Computes `b64url(sha256(utf8(text)))` (`sha256B64u` in `bind.ts`).
pub fn sha256_b64u(text: &str) -> String {
    b64u(&sha256_parts(&[text.as_bytes()]))
}

/// Computes `plan_review.data.planHash`: `b64url(sha256(utf8(markdown)))`.
pub fn plan_hash(markdown: &str) -> String {
    sha256_b64u(markdown)
}

/// Computes the exact MCP approval bind digest matching `computeMcpApprovalBind`
/// in `apps/bosund/src/mcp/rules.ts:30-52`.
#[allow(clippy::too_many_arguments)]
pub fn compute_mcp_approval_bind(
    request: &str,
    server: &str,
    registration: &str,
    tool: &str,
    risk: McpRisk,
    args: &Value,
    choices: Vec<String>,
    scopes: Vec<String>,
    native_request: &Value,
    thread: &str,
    session: Option<&str>,
    project: Option<&str>,
    workspace: Option<&str>,
    runtime_gen: &str,
) -> Result<String, CryptoError> {
    let mut native_map = Map::new();
    native_map.insert("request".into(), native_request.clone());
    native_map.insert("thread".into(), Value::String(thread.to_owned()));
    native_map.insert(
        "session".into(),
        session
            .map(|s| Value::String(s.to_owned()))
            .unwrap_or(Value::Null),
    );
    if let (Some(p), Some(w)) = (project, workspace) {
        let ws_jcs = canonical_bytes(&w)?;
        native_map.insert("project".into(), Value::String(p.to_owned()));
        native_map.insert("workspace".into(), Value::String(b64u(&sha256_parts(&[&ws_jcs]))));
    }
    let risk_val = serde_json::to_value(risk).unwrap_or(Value::String("unclassified".into()));
    let action = json!({
        "server": server,
        "registration": registration,
        "name": tool,
        "risk": risk_val,
        "input": args,
    });
    compute_bind_digest(&BindInput {
        request: request.to_owned(),
        approval_type: ApprovalType::Tool,
        action,
        choices,
        scope: scopes,
        native: Value::Object(native_map),
        runtime_gen: runtime_gen.to_owned(),
    })
}

/// Constant-shape comparison of two base64url strings (`sameBind` in `bind.ts`).
pub fn same_bind(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Derives a patterned permission rule id matching `approval-policy-store.ts:66-71`:
/// `"rule_" + base32(sha256("bosun/permission-rule/v0\0" || canonical({from, to, id})))[..26]`.
pub fn derive_permission_rule_id(from: &str, to: &str, id: &str) -> Result<String, CryptoError> {
    #[derive(Serialize)]
    struct RuleRef<'a> {
        from: &'a str,
        to: &'a str,
        id: &'a str,
    }
    let jcs = canonical_bytes(&RuleRef { from, to, id })?;
    let hash = sha256_parts(&[b"bosun/permission-rule/v0\0", &jcs]);
    Ok(format!("rule_{}", &base32_encode(&hash)[..26]))
}

/// Derives a remembered exact approval rule id matching `remembered-approval.ts:237-241`:
/// `"exact_" + base32(sha256(canonical({domain: "bosun/exact-approval-rule/v0", from, to, id})))[..26]`.
pub fn derive_exact_rule_id(from: &str, to: &str, id: &str) -> Result<String, CryptoError> {
    #[derive(Serialize)]
    struct ExactRef<'a> {
        domain: &'static str,
        from: &'a str,
        to: &'a str,
        id: &'a str,
    }
    let jcs = canonical_bytes(&ExactRef {
        domain: "bosun/exact-approval-rule/v0",
        from,
        to,
        id,
    })?;
    let hash = sha256_parts(&[&jcs]);
    Ok(format!("exact_{}", &base32_encode(&hash)[..26]))
}

/// Derives an exact action key for matching remembered approvals across invocations.
pub fn compute_exact_action_key(
    project: Option<&str>,
    workspace: Option<&str>,
    runtime: Option<&str>,
    approval_type: ApprovalType,
    action: &Value,
) -> Result<String, CryptoError> {
    let mut map = Map::new();
    map.insert(
        "domain".into(),
        Value::String("bosun/exact-approval-action/v0".into()),
    );
    if let Some(p) = project {
        map.insert("project".into(), Value::String(p.into()));
    }
    if let Some(w) = workspace {
        map.insert("workspace".into(), Value::String(w.into()));
    }
    if let Some(r) = runtime {
        map.insert("runtime".into(), Value::String(r.into()));
    }
    map.insert(
        "type".into(),
        Value::String(approval_type.as_str().to_owned()),
    );
    map.insert("action".into(), action.clone());
    let jcs = canonical_bytes(&Value::Object(map))?;
    Ok(b64u(&sha256_parts(&[&jcs])))
}

// ---------------------------------------------------------------------------
// Interactive Approval & Question Wire Types + Parsers
// ---------------------------------------------------------------------------

/// Signed decision choices for `approve` (`apps/bosund/src/commands.ts:61`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalChoice {
    ApproveOnce,
    ApproveSession,
    Decline,
    Cancel,
}

impl ApprovalChoice {
    pub const fn as_str(self) -> &'static str {
        match self {
            ApprovalChoice::ApproveOnce => "approve_once",
            ApprovalChoice::ApproveSession => "approve_session",
            ApprovalChoice::Decline => "decline",
            ApprovalChoice::Cancel => "cancel",
        }
    }

    pub const fn is_approved(self) -> bool {
        matches!(
            self,
            ApprovalChoice::ApproveOnce | ApprovalChoice::ApproveSession
        )
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "approve_once" => Some(ApprovalChoice::ApproveOnce),
            "approve_session" => Some(ApprovalChoice::ApproveSession),
            "decline" => Some(ApprovalChoice::Decline),
            "cancel" => Some(ApprovalChoice::Cancel),
            _ => None,
        }
    }
}

/// Approval scopes matching `PermissionApprovalScope` in `packages/protocol/src/permissions.ts:6`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalScope {
    Once,
    Session,
    Project,
    Machine,
    ServerReadonly,
}

impl ApprovalScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            ApprovalScope::Once => "once",
            ApprovalScope::Session => "session",
            ApprovalScope::Project => "project",
            ApprovalScope::Machine => "machine",
            ApprovalScope::ServerReadonly => "server_readonly",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "once" => Some(ApprovalScope::Once),
            "session" => Some(ApprovalScope::Session),
            "project" => Some(ApprovalScope::Project),
            "machine" => Some(ApprovalScope::Machine),
            "server_readonly" => Some(ApprovalScope::ServerReadonly),
            _ => None,
        }
    }
}

/// Decrypted `approve` command body (`apps/bosund/src/commands.ts:279-296`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApproveCommand {
    pub thread: String,
    pub request: String,
    pub decision: ApprovalChoice,
    pub bind: String,
    pub scope: ApprovalScope,
    pub plan_hash: Option<String>,
    pub mode: Option<PermissionMode>,
    pub plan_steps: Option<Vec<String>>,
    pub plan_decisions: Option<BTreeMap<String, String>>,
    pub feedback: Option<String>,
    pub profile: Option<String>,
}

/// Parses a decrypted `approve` command body matching `apps/bosund/src/commands.ts:279-296`.
pub fn parse_approve_command(body: &Value) -> Result<ApproveCommand, &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    if obj.get("op").and_then(Value::as_str) != Some("approve") {
        return Err("invalid");
    }
    let thread = obj
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_wire_id(s))
        .ok_or("invalid")?
        .to_owned();
    let request = obj
        .get("request")
        .and_then(Value::as_str)
        .filter(|s| is_wire_id(s))
        .ok_or("invalid")?
        .to_owned();
    let decision = obj
        .get("decision")
        .and_then(Value::as_str)
        .and_then(ApprovalChoice::parse)
        .ok_or("invalid")?;
    let bind = obj
        .get("bind")
        .and_then(Value::as_str)
        .filter(|s| is_valid_text(s, false))
        .ok_or("invalid")?
        .to_owned();
    let scope = match obj.get("scope") {
        None | Some(Value::Null) => ApprovalScope::Once,
        Some(Value::String(s)) => ApprovalScope::parse(s).ok_or("invalid")?,
        Some(_) => return Err("invalid"),
    };
    let plan_hash = match obj.get("planHash") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_valid_text(s, false) => Some(s.clone()),
        Some(_) => return Err("invalid"),
    };
    let mode = match obj.get("mode") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(normalize_permission_mode(s).ok_or("invalid")?),
        Some(_) => return Err("invalid"),
    };
    let plan_steps = match obj.get("planSteps") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => {
            if arr.len() > 128 {
                return Err("invalid");
            }
            let mut steps = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .map(str::trim)
                    .filter(|s| is_valid_text(s, false))
                    .ok_or("invalid")?;
                steps.push(s.to_owned());
            }
            Some(steps)
        }
        Some(_) => return Err("invalid"),
    };
    let plan_decisions = match obj.get("planDecisions") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => {
            if map.len() > 64 {
                return Err("invalid");
            }
            let mut parsed = BTreeMap::new();
            for (k, v) in map {
                if !is_valid_text(k, false) {
                    return Err("invalid");
                }
                let val = v
                    .as_str()
                    .map(str::trim)
                    .filter(|s| is_valid_text(s, false))
                    .ok_or("invalid")?;
                parsed.insert(k.clone(), val.to_owned());
            }
            Some(parsed)
        }
        Some(_) => return Err("invalid"),
    };
    let feedback = match obj.get("feedback") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_valid_text(s, true) => Some(s.clone()),
        Some(_) => return Err("invalid"),
    };
    let profile = match obj.get("profile") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_wire_id(s) => Some(s.clone()),
        Some(_) => return Err("invalid"),
    };
    Ok(ApproveCommand {
        thread,
        request,
        decision,
        bind,
        scope,
        plan_hash,
        mode,
        plan_steps,
        plan_decisions,
        feedback,
        profile,
    })
}

/// One option inside a `question` card (`apps/bosund/src/adapters/claude/map.ts:519`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionOptionDef {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recommended: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

/// One question inside a `question` card (`apps/bosund/src/adapters/claude/map.ts:514-520`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionDef {
    pub id: String,
    #[serde(default)]
    pub header: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub allow_other: bool,
    #[serde(default)]
    pub options: Vec<QuestionOptionDef>,
}

/// Per-question user answer (`QuestionAnswer` in `apps/bosund/src/adapters/types.ts:272-276`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionAnswerEntry {
    pub selected: Vec<String>,
    pub other: Option<String>,
    pub note: Option<String>,
}

/// Decrypted `answer` command body (`apps/bosund/src/commands.ts:297-301`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnswerCommand {
    pub thread: String,
    pub item: String,
    pub request: String,
    pub bind: String,
    pub answer: BTreeMap<String, QuestionAnswerEntry>,
    pub origin: String,
    pub decline: bool,
}

/// Parses a decrypted `answer` command body matching `apps/bosund/src/commands.ts:297-301`.
pub fn parse_answer_command(body: &Value) -> Result<AnswerCommand, &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    if obj.get("op").and_then(Value::as_str) != Some("answer") {
        return Err("invalid");
    }
    let origin = obj
        .get("origin")
        .and_then(Value::as_str)
        .ok_or("invalid")?;
    if origin != "user" {
        return Err("invalid");
    }
    let decline = match obj.get("decline") {
        None => false,
        Some(Value::Bool(true)) => true,
        Some(_) => return Err("invalid"),
    };
    let thread = obj
        .get("thread")
        .and_then(Value::as_str)
        .filter(|s| is_wire_id(s))
        .ok_or("invalid")?
        .to_owned();
    let item = obj
        .get("item")
        .and_then(Value::as_str)
        .filter(|s| is_valid_text(s, false))
        .ok_or("invalid")?
        .to_owned();
    let request = obj
        .get("request")
        .and_then(Value::as_str)
        .filter(|s| is_wire_id(s))
        .ok_or("invalid")?
        .to_owned();
    let bind = obj
        .get("bind")
        .and_then(Value::as_str)
        .filter(|s| is_valid_text(s, false))
        .ok_or("invalid")?
        .to_owned();
    let raw_answer = obj
        .get("answer")
        .and_then(Value::as_object)
        .ok_or("invalid")?;
    let mut answer = BTreeMap::new();
    for (q_id, raw_entry) in raw_answer {
        let entry_obj = raw_entry.as_object().ok_or("invalid")?;
        let raw_selected = entry_obj
            .get("selected")
            .and_then(Value::as_array)
            .ok_or("invalid")?;
        let mut selected = Vec::with_capacity(raw_selected.len());
        for s in raw_selected {
            let label = s.as_str().ok_or("invalid")?;
            selected.push(label.to_owned());
        }
        let other = entry_obj
            .get("other")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let note = entry_obj
            .get("note")
            .and_then(Value::as_str)
            .map(str::to_owned);
        answer.insert(
            q_id.clone(),
            QuestionAnswerEntry {
                selected,
                other,
                note,
            },
        );
    }
    Ok(AnswerCommand {
        thread,
        item,
        request,
        bind,
        answer,
        origin: origin.to_owned(),
        decline,
    })
}

/// Validates user answers against `questions` matching `checkAnswer` in
/// `apps/bosund/src/adapters/claude/map.ts:541-557`.
pub fn validate_question_answers(
    questions: &[QuestionDef],
    answers: &BTreeMap<String, QuestionAnswerEntry>,
) -> Result<(), &'static str> {
    let known_ids: HashSet<&str> = questions.iter().map(|q| q.id.as_str()).collect();
    for key in answers.keys() {
        if !known_ids.contains(key.as_str()) {
            return Err("invalid_answer");
        }
    }
    for q in questions {
        let Some(ans) = answers.get(&q.id) else {
            return Err("invalid_answer");
        };
        let offered: HashSet<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
        let mut seen = HashSet::with_capacity(ans.selected.len());
        for sel in &ans.selected {
            if !offered.contains(sel.as_str()) || !seen.insert(sel.as_str()) {
                return Err("invalid_answer");
            }
        }
        if !q.multi_select && ans.selected.len() > 1 {
            return Err("invalid_answer");
        }
        if ans.other.is_some() && !q.allow_other {
            return Err("invalid_answer");
        }
        let has_other = ans.other.as_deref().is_some_and(|s| !s.trim().is_empty());
        if ans.selected.is_empty() && !has_other {
            return Err("invalid_answer");
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Interactive Approval & Question Broker (`InteractionBroker`)
// ---------------------------------------------------------------------------

/// Metadata registered alongside a pending approval or plan review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApprovalDetails {
    pub item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub approval_type: ApprovalType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_kind: Option<ActionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub action: Value,
    pub choices: Vec<ApprovalChoice>,
    pub scopes: Vec<ApprovalScope>,
    pub native: Value,
    pub runtime_gen: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<Value>,
    /// Present only for `plan_review` requests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_hash: Option<String>,
    /// Offered modes for `plan_review` approval.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plan_modes: Vec<PermissionMode>,
    /// Optional explicit exact-action key (computed automatically if omitted).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exact_action_key: Option<String>,
    /// Optional subtask execution profile bound by this approval (`agy_native_default`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

pub(crate) const NATIVE_DECLINE_FEEDBACK: &str = "next_turn";
pub(crate) const MAX_NATIVE_DECLINE_FEEDBACK: usize = 4096;

impl PendingApprovalDetails {
    /// Codex and the ACP agents take only a choice as the answer. What the person writes has to follow as a message.
    fn takes_no_words_itself(&self) -> bool {
        let provider = self.native["provider"].as_str().and_then(|id| id.parse::<RuntimeId>().ok());
        provider.is_some_and(|runtime| runtime == RuntimeId::Codex || runtime.speaks_acp())
    }

    pub(crate) fn supports_native_decline_feedback(&self) -> bool {
        self.takes_no_words_itself()
            && self.runtime.as_deref() == self.native["provider"].as_str()
            && self.action["declineFeedback"] == NATIVE_DECLINE_FEEDBACK
    }

    /// Builds the wire `BindInput` for computing the approval bind digest.
    pub fn bind_input(&self, request_id: &str) -> BindInput {
        let choices = if self.choices.is_empty() {
            vec!["approve_once".to_owned(), "decline".to_owned()]
        } else {
            self.choices
                .iter()
                .map(|c| c.as_str().to_owned())
                .collect()
        };
        let scope = if self.scopes.is_empty() {
            vec!["once".to_owned()]
        } else {
            self.scopes.iter().map(|s| s.as_str().to_owned()).collect()
        };
        BindInput {
            request: request_id.to_owned(),
            approval_type: self.approval_type,
            action: self.action.clone(),
            choices,
            scope,
            native: self.native.clone(),
            runtime_gen: self.runtime_gen.clone(),
        }
    }
}

/// Outcome delivered to the runtime adapter awaiting an approval decision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResolution {
    pub request: String,
    pub item_id: String,
    pub thread: String,
    pub decision: ApprovalChoice,
    pub scope: ApprovalScope,
    pub by: String,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<PermissionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_steps: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_decisions: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
}

/// Read-only snapshot of an open pending question registered in `InteractionBroker`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingQuestionSnapshot {
    pub thread: String,
    pub item_id: String,
    pub request_id: String,
    pub bind: String,
    pub questions: Vec<QuestionDef>,
    pub declinable: bool,
}

/// Builds a validated `QuestionAnswerEntry` map for a single-question prompt when `answer_text`
/// matches an offered option or `allow_other` is enabled. Returns `None` if no valid answer maps.
pub fn build_question_answer_map(
    questions: &[QuestionDef],
    answer_text: &str,
) -> Option<BTreeMap<String, QuestionAnswerEntry>> {
    let trimmed = answer_text.trim();
    if trimmed.is_empty() || questions.len() != 1 {
        return None;
    }
    let q = &questions[0];
    let mut map = BTreeMap::new();
    if let Some(opt) = q.options.iter().find(|o| o.label.trim() == trimmed) {
        map.insert(
            q.id.clone(),
            QuestionAnswerEntry {
                selected: vec![opt.label.clone()],
                other: None,
                note: None,
            },
        );
    } else if q.allow_other {
        map.insert(
            q.id.clone(),
            QuestionAnswerEntry {
                selected: Vec::new(),
                other: Some(trimmed.to_owned()),
                note: None,
            },
        );
    } else {
        return None;
    }
    validate_question_answers(questions, &map).ok()?;
    Some(map)
}

/// Outcome delivered to the runtime adapter awaiting a user question answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionResolution {
    pub request: String,
    pub item_id: String,
    pub thread: String,
    pub answer: BTreeMap<String, QuestionAnswerEntry>,
    pub decline: bool,
    pub by: String,
    pub at: i64,
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
}

/// Summary of pending interactions cancelled when a thread is interrupted/deleted/shut down.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CancelledThreadInteractions {
    pub approvals: Vec<(String, String)>, // (request_id, item_id)
    pub questions: Vec<(String, String)>, // (request_id, item_id)
}

struct PendingApprovalEntry {
    thread: String,
    bind: String,
    details: PendingApprovalDetails,
    manual_only: bool,
    tx: oneshot::Sender<ApprovalResolution>,
}

struct PendingQuestionEntry {
    thread: String,
    item_id: String,
    bind: String,
    questions: Vec<QuestionDef>,
    declinable: bool,
    tx: oneshot::Sender<QuestionResolution>,
}

#[derive(Default)]
struct BrokerState {
    approvals: HashMap<String, PendingApprovalEntry>,
    questions: HashMap<String, PendingQuestionEntry>,
    resolved_approvals: HashSet<String>,
    resolved_approval_results: HashMap<String, ApprovalResolution>,
    resolved_approvals_order: VecDeque<String>,
    resolved_questions: HashSet<String>,
    resolved_questions_order: VecDeque<String>,
}

impl BrokerState {
    fn mark_approval_resolved(&mut self, request_id: String, resolution: Option<ApprovalResolution>) {
        if let Some(res) = resolution {
            self.resolved_approval_results.insert(request_id.clone(), res);
        }
        if self.resolved_approvals.insert(request_id.clone()) {
            self.resolved_approvals_order.push_back(request_id);
            while self.resolved_approvals_order.len() > MAX_RESOLVED_HISTORY {
                if let Some(old) = self.resolved_approvals_order.pop_front() {
                    self.resolved_approvals.remove(&old);
                    self.resolved_approval_results.remove(&old);
                }
            }
        }
    }

    fn mark_question_resolved(&mut self, request_id: String) {
        if self.resolved_questions.insert(request_id.clone()) {
            self.resolved_questions_order.push_back(request_id);
            while self.resolved_questions_order.len() > MAX_RESOLVED_HISTORY {
                if let Some(old) = self.resolved_questions_order.pop_front() {
                    self.resolved_questions.remove(&old);
                }
            }
        }
    }
}

/// Thread-safe broker mediating live `approve` and `answer` round-trips between
/// encrypted client commands and suspended runtime tool executions.
pub struct InteractionBroker {
    machine_id: String,
    policy_store: Option<Arc<PermissionPolicyStore>>,
    state: Mutex<BrokerState>,
}

impl Default for InteractionBroker {
    fn default() -> Self {
        Self::new("dev_local", None)
    }
}

impl InteractionBroker {
    pub fn new(
        machine_id: impl Into<String>,
        policy_store: Option<Arc<PermissionPolicyStore>>,
    ) -> Self {
        Self {
            machine_id: machine_id.into(),
            policy_store,
            state: Mutex::new(BrokerState::default()),
        }
    }

    /// Registers a pending approval request and returns a oneshot receiver that resolves
    /// when a verified client command settles or cancels it.
    pub fn register_approval(
        &self,
        thread: impl Into<String>,
        request_id: impl Into<String>,
        bind: impl Into<String>,
        details: PendingApprovalDetails,
    ) -> oneshot::Receiver<ApprovalResolution> {
        self.register_pending_approval(thread, request_id, bind, details, false)
    }

    /// A runtime tool consent that may only be settled by an explicit decision.
    pub(crate) fn register_manual_approval(
        &self,
        thread: impl Into<String>,
        request_id: impl Into<String>,
        bind: impl Into<String>,
        details: PendingApprovalDetails,
    ) -> oneshot::Receiver<ApprovalResolution> {
        self.register_pending_approval(thread, request_id, bind, details, true)
    }

    fn register_pending_approval(
        &self,
        thread: impl Into<String>,
        request_id: impl Into<String>,
        bind: impl Into<String>,
        mut details: PendingApprovalDetails,
        manual_only: bool,
    ) -> oneshot::Receiver<ApprovalResolution> {
        if details.choices.is_empty() {
            details.choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline];
        }
        if details.scopes.is_empty() {
            details.scopes = vec![ApprovalScope::Once];
        }
        let (tx, rx) = oneshot::channel();
        let req_id = request_id.into();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.resolved_approvals.remove(&req_id);
        guard.resolved_approval_results.remove(&req_id);
        guard.approvals.insert(
            req_id,
            PendingApprovalEntry {
                thread: thread.into(),
                bind: bind.into(),
                details,
                manual_only,
                tx,
            },
        );
        rx
    }

    /// Returns a cloned copy of the registered `PendingApprovalDetails` for `request_id`, if still pending.
    pub fn get_approval_details(&self, request_id: &str) -> Option<PendingApprovalDetails> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.approvals.get(request_id).map(|e| e.details.clone())
    }

    /// Returns the most recent settled `ApprovalResolution` for `request_id`, if retained.
    pub fn resolved_approval(&self, request_id: &str) -> Option<ApprovalResolution> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.resolved_approval_results.get(request_id).cloned()
    }

    /// Resolves a pending approval request.
    ///
    /// Enforces exact wire validation:
    /// - `already_resolved` if previously settled or cancelled
    /// - `unknown_request` if missing or thread mismatches
    /// - `bind_mismatch` if constant-time bind check fails
    /// - `choice_not_offered` if `decision` (or plan mode) was not offered
    /// - `scope_not_offered` if `scope` was not offered or mismatches `decision`
    ///
    /// Automatically persists a remembered exact rule into the attached `PermissionPolicyStore`
    /// when approved with `scope` in `Session | Project | Machine`.
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_approval(
        &self,
        thread: &str,
        request_id: &str,
        bind: &str,
        decision: ApprovalChoice,
        scope: ApprovalScope,
        mode: Option<PermissionMode>,
        feedback: Option<String>,
        by: &str,
    ) -> Result<ApprovalResolution, &'static str> {
        self.resolve_approval_inner(
            thread,
            request_id,
            bind,
            decision,
            scope,
            None,
            mode,
            None,
            None,
            feedback,
            None,
            by,
            None,
        )
    }

    /// Resolves a parsed `ApproveCommand`, also verifying `planHash` and `profile` when applicable.
    pub fn resolve_approve_command(
        &self,
        cmd: &ApproveCommand,
        by: &str,
        command_id: Option<&str>,
    ) -> Result<ApprovalResolution, &'static str> {
        self.resolve_approval_inner(
            &cmd.thread,
            &cmd.request,
            &cmd.bind,
            cmd.decision,
            cmd.scope,
            cmd.plan_hash.as_deref(),
            cmd.mode,
            cmd.plan_steps.clone(),
            cmd.plan_decisions.clone(),
            cmd.feedback.clone(),
            cmd.profile.as_deref(),
            by,
            command_id,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_approval_inner(
        &self,
        thread: &str,
        request_id: &str,
        bind: &str,
        decision: ApprovalChoice,
        scope: ApprovalScope,
        plan_hash_arg: Option<&str>,
        mode: Option<PermissionMode>,
        plan_steps: Option<Vec<String>>,
        plan_decisions: Option<BTreeMap<String, String>>,
        feedback: Option<String>,
        profile_arg: Option<&str>,
        by: &str,
        command_id: Option<&str>,
    ) -> Result<ApprovalResolution, &'static str> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.resolved_approvals.contains(request_id) {
            return Err("already_resolved");
        }
        let Some(pending) = guard.approvals.get(request_id) else {
            return Err("unknown_request");
        };
        if pending.thread != thread {
            return Err("unknown_request");
        }
        if !same_bind(&pending.bind, bind) {
            return Err("bind_mismatch");
        }
        if pending.details.takes_no_words_itself()
            && pending.details.plan_hash.is_none()
            && feedback.as_ref().is_some_and(|text| {
                !pending.details.supports_native_decline_feedback()
                    || decision != ApprovalChoice::Decline || scope != ApprovalScope::Once
                    || text.trim().is_empty() || text.len() > MAX_NATIVE_DECLINE_FEEDBACK
            })
        {
            return Err("feedback_unsupported");
        }
        let expected_profile = pending.details.profile.as_deref();
        if (profile_arg.is_some()
            || (expected_profile.is_some() && decision == ApprovalChoice::ApproveOnce))
            && profile_arg != expected_profile
        {
            return Err("bind_mismatch");
        }
        if let Some(expected_plan_hash) = pending.details.plan_hash.as_deref() {
            match plan_hash_arg {
                Some(given) if same_bind(expected_plan_hash, given) => {}
                _ => return Err("bind_mismatch"),
            }
            if !matches!(
                decision,
                ApprovalChoice::ApproveOnce | ApprovalChoice::Decline
            ) {
                return Err("choice_not_offered");
            }
            if scope != ApprovalScope::Once {
                return Err("scope_not_offered");
            }
            if decision == ApprovalChoice::ApproveOnce {
                let Some(req_mode) = mode.map(canonical_permission_mode) else {
                    return Err("choice_not_offered");
                };
                if !pending
                    .details
                    .plan_modes
                    .iter()
                    .any(|m| canonical_permission_mode(*m) == req_mode)
                {
                    return Err("choice_not_offered");
                }
            }
        } else {
            if !pending.details.choices.contains(&decision) {
                return Err("choice_not_offered");
            }
            if !pending.details.scopes.contains(&scope) {
                return Err("scope_not_offered");
            }
            if scope != ApprovalScope::Once && !decision.is_approved() {
                return Err("scope_not_offered");
            }
            // Exact protocol invariant (`claude/adapter.ts:825`, `codex/index.ts:845`,
            // `remembered-approval.ts:233-234`): `approve_session` <-> `session`.
            if (decision == ApprovalChoice::ApproveSession) != (scope == ApprovalScope::Session) {
                return Err("scope_not_offered");
            }
            if scope == ApprovalScope::Project && pending.details.project.is_none() {
                return Err("scope_not_offered");
            }
        }

        // Never apply or record a mode transition when declining/cancelling a plan review.
        let resolved_mode = if decision.is_approved() {
            mode.map(canonical_permission_mode)
        } else {
            None
        };
        let effective_mode = resolved_mode.map(|m| {
            let cap = self
                .policy_store
                .as_ref()
                .map(|s| s.mode_cap())
                .unwrap_or(PermissionMode::FullAccess);
            strictest_mode(m, cap)
        });

        let mut rule_id: Option<String> = None;
        if decision.is_approved()
            && matches!(
                scope,
                ApprovalScope::Session | ApprovalScope::Project | ApprovalScope::Machine
            )
        {
            if let Some(store) = &self.policy_store {
                let target = match scope {
                    ApprovalScope::Session => RuleTarget::Session {
                        thread: thread.to_owned(),
                    },
                    ApprovalScope::Project => RuleTarget::Project {
                        project: pending
                            .details
                            .project
                            .clone()
                            .ok_or("scope_not_offered")?,
                    },
                    ApprovalScope::Machine => RuleTarget::Machine,
                    ApprovalScope::Once | ApprovalScope::ServerReadonly => unreachable!(),
                };
                let action_key = match &pending.details.exact_action_key {
                    Some(k) => k.clone(),
                    None => compute_exact_action_key(
                        pending.details.project.as_deref(),
                        pending.details.workspace.as_deref(),
                        pending.details.runtime.as_deref(),
                        pending.details.approval_type,
                        &pending.details.action,
                    )
                    .map_err(|_| "internal_error")?,
                };
                let cmd_ref = command_id
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{request_id}:{}", b64u(&random_bytes::<8>())));
                let derived_id = derive_exact_rule_id(by, &self.machine_id, &cmd_ref)
                    .map_err(|_| "internal_error")?;
                let saved = store.remember_exact_approval(
                    derived_id,
                    target,
                    action_key,
                    pending.details.tool.clone(),
                    Some(pending.details.runtime_gen.clone()),
                    by,
                    now_ms(),
                )?;
                rule_id = Some(saved.id);
            }
        }

        let entry = guard.approvals.remove(request_id).unwrap();
        let resolution = ApprovalResolution {
            request: request_id.to_owned(),
            item_id: entry.details.item_id,
            thread: entry.thread,
            decision,
            scope,
            by: by.to_owned(),
            at: now_ms(),
            mode: resolved_mode,
            effective_mode,
            plan_steps: if decision.is_approved() { plan_steps } else { None },
            plan_decisions: if decision.is_approved() {
                plan_decisions
            } else {
                None
            },
            feedback,
            rule_id,
            cancelled: false,
            cancel_reason: None,
        };
        guard.mark_approval_resolved(request_id.to_owned(), Some(resolution.clone()));
        drop(guard);

        let _ = entry.tx.send(resolution.clone());
        Ok(resolution)
    }

    /// Registers a pending question card and returns a oneshot receiver that resolves
    /// when a verified client `answer` arrives or the thread is cancelled.
    pub fn register_question(
        &self,
        thread: impl Into<String>,
        item_id: impl Into<String>,
        request_id: impl Into<String>,
        bind: impl Into<String>,
        questions: Vec<QuestionDef>,
        declinable: bool,
    ) -> oneshot::Receiver<QuestionResolution> {
        let (tx, rx) = oneshot::channel();
        let req_id = request_id.into();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.resolved_questions.remove(&req_id);
        guard.questions.insert(
            req_id,
            PendingQuestionEntry {
                thread: thread.into(),
                item_id: item_id.into(),
                bind: bind.into(),
                questions,
                declinable,
                tx,
            },
        );
        rx
    }

    /// Resolves a pending question card.
    ///
    /// Enforces exact wire validation:
    /// - `origin == "user"` (else `"invalid"`)
    /// - `stale_question` if already resolved/cancelled, thread/item mismatched, or bind mismatched
    /// - `unknown_request` if request was never registered
    /// - `invalid_answer` if decline is not offered or answers fail `validate_question_answers`
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_question(
        &self,
        thread: &str,
        item_id: &str,
        request_id: &str,
        bind: &str,
        origin: &str,
        answer: BTreeMap<String, QuestionAnswerEntry>,
        decline: bool,
        by: &str,
    ) -> Result<QuestionResolution, &'static str> {
        if origin != "user" {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.resolved_questions.contains(request_id) {
            return Err("stale_question");
        }
        let Some(pending) = guard.questions.get(request_id) else {
            return Err("unknown_request");
        };
        if pending.thread != thread || pending.item_id != item_id {
            return Err("stale_question");
        }
        if !same_bind(&pending.bind, bind) {
            return Err("stale_question");
        }
        if decline {
            if !pending.declinable || !answer.is_empty() {
                return Err("invalid_answer");
            }
        } else {
            validate_question_answers(&pending.questions, &answer)?;
        }

        let entry = guard.questions.remove(request_id).unwrap();
        guard.mark_question_resolved(request_id.to_owned());
        drop(guard);

        let resolution = QuestionResolution {
            request: request_id.to_owned(),
            item_id: entry.item_id,
            thread: entry.thread,
            answer,
            decline,
            by: by.to_owned(),
            at: now_ms(),
            cancelled: false,
            cancel_reason: None,
        };
        let _ = entry.tx.send(resolution.clone());
        Ok(resolution)
    }

    /// Finds an active pending question registered for `thread`.
    /// When `request_id` is provided, requires exact `(thread, request_id)` match.
    /// Otherwise requires an unambiguous prompt match (or the sole open question matching `prompt_hint`).
    pub fn find_pending_question_for_thread(
        &self,
        thread: &str,
        request_id: Option<&str>,
        prompt_hint: Option<&str>,
    ) -> Option<PendingQuestionSnapshot> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(req_id) = request_id.map(str::trim).filter(|s| !s.is_empty()) {
            let entry = guard.questions.get(req_id)?;
            if entry.thread != thread {
                return None;
            }
            return Some(PendingQuestionSnapshot {
                thread: entry.thread.clone(),
                item_id: entry.item_id.clone(),
                request_id: req_id.to_owned(),
                bind: entry.bind.clone(),
                questions: entry.questions.clone(),
                declinable: entry.declinable,
            });
        }

        let hint = prompt_hint.map(str::trim).filter(|s| !s.is_empty());
        let mut matches: Vec<PendingQuestionSnapshot> = guard
            .questions
            .iter()
            .filter(|(_, e)| e.thread == thread)
            .filter(|(_, e)| match hint {
                None => true,
                Some(h) => e
                    .questions
                    .iter()
                    .any(|q| q.prompt.trim() == h || q.header.as_deref().map(str::trim) == Some(h)),
            })
            .map(|(req_id, e)| PendingQuestionSnapshot {
                thread: e.thread.clone(),
                item_id: e.item_id.clone(),
                request_id: req_id.clone(),
                bind: e.bind.clone(),
                questions: e.questions.clone(),
                declinable: e.declinable,
            })
            .collect();
        if matches.len() == 1 {
            matches.pop()
        } else {
            None
        }
    }

    /// Resolves a parsed `AnswerCommand`.
    pub fn resolve_answer_command(
        &self,
        cmd: &AnswerCommand,
        by: &str,
    ) -> Result<QuestionResolution, &'static str> {
        self.resolve_question(
            &cmd.thread,
            &cmd.item,
            &cmd.request,
            &cmd.bind,
            &cmd.origin,
            cmd.answer.clone(),
            cmd.decline,
            by,
        )
    }

    /// Approves pending requests that permit the thread-wide FullAccess change.
    pub fn approve_all_pending_for_thread(
        &self,
        thread: &str,
        by: &str,
    ) -> Vec<ApprovalResolution> {
        let mut approval_entries = Vec::new();
        let at = now_ms();
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let app_keys: Vec<String> = guard
                .approvals
                .iter()
                .filter(|(_, e)| {
                    e.thread == thread
                        && !e.manual_only
                        && e.details.profile.is_none()
                        && e.details.plan_hash.is_none()
                })
                .map(|(k, _)| k.clone())
                .collect();
            for key in app_keys {
                if let Some(entry) = guard.approvals.remove(&key) {
                    let resolution = ApprovalResolution {
                        request: key.clone(),
                        item_id: entry.details.item_id.clone(),
                        thread: entry.thread.clone(),
                        decision: ApprovalChoice::ApproveOnce,
                        scope: ApprovalScope::Once,
                        by: by.to_owned(),
                        at,
                        mode: None,
                        effective_mode: None,
                        plan_steps: None,
                        plan_decisions: None,
                        feedback: None,
                        rule_id: None,
                        cancelled: false,
                        cancel_reason: None,
                    };
                    guard.mark_approval_resolved(key, Some(resolution.clone()));
                    approval_entries.push((entry, resolution));
                }
            }
        }
        let mut resolved = Vec::with_capacity(approval_entries.len());
        for (entry, resolution) in approval_entries {
            let _ = entry.tx.send(resolution.clone());
            resolved.push(resolution);
        }
        resolved
    }

    /// Cancels one approval when its native tool call has ended.
    pub(crate) fn cancel_approval(&self, thread: &str, request_id: &str, reason: &str) {
        let at = now_ms();
        let cancelled = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard
                .approvals
                .get(request_id)
                .is_none_or(|entry| entry.thread != thread)
            {
                return;
            }
            let Some(entry) = guard.approvals.remove(request_id) else {
                return;
            };
            let resolution = ApprovalResolution {
                request: request_id.to_owned(),
                item_id: entry.details.item_id.clone(),
                thread: entry.thread.clone(),
                decision: ApprovalChoice::Cancel,
                scope: ApprovalScope::Once,
                by: "system".to_owned(),
                at,
                mode: None,
                effective_mode: None,
                plan_steps: None,
                plan_decisions: None,
                feedback: None,
                rule_id: None,
                cancelled: true,
                cancel_reason: Some(reason.to_owned()),
            };
            guard.mark_approval_resolved(request_id.to_owned(), Some(resolution.clone()));
            (entry, resolution)
        };
        let (entry, resolution) = cancelled;
        let _ = entry.tx.send(resolution);
    }

    /// Closes a question that its runtime no longer waits for. The waiting side must be gone already.
    pub(crate) fn cancel_question(&self, thread: &str, request_id: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.questions.get(request_id).is_some_and(|entry| entry.thread == thread) {
            guard.questions.remove(request_id);
            guard.mark_question_resolved(request_id.to_owned());
        }
    }

    /// Cancels all pending approvals and questions for `thread`, unblocking every waiter.
    pub fn cancel_thread(&self, thread: &str, reason: &str) -> CancelledThreadInteractions {
        let mut cancelled = CancelledThreadInteractions::default();
        let mut approval_entries = Vec::new();
        let mut question_entries = Vec::new();
        let at = now_ms();
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let app_keys: Vec<String> = guard
                .approvals
                .iter()
                .filter(|(_, e)| e.thread == thread)
                .map(|(k, _)| k.clone())
                .collect();
            for key in app_keys {
                if let Some(entry) = guard.approvals.remove(&key) {
                    let resolution = ApprovalResolution {
                        request: key.clone(),
                        item_id: entry.details.item_id.clone(),
                        thread: entry.thread.clone(),
                        decision: ApprovalChoice::Cancel,
                        scope: ApprovalScope::Once,
                        by: "system".to_owned(),
                        at,
                        mode: None,
                        effective_mode: None,
                        plan_steps: None,
                        plan_decisions: None,
                        feedback: None,
                        rule_id: None,
                        cancelled: true,
                        cancel_reason: Some(reason.to_owned()),
                    };
                    guard.mark_approval_resolved(key.clone(), Some(resolution.clone()));
                    cancelled.approvals.push((key, entry.details.item_id.clone()));
                    approval_entries.push((entry, resolution));
                }
            }
            let q_keys: Vec<String> = guard
                .questions
                .iter()
                .filter(|(_, e)| e.thread == thread)
                .map(|(k, _)| k.clone())
                .collect();
            for key in q_keys {
                if let Some(entry) = guard.questions.remove(&key) {
                    guard.mark_question_resolved(key.clone());
                    cancelled.questions.push((key.clone(), entry.item_id.clone()));
                    question_entries.push((key, entry));
                }
            }
        }
        for (entry, resolution) in approval_entries {
            let _ = entry.tx.send(resolution);
        }
        for (req_id, entry) in question_entries {
            let _ = entry.tx.send(QuestionResolution {
                request: req_id,
                item_id: entry.item_id,
                thread: entry.thread,
                answer: BTreeMap::new(),
                decline: false,
                by: "system".to_owned(),
                at,
                cancelled: true,
                cancel_reason: Some(reason.to_owned()),
            });
        }
        cancelled
    }

    /// Cancels all pending approvals and questions across all threads (daemon shutdown).
    pub fn cancel_all(&self, reason: &str) -> CancelledThreadInteractions {
        let threads: Vec<String> = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut set: HashSet<String> = guard.approvals.values().map(|e| e.thread.clone()).collect();
            for e in guard.questions.values() {
                set.insert(e.thread.clone());
            }
            set.into_iter().collect()
        };
        let mut combined = CancelledThreadInteractions::default();
        for t in threads {
            let mut part = self.cancel_thread(&t, reason);
            combined.approvals.append(&mut part.approvals);
            combined.questions.append(&mut part.questions);
        }
        combined
    }

    /// Returns `(pending_approvals, pending_questions)` for `thread`.
    pub fn pending_counts(&self, thread: &str) -> (usize, usize) {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let apps = guard.approvals.values().filter(|e| e.thread == thread).count();
        let qs = guard.questions.values().filter(|e| e.thread == thread).count();
        (apps, qs)
    }

    /// Returns `true` if `thread` has any waiting approval or question.
    pub fn has_pending(&self, thread: &str) -> bool {
        let (a, q) = self.pending_counts(thread);
        a > 0 || q > 0
    }
}

// ---------------------------------------------------------------------------
// Record Body Builders (`apps/client/src/data/record-view.ts` & `record-rows.ts`)
// ---------------------------------------------------------------------------

fn approval_base_data(
    request_id: &str,
    bind: &str,
    details: &PendingApprovalDetails,
) -> Map<String, Value> {
    let mut data = Map::new();
    data.insert("request".into(), Value::String(request_id.to_owned()));
    data.insert(
        "type".into(),
        Value::String(details.approval_type.as_str().to_owned()),
    );
    if let Some(kind) = details.action_kind {
        if kind != ActionKind::Unknown {
            data.insert("actionKind".into(), Value::String(kind.as_str().to_owned()));
        }
    }
    if let Some(tool) = &details.tool {
        data.insert("tool".into(), Value::String(tool.clone()));
    }
    if let Some(path) = &details.path {
        data.insert("path".into(), Value::String(crate::runtimes::approval_display::visible(path)));
    }
    if let Some(cmd) = &details.command {
        data.insert("command".into(), crate::runtimes::approval_display::command(cmd));
    }
    if let Some(cwd) = &details.cwd {
        data.insert("cwd".into(), Value::String(crate::runtimes::approval_display::visible(cwd)));
    }
    if let Some(changes) = &details.changes {
        data.insert("changes".into(), changes.clone());
    }
    data.insert(
        "reason".into(),
        details
            .reason
            .as_ref()
            .map(|r| Value::String(r.clone()))
            .unwrap_or(Value::Null),
    );
    if let Some(title) = &details.title {
        data.insert("title".into(), Value::String(title.clone()));
    }
    let choices: Vec<Value> = if details.choices.is_empty() {
        vec![json!("approve_once"), json!("decline")]
    } else {
        details
            .choices
            .iter()
            .map(|c| Value::String(c.as_str().to_owned()))
            .collect()
    };
    let scope: Vec<Value> = if details.scopes.is_empty() {
        vec![json!("once")]
    } else {
        details
            .scopes
            .iter()
            .map(|s| Value::String(s.as_str().to_owned()))
            .collect()
    };
    data.insert("choices".into(), Value::Array(choices));
    data.insert("scope".into(), Value::Array(scope));
    data.insert("action".into(), details.action.clone());
    data.insert("runtimeGen".into(), Value::String(details.runtime_gen.clone()));
    data.insert("bind".into(), Value::String(bind.to_owned()));
    data.insert("native".into(), details.native.clone());
    if let Some(profile) = &details.profile {
        data.insert("profile".into(), Value::String(profile.clone()));
    }
    data
}

fn approval_record_native(details: &PendingApprovalDetails) -> Option<Value> {
    let obj = details.native.as_object()?;
    let provider = obj.get("provider").and_then(Value::as_str)?;
    let thread = obj.get("thread").and_then(Value::as_str)?;
    let item = obj.get("item").and_then(Value::as_str)?;
    if provider.is_empty() || thread.is_empty() || item.is_empty() {
        return None;
    }
    let mut out = Map::new();
    out.insert("provider".into(), Value::String(provider.to_owned()));
    out.insert("thread".into(), Value::String(thread.to_owned()));
    out.insert("item".into(), Value::String(item.to_owned()));
    if let Some(turn) = obj.get("turn").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        out.insert("turn".into(), Value::String(turn.to_owned()));
    }
    Some(Value::Object(out))
}

/// Builds a waiting `approval_request` record body matching `apps/client/src/data/record-view.ts`.
pub fn build_approval_request_record(
    item_id: impl Into<String>,
    run_id: Option<String>,
    ts: i64,
    request_id: &str,
    bind: &str,
    details: &PendingApprovalDetails,
) -> RecordBody {
    let data = approval_base_data(request_id, bind, details);
    RecordBody {
        item: item_id.into(),
        kind: "approval_request".to_owned(),
        run: run_id,
        ts,
        status: "waiting".to_owned(),
        data: Value::Object(data),
        native: approval_record_native(details),
    }
}

/// Builds the terminal `approval_request` record update (`completed` / `declined` / `cancelled`)
/// carrying `data.resolution` (or `data.reason` when cancelled) matching `RecordProjection`.
pub fn build_approval_resolved_record(
    item_id: impl Into<String>,
    run_id: Option<String>,
    ts: i64,
    request_id: &str,
    bind: &str,
    details: &PendingApprovalDetails,
    resolution: &ApprovalResolution,
) -> RecordBody {
    let mut data = approval_base_data(request_id, bind, details);
    let status = if resolution.cancelled || resolution.decision == ApprovalChoice::Cancel {
        if let Some(reason) = &resolution.cancel_reason {
            data.insert("reason".into(), Value::String(reason.clone()));
        }
        "cancelled"
    } else if resolution.decision.is_approved() {
        "completed"
    } else {
        "declined"
    };
    if !resolution.cancelled {
        let mut res_obj = Map::new();
        res_obj.insert(
            "decision".into(),
            Value::String(resolution.decision.as_str().to_owned()),
        );
        res_obj.insert("by".into(), Value::String(resolution.by.clone()));
        res_obj.insert("at".into(), json!(resolution.at));
        if let Some(rule) = &resolution.rule_id {
            res_obj.insert("rule".into(), Value::String(rule.clone()));
        }
        if let Some(mode) = resolution.mode {
            res_obj.insert(
                "mode".into(),
                Value::String(permission_mode_str(mode).to_owned()),
            );
        }
        if let Some(eff) = resolution.effective_mode {
            res_obj.insert(
                "effectiveMode".into(),
                Value::String(permission_mode_str(eff).to_owned()),
            );
        }
        if resolution.decision == ApprovalChoice::Decline && details.supports_native_decline_feedback() {
            if let Some(feedback) = &resolution.feedback {
                res_obj.insert("feedback".into(), json!(feedback));
                res_obj.insert("feedbackDelivery".into(), json!("queued"));
            }
        }
        data.insert("resolution".into(), Value::Object(res_obj));
    }
    RecordBody {
        item: item_id.into(),
        kind: "approval_request".to_owned(),
        run: run_id,
        ts,
        status: status.to_owned(),
        data: Value::Object(data),
        native: approval_record_native(details),
    }
}

/// Builds a waiting `question` record body matching `questionRow` in `apps/client/src/data/record-rows.ts`.
#[allow(clippy::too_many_arguments)]
pub fn build_question_record(
    item_id: impl Into<String>,
    run_id: Option<String>,
    ts: i64,
    request_id: &str,
    bind: &str,
    runtime_gen: &str,
    questions: &[QuestionDef],
    declinable: bool,
) -> RecordBody {
    let mut data = Map::new();
    data.insert("request".into(), Value::String(request_id.to_owned()));
    data.insert(
        "questions".into(),
        serde_json::to_value(questions).unwrap_or_else(|_| Value::Array(vec![])),
    );
    data.insert("answer".into(), Value::Null);
    data.insert("bind".into(), Value::String(bind.to_owned()));
    data.insert("runtimeGen".into(), Value::String(runtime_gen.to_owned()));
    if declinable {
        data.insert("declinable".into(), Value::Bool(true));
    }
    RecordBody {
        item: item_id.into(),
        kind: "question".to_owned(),
        run: run_id,
        ts,
        status: "waiting".to_owned(),
        data: Value::Object(data),
        native: None,
    }
}

/// Builds a resolved (`completed` / `declined` / `cancelled`) `question` record body
/// matching `questionRow` in `apps/client/src/data/record-rows.ts`.
#[allow(clippy::too_many_arguments)]
pub fn build_question_resolved_record(
    item_id: impl Into<String>,
    run_id: Option<String>,
    ts: i64,
    request_id: &str,
    bind: &str,
    runtime_gen: &str,
    questions: &[QuestionDef],
    resolution: &QuestionResolution,
) -> RecordBody {
    let mut data = Map::new();
    data.insert("request".into(), Value::String(request_id.to_owned()));
    data.insert(
        "questions".into(),
        serde_json::to_value(questions).unwrap_or_else(|_| Value::Array(vec![])),
    );
    data.insert("bind".into(), Value::String(bind.to_owned()));
    data.insert("runtimeGen".into(), Value::String(runtime_gen.to_owned()));
    let status = if resolution.cancelled {
        data.insert("answer".into(), Value::Null);
        if let Some(reason) = &resolution.cancel_reason {
            data.insert("reason".into(), Value::String(reason.clone()));
        }
        "cancelled"
    } else if resolution.decline {
        data.insert("answer".into(), Value::Null);
        data.insert(
            "resolution".into(),
            json!({ "by": resolution.by, "at": resolution.at, "declined": true }),
        );
        "declined"
    } else {
        data.insert(
            "answer".into(),
            serde_json::to_value(&resolution.answer).unwrap_or_else(|_| json!({})),
        );
        data.insert(
            "resolution".into(),
            json!({ "by": resolution.by, "at": resolution.at }),
        );
        "completed"
    };
    RecordBody {
        item: item_id.into(),
        kind: "question".to_owned(),
        run: run_id,
        ts,
        status: status.to_owned(),
        data: Value::Object(data),
        native: None,
    }
}

/// Builds a waiting `plan_review` record body matching `planReviewItem` in
/// `apps/client/src/data/record-view.ts:405-426`.
#[allow(clippy::too_many_arguments)]
pub fn build_plan_review_record(
    item_id: impl Into<String>,
    run_id: Option<String>,
    ts: i64,
    request_id: &str,
    markdown: &str,
    modes: &[PermissionMode],
    current_mode: PermissionMode,
    runtime_gen: &str,
) -> Result<RecordBody, CryptoError> {
    let hash = plan_hash(markdown);
    let mode_strings: Vec<String> = modes
        .iter()
        .map(|m| permission_mode_str(*m).to_owned())
        .collect();
    let bind = compute_plan_bind(request_id, &hash, &mode_strings, runtime_gen)?;
    let data = json!({
        "request": request_id,
        "markdown": markdown,
        "planHash": hash,
        "modes": mode_strings,
        "currentMode": permission_mode_str(current_mode),
        "choices": ["approve_once", "decline"],
        "scope": ["once"],
        "bind": bind,
        "runtimeGen": runtime_gen,
    });
    Ok(RecordBody {
        item: item_id.into(),
        kind: "plan_review".to_owned(),
        run: run_id,
        ts,
        status: "waiting".to_owned(),
        data,
        native: None,
    })
}

/// Builds a resolved (`completed` | `declined` | `cancelled`) `plan_review` record body.
#[allow(clippy::too_many_arguments)]
pub fn build_plan_review_resolved_record(
    item_id: impl Into<String>,
    run_id: Option<String>,
    ts: i64,
    request_id: &str,
    markdown: &str,
    modes: &[PermissionMode],
    current_mode: PermissionMode,
    runtime_gen: &str,
    resolution: &ApprovalResolution,
) -> Result<RecordBody, CryptoError> {
    let mut rec = build_plan_review_record(
        item_id,
        run_id,
        ts,
        request_id,
        markdown,
        modes,
        current_mode,
        runtime_gen,
    )?;
    let Some(obj) = rec.data.as_object_mut() else {
        return Ok(rec);
    };
    if resolution.cancelled || resolution.decision == ApprovalChoice::Cancel {
        rec.status = "cancelled".to_owned();
        if let Some(reason) = &resolution.cancel_reason {
            obj.insert("reason".into(), Value::String(reason.clone()));
        }
    } else if resolution.decision == ApprovalChoice::ApproveOnce {
        rec.status = "completed".to_owned();
        let mut res_obj = Map::new();
        res_obj.insert("decision".into(), json!("approve_once"));
        res_obj.insert("by".into(), json!(resolution.by));
        res_obj.insert("at".into(), json!(resolution.at));
        if let Some(mode) = resolution.mode {
            res_obj.insert("mode".into(), json!(permission_mode_str(mode)));
        }
        if let Some(eff) = resolution.effective_mode {
            res_obj.insert("effectiveMode".into(), json!(permission_mode_str(eff)));
        }
        if let Some(steps) = &resolution.plan_steps {
            res_obj.insert("steps".into(), json!(steps));
        }
        if let Some(decisions) = &resolution.plan_decisions {
            res_obj.insert("decisions".into(), json!(decisions));
        }
        if let Some(fb) = &resolution.feedback {
            res_obj.insert("feedback".into(), json!(fb));
        }
        obj.insert("resolution".into(), Value::Object(res_obj));
    } else {
        rec.status = "declined".to_owned();
        let mut res_obj = Map::new();
        res_obj.insert("decision".into(), json!("decline"));
        res_obj.insert("by".into(), json!(resolution.by));
        res_obj.insert("at".into(), json!(resolution.at));
        if let Some(fb) = &resolution.feedback {
            res_obj.insert("feedback".into(), json!(fb));
        }
        obj.insert("resolution".into(), Value::Object(res_obj));
    }
    Ok(rec)
}

// ---------------------------------------------------------------------------
// Command Result Builders (`apps/client/src/commands/result.ts`)
// ---------------------------------------------------------------------------

fn attach_ckpt(obj: &mut Map<String, Value>, ckpt: Option<&Checkpoint>) {
    if let Some(c) = ckpt {
        obj.insert(
            "ckpt".into(),
            json!({ "seq": c.seq, "hash": c.hash }),
        );
    }
}

/// Builds a wire-valid `command_result` body for `approve`.
pub fn build_approve_reply(
    reply_to: &str,
    at: i64,
    outcome: Result<(), &str>,
    ckpt: Option<&Checkpoint>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("op".into(), json!("command_result"));
    obj.insert("replyTo".into(), json!(reply_to));
    obj.insert("at".into(), json!(at));
    match outcome {
        Ok(()) => {
            obj.insert("outcome".into(), json!("accepted"));
            obj.insert("disposition".into(), json!("applied"));
        }
        Err(reason) => {
            obj.insert("outcome".into(), json!("rejected"));
            obj.insert("reason".into(), json!(reason));
        }
    }
    attach_ckpt(&mut obj, ckpt);
    Value::Object(obj)
}

/// Builds a wire-valid `command_result` body for `answer` (includes `item` on accept).
pub fn build_answer_reply(
    reply_to: &str,
    at: i64,
    item_id: &str,
    outcome: Result<(), &str>,
    ckpt: Option<&Checkpoint>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("op".into(), json!("command_result"));
    obj.insert("replyTo".into(), json!(reply_to));
    obj.insert("at".into(), json!(at));
    match outcome {
        Ok(()) => {
            obj.insert("outcome".into(), json!("accepted"));
            obj.insert("disposition".into(), json!("applied"));
            obj.insert("item".into(), json!(item_id));
        }
        Err(reason) => {
            obj.insert("outcome".into(), json!("rejected"));
            obj.insert("reason".into(), json!(reason));
        }
    }
    attach_ckpt(&mut obj, ckpt);
    Value::Object(obj)
}

/// Builds a wire-valid `command_result` body for `PERMISSION_CLIENT_OPS` and `native_rule_revoke`.
pub fn build_permission_reply(
    reply_to: &str,
    at: i64,
    outcome: Result<PermissionCommandResponse, &str>,
    ckpt: Option<&Checkpoint>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("op".into(), json!("command_result"));
    obj.insert("replyTo".into(), json!(reply_to));
    obj.insert("at".into(), json!(at));
    match outcome {
        Ok(PermissionCommandResponse::Permission(res)) => {
            obj.insert("outcome".into(), json!("accepted"));
            obj.insert("disposition".into(), json!("applied"));
            obj.insert(
                "permissions".into(),
                serde_json::to_value(res).unwrap_or(Value::Null),
            );
        }
        Ok(PermissionCommandResponse::NativeRuleRevoked(_)) => {
            obj.insert("outcome".into(), json!("accepted"));
            obj.insert("disposition".into(), json!("applied"));
        }
        Err(reason) => {
            obj.insert("outcome".into(), json!("rejected"));
            obj.insert("reason".into(), json!(reason));
        }
    }
    attach_ckpt(&mut obj, ckpt);
    Value::Object(obj)
}

/// Builds a wire-valid `command_result` body for `MCP_CLIENT_OPS`.
/// Strictly emits ONLY keys from `["op", "replyTo", "outcome", "disposition", "reason", "at", "mcpAuth", "ckpt"]`
/// matching `apps/client/src/commands/result.ts:32, 147-153`.
pub fn build_mcp_reply(
    op: &str,
    reply_to: &str,
    at: i64,
    outcome: Result<McpCommandOutcome, &str>,
    ckpt: Option<&Checkpoint>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("op".into(), json!("command_result"));
    obj.insert("replyTo".into(), json!(reply_to));
    obj.insert("at".into(), json!(at));
    match outcome {
        Ok(McpCommandOutcome::Applied) => {
            obj.insert("outcome".into(), json!("accepted"));
            obj.insert("disposition".into(), json!("applied"));
        }
        Ok(McpCommandOutcome::AuthStarted(auth)) => {
            obj.insert("outcome".into(), json!("accepted"));
            obj.insert("disposition".into(), json!("applied"));
            if op == "mcp_auth_start" {
                obj.insert(
                    "mcpAuth".into(),
                    serde_json::to_value(auth).unwrap_or(Value::Null),
                );
            }
        }
        Err(reason) => {
            obj.insert("outcome".into(), json!("rejected"));
            obj.insert("reason".into(), json!(reason));
        }
    }
    attach_ckpt(&mut obj, ckpt);
    Value::Object(obj)
}

// ---------------------------------------------------------------------------
// Approval Path Policy & Glob Matching (`approval-path-policy.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ApprovalPathClassification {
    pub lexical: Option<String>,
    pub canonical: Option<String>,
    pub resolved: bool,
    pub outside_project: bool,
    pub protected_path: bool,
    pub regular_file_or_new: Option<bool>,
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn relative_within(root: &Path, target: &Path) -> Option<String> {
    let rel = target.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_str()?.to_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

fn canonical_target(target: &Path) -> std::io::Result<(PathBuf, bool)> {
    let mut tail = Vec::new();
    let mut ancestor = target.to_path_buf();
    loop {
        match fs::symlink_metadata(&ancestor) {
            Ok(_) => break,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = ancestor.file_name().map(|s| s.to_os_string()) else {
                    return Err(err);
                };
                let Some(parent) = ancestor.parent().map(Path::to_path_buf) else {
                    return Err(err);
                };
                if parent == ancestor {
                    return Err(err);
                }
                tail.push(name);
                ancestor = parent;
            }
            Err(err) => return Err(err),
        }
    }
    let resolved_ancestor = fs::canonicalize(&ancestor)?;
    let meta = fs::metadata(&resolved_ancestor)?;
    if !tail.is_empty() && !meta.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid path ancestor",
        ));
    }
    let mut full = resolved_ancestor;
    for seg in tail.iter().rev() {
        full.push(seg);
    }
    let regular_or_new = !tail.is_empty() || meta.is_file();
    Ok((full, regular_or_new))
}

fn has_protected_component(rel: &str) -> bool {
    rel.split('/').any(is_protected_component)
}

/// Classifies a lexical and physical target relative to `project_root`,
/// matching `classifyApprovalPath` in `apps/bosund/src/approval-path-policy.ts`.
pub fn classify_approval_path(project_root: &Path, raw_path: &str) -> ApprovalPathClassification {
    let mut result = ApprovalPathClassification::default();
    if !project_root.is_absolute() || raw_path.is_empty() || raw_path.contains('\0') {
        return result;
    }
    let root = normalize_lexical(project_root);
    let candidate = if Path::new(raw_path).is_absolute() {
        PathBuf::from(raw_path)
    } else {
        root.join(raw_path)
    };
    let target = normalize_lexical(&candidate);
    let lexical = relative_within(&root, &target);
    result.outside_project = lexical.is_none();

    if raw_path.split(['/', '\\']).any(|seg| seg == "..") {
        return result;
    }
    if let Some(ref lex) = lexical {
        if valid_project_path(lex, false) {
            result.lexical = Some(lex.clone());
        }
        result.protected_path = has_protected_component(lex);
    }

    if let (Ok(physical_root), Ok((physical_path, regular_or_new))) =
        (fs::canonicalize(&root), canonical_target(&target))
    {
        result.resolved = true;
        let canonical = relative_within(&physical_root, &physical_path);
        if canonical.is_none() {
            result.outside_project = true;
        }
        if let Some(ref canon) = canonical {
            if valid_project_path(canon, false) {
                result.canonical = Some(canon.clone());
                result.regular_file_or_new = Some(regular_or_new);
            }
            if has_protected_component(canon) {
                result.protected_path = true;
            }
        }
    }
    result
}

/// Returns only a verified confined physical project-relative path
/// (`projectRelativeApprovalPath` in `apps/bosund/src/approval-policy.ts:35-38`).
pub fn project_relative_approval_path(project_root: &Path, raw_path: &str) -> Option<String> {
    let classified = classify_approval_path(project_root, raw_path);
    if classified.outside_project {
        None
    } else {
        classified.canonical
    }
}

fn segment_matches(pattern: &str, segment: &str) -> bool {
    let chars: Vec<char> = segment.chars().collect();
    let mut matches = vec![false; chars.len() + 1];
    matches[0] = true;
    for ch in pattern.chars() {
        let mut next = vec![false; chars.len() + 1];
        next[0] = ch == '*' && matches[0];
        for i in 1..=chars.len() {
            next[i] = if ch == '*' {
                matches[i] || next[i - 1]
            } else {
                matches[i - 1] && (ch == '?' || ch == chars[i - 1])
            };
        }
        matches = next;
    }
    matches[chars.len()]
}

/// Matches a project-relative path against a `path_glob`, matching `approvalPathMatches`
/// in `apps/bosund/src/approval-path-policy.ts:122-140`.
pub fn approval_path_matches(glob: &str, path: &str, effect: RuleEffect) -> bool {
    if !valid_project_path(glob, false) || !valid_project_path(path, false) {
        return false;
    }
    let fold_case = cfg!(target_os = "macos") && effect != RuleEffect::Allow;
    let g_owned;
    let p_owned;
    let (g, p) = if fold_case {
        g_owned = glob.to_lowercase();
        p_owned = path.to_lowercase();
        (g_owned.as_str(), p_owned.as_str())
    } else {
        (glob, path)
    };
    let segments: Vec<&str> = p.split('/').collect();
    let mut matches = vec![false; segments.len() + 1];
    matches[0] = true;
    for pat in g.split('/') {
        let mut next = vec![false; segments.len() + 1];
        next[0] = pat == "**" && matches[0];
        for i in 1..=segments.len() {
            next[i] = if pat == "**" {
                matches[i] || next[i - 1]
            } else {
                matches[i - 1] && segment_matches(pat, segments[i - 1])
            };
        }
        matches = next;
    }
    matches[segments.len()]
}

/// Checks whether an absolute executable path is safe to remember (`isRememberableExecutable`
/// in `apps/bosund/src/remembered-approval.ts:132-151`).
pub fn is_rememberable_executable(executable: &str, workspace: &Path) -> bool {
    if executable.is_empty() || !Path::new(executable).is_absolute() || executable.contains('\0') {
        return false;
    }
    let (Ok(workspace_real), Ok(resolved)) = (fs::canonicalize(workspace), fs::canonicalize(executable))
    else {
        return false;
    };
    let Ok(meta) = fs::metadata(&resolved) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let is_disallowed = |name: &str| {
        let lower = name.to_ascii_lowercase();
        if DISALLOWED_REMEMBER_EXECUTABLES.contains(&lower.as_str()) {
            return true;
        }
        // Versioned shell / interpreter names such as python3.12, bash5, sh2, node20, etc.
        for prefix in [
            "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "rbash", "ash", "mksh", "python",
            "node", "perl", "ruby", "php", "awk", "gawk", "mawk",
        ] {
            if let Some(suffix) = lower.strip_prefix(prefix) {
                if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
                    return true;
                }
            }
        }
        false
    };
    if let Some(name) = Path::new(executable).file_name().and_then(|s| s.to_str()) {
        if is_disallowed(name) {
            return false;
        }
    }
    if let Some(name) = resolved.file_name().and_then(|s| s.to_str()) {
        if is_disallowed(name) {
            return false;
        }
    }
    let normalized = normalize_lexical(Path::new(executable));
    let mut blocked_dirs = vec![
        workspace_real,
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
        PathBuf::from("/var/tmp"),
        PathBuf::from("/private/var/tmp"),
    ];
    let os_tmp = std::env::temp_dir();
    blocked_dirs.push(os_tmp.clone());
    if let Ok(real_tmp) = fs::canonicalize(&os_tmp) {
        blocked_dirs.push(real_tmp);
    }
    for dir in &blocked_dirs {
        if resolved.starts_with(dir) || normalized.starts_with(dir) {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Permission Policy Schema & Evaluator (`packages/protocol/src/permissions.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleEffect {
    Allow,
    Ask,
    Deny,
}

impl RuleEffect {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "allow" => Some(RuleEffect::Allow),
            "ask" => Some(RuleEffect::Ask),
            "deny" => Some(RuleEffect::Deny),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RulePattern {
    ArgvPrefix { argv: Vec<String> },
    PathGlob { glob: String },
    McpTool { server: String, name: String },
}

impl RulePattern {
    pub fn matches_tool(&self, tool: &str) -> bool {
        match self {
            RulePattern::ArgvPrefix { .. } => tool == "Bash",
            RulePattern::PathGlob { .. } => FILE_RULE_TOOLS.contains(&tool),
            RulePattern::McpTool { name, .. } => tool == name,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
pub enum RuleTarget {
    Session { thread: String },
    Project { project: String },
    Machine,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleSource {
    pub device: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleInput {
    #[serde(flatten)]
    pub target: RuleTarget,
    pub effect: RuleEffect,
    pub tool: String,
    pub pattern: RulePattern,
}

/// Patterned permission rule (`PermissionRule` in `packages/protocol/src/permissions.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionRule {
    #[serde(flatten)]
    pub target: RuleTarget,
    pub effect: RuleEffect,
    pub tool: String,
    pub pattern: RulePattern,
    pub id: String,
    pub revision: u64,
    pub machine: String,
    pub source: RuleSource,
}

/// Remembered exact approval rule (`RememberedPermissionRule` in `permissions.ts:27-33`).
/// Wire-exact: carries ONLY `kind`, `id`, `revision` (1), `machine`, `source`, `scope`,
/// and optional `project` / `thread`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RememberedPermissionRule {
    #[serde(flatten)]
    pub target: RuleTarget,
    pub kind: String,
    pub id: String,
    pub revision: u64,
    pub machine: String,
    pub source: RuleSource,
}

/// Derived MCP read-only server rule (`DerivedMcpPermissionRule` in `permissions.ts:34-36`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DerivedMcpPermissionRule {
    pub scope: String,
    pub kind: String,
    pub server: String,
    pub effect: String,
    pub id: String,
    pub revision: u64,
    pub machine: String,
    pub source: RuleSource,
}

/// Union of all rules returned by `permission_rule_list` (`ManagedPermissionRule`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ManagedPermissionRule {
    Patterned(PermissionRule),
    Remembered(RememberedPermissionRule),
    DerivedMcp(DerivedMcpPermissionRule),
}

impl ManagedPermissionRule {
    pub fn id(&self) -> &str {
        match self {
            ManagedPermissionRule::Patterned(r) => &r.id,
            ManagedPermissionRule::Remembered(r) => &r.id,
            ManagedPermissionRule::DerivedMcp(r) => &r.id,
        }
    }
}

/// Wire `PermissionCaps` advertised per runtime in `DiscoveryEnvelope` (`permissions.ts:38-43`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionCaps {
    pub modes: Vec<PermissionMode>,
    pub scopes: Vec<ApprovalScope>,
    pub rules: bool,
    pub cap: PermissionMode,
}

/// Wire `permissions` payload accepted by `readPermissionResult` (`permissions.ts:44-48`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PermissionResult {
    Mode {
        mode: PermissionMode,
    },
    List {
        rules: Vec<ManagedPermissionRule>,
        next: Option<String>,
    },
    Rule {
        rule: PermissionRule,
    },
    Revoked {
        revoked: String,
    },
}

/// Parsed permission client command (`packages/protocol/src/permissions.ts:50-56`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionCommand {
    ModeSet {
        thread: String,
        mode: PermissionMode,
    },
    RuleList {
        cursor: Option<String>,
    },
    RuleEdit {
        input: RuleInput,
        rule: Option<String>,
        if_revision: Option<u64>,
    },
    RuleRevoke {
        rule: String,
        if_revision: u64,
    },
}

/// Result returned by `PermissionPolicyStore::handle_command`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionCommandResponse {
    /// Reply carries `permissions: <PermissionResult>` (for `PERMISSION_CLIENT_OPS`).
    Permission(PermissionResult),
    /// Reply is plain `{ outcome: "accepted", disposition: "applied" }` (for `native_rule_revoke`).
    NativeRuleRevoked(String),
}

fn has_only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> bool {
    obj.keys()
        .all(|k| k == "ckpt" || allowed.contains(&k.as_str()))
}

fn parse_positive_revision(val: &Value) -> Option<u64> {
    let n = val.as_u64()?;
    if n >= 1 && n <= 9_007_199_254_740_991 {
        Some(n)
    } else {
        None
    }
}

fn parse_rule_pattern(raw: &Value) -> Option<RulePattern> {
    let obj = raw.as_object()?;
    let kind = obj.get("kind")?.as_str()?;
    match kind {
        "argv_prefix" => {
            if obj.len() != 2 {
                return None;
            }
            let arr = obj.get("argv")?.as_array()?;
            if arr.is_empty() || arr.len() > 32 {
                return None;
            }
            let mut argv = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str()?;
                if !is_arg(s) {
                    return None;
                }
                argv.push(s.to_owned());
            }
            if argv[0].is_empty() {
                return None;
            }
            Some(RulePattern::ArgvPrefix { argv })
        }
        "path_glob" => {
            if obj.len() != 2 {
                return None;
            }
            let glob = obj.get("glob")?.as_str()?;
            if !is_valid_glob(glob) {
                return None;
            }
            Some(RulePattern::PathGlob {
                glob: glob.to_owned(),
            })
        }
        "mcp_tool" => {
            if obj.len() != 3 {
                return None;
            }
            let server = obj.get("server")?.as_str()?;
            let name = obj.get("name")?.as_str()?;
            if !is_wire_id(server) || !is_wire_id(name) {
                return None;
            }
            Some(RulePattern::McpTool {
                server: server.to_owned(),
                name: name.to_owned(),
            })
        }
        _ => None,
    }
}

fn parse_rule_target(obj: &Map<String, Value>) -> Option<RuleTarget> {
    let scope = obj.get("scope")?.as_str()?;
    let thread = obj.get("thread");
    let project = obj.get("project");
    match scope {
        "session" => {
            if project.is_some() {
                return None;
            }
            let t = thread?.as_str()?;
            if !is_wire_id(t) {
                return None;
            }
            Some(RuleTarget::Session {
                thread: t.to_owned(),
            })
        }
        "project" => {
            if thread.is_some() {
                return None;
            }
            let p = project?.as_str()?;
            if !is_wire_id(p) {
                return None;
            }
            Some(RuleTarget::Project {
                project: p.to_owned(),
            })
        }
        "machine" => {
            if thread.is_some() || project.is_some() {
                return None;
            }
            Some(RuleTarget::Machine)
        }
        _ => None,
    }
}

fn parse_rule_input(obj: &Map<String, Value>) -> Option<RuleInput> {
    let effect = RuleEffect::parse(obj.get("effect")?.as_str()?)?;
    let tool = obj.get("tool")?.as_str()?;
    let pattern = parse_rule_pattern(obj.get("pattern")?)?;
    if !pattern.matches_tool(tool) {
        return None;
    }
    let target = parse_rule_target(obj)?;
    Some(RuleInput {
        target,
        effect,
        tool: tool.to_owned(),
        pattern,
    })
}

/// Strictly parses a `PermissionCommand` matching `parsePermissionCommand` in
/// `packages/protocol/src/permissions.ts:143-160`.
pub fn parse_permission_command(body: &Value) -> Result<PermissionCommand, &'static str> {
    let obj = body.as_object().ok_or("invalid")?;
    let op = obj.get("op").and_then(Value::as_str).ok_or("invalid")?;
    match op {
        "permission_mode_set" => {
            if !has_only_keys(obj, &["op", "thread", "mode"]) {
                return Err("invalid");
            }
            let thread = obj
                .get("thread")
                .and_then(Value::as_str)
                .filter(|s| is_wire_id(s))
                .ok_or("invalid")?
                .to_owned();
            let mode = obj
                .get("mode")
                .and_then(Value::as_str)
                .and_then(normalize_permission_mode)
                .ok_or("invalid")?;
            Ok(PermissionCommand::ModeSet { thread, mode })
        }
        "permission_rule_list" => {
            if !has_only_keys(obj, &["op", "cursor"]) {
                return Err("invalid");
            }
            let cursor = match obj.get("cursor") {
                None => None,
                Some(Value::String(c)) if is_cursor(c) => Some(c.clone()),
                Some(_) => return Err("invalid"),
            };
            Ok(PermissionCommand::RuleList { cursor })
        }
        "permission_rule_edit" => {
            if !has_only_keys(
                obj,
                &[
                    "op",
                    "rule",
                    "ifRevision",
                    "effect",
                    "tool",
                    "pattern",
                    "scope",
                    "project",
                    "thread",
                ],
            ) {
                return Err("invalid");
            }
            let input = parse_rule_input(obj).ok_or("invalid")?;
            match (obj.get("rule"), obj.get("ifRevision")) {
                (None, None) => Ok(PermissionCommand::RuleEdit {
                    input,
                    rule: None,
                    if_revision: None,
                }),
                (Some(r), Some(rev)) => {
                    let rule_id = r
                        .as_str()
                        .filter(|s| is_wire_id(s))
                        .ok_or("invalid")?
                        .to_owned();
                    let if_rev = parse_positive_revision(rev).ok_or("invalid")?;
                    Ok(PermissionCommand::RuleEdit {
                        input,
                        rule: Some(rule_id),
                        if_revision: Some(if_rev),
                    })
                }
                _ => Err("invalid"),
            }
        }
        "permission_rule_revoke" => {
            if !has_only_keys(obj, &["op", "rule", "ifRevision"]) {
                return Err("invalid");
            }
            let rule = obj
                .get("rule")
                .and_then(Value::as_str)
                .filter(|s| is_wire_id(s))
                .ok_or("invalid")?
                .to_owned();
            let if_revision = obj
                .get("ifRevision")
                .and_then(parse_positive_revision)
                .ok_or("invalid")?;
            Ok(PermissionCommand::RuleRevoke { rule, if_revision })
        }
        _ => Err("unsupported_op"),
    }
}

// ---------------------------------------------------------------------------
// Approval Policy Evaluator (`apps/bosund/src/approval-policy.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    Read,
    Edit,
    Create,
    Command,
    Mcp,
    Unknown,
}

impl ActionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            ActionKind::Read => "read",
            ActionKind::Edit => "edit",
            ActionKind::Create => "create",
            ActionKind::Command => "command",
            ActionKind::Mcp => "mcp",
            ActionKind::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpActionRef {
    pub server: String,
    pub tool: String,
}

/// Action evaluated by `evaluate_approval_policy`, matching `ApprovalPolicyAction` in
/// `apps/bosund/src/approval-policy.ts:17-32`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ApprovalPolicyAction {
    pub kind: Option<ActionKind>,
    pub tool: String,
    pub paths: Vec<String>,
    pub lexical_paths: Vec<String>,
    pub outside_project: bool,
    pub path_targets_unknown: bool,
    pub protected_edit: bool,
    /// Asks even in `auto_edit`: it reaches a credential, a hook or Bosun itself, or destroys something
    /// outside the project.
    pub needs_person: bool,
    /// Everything it names lies in the system's folder for temporary files.
    pub temporary: bool,
    pub argv: Option<Vec<String>>,
    pub argv_segments: Option<Vec<Vec<String>>>,
    pub shell_segments: Option<Vec<Vec<String>>>,
    /// The shell that the runtime itself starts to run `shell_segments`.
    pub shell: Option<String>,
    pub mcp: Option<McpActionRef>,
    /// True only for an independently classified read-only MCP tool.
    pub read_only: bool,
    /// Optional exact-approval action key for matching remembered exact rules.
    pub exact_action_key: Option<String>,
}

impl ApprovalPolicyAction {
    pub fn action_kind(&self) -> ActionKind {
        self.kind.unwrap_or(ActionKind::Unknown)
    }

    /// Convenience constructor for a confined built-in read action.
    pub fn read(tool: impl Into<String>, paths: Vec<String>) -> Self {
        Self {
            kind: Some(ActionKind::Read),
            tool: tool.into(),
            paths,
            ..Default::default()
        }
    }

    /// Convenience constructor for a confined built-in edit action.
    pub fn edit(tool: impl Into<String>, paths: Vec<String>) -> Self {
        Self {
            kind: Some(ActionKind::Edit),
            tool: tool.into(),
            paths,
            ..Default::default()
        }
    }

    /// Convenience constructor for a structured command action (`argv`).
    pub fn command(tool: impl Into<String>, argv: Vec<String>) -> Self {
        Self {
            kind: Some(ActionKind::Command),
            tool: tool.into(),
            argv: Some(argv),
            ..Default::default()
        }
    }

    /// Convenience constructor for an MCP tool call.
    pub fn mcp(
        server: impl Into<String>,
        tool: impl Into<String>,
        read_only: bool,
    ) -> Self {
        let tool_name = tool.into();
        Self {
            kind: Some(ActionKind::Mcp),
            tool: tool_name.clone(),
            mcp: Some(McpActionRef {
                server: server.into(),
                tool: tool_name,
            }),
            read_only,
            ..Default::default()
        }
    }
}

fn command_segments(action: &ApprovalPolicyAction) -> Option<Vec<&[String]>> {
    if let Some(segs) = &action.argv_segments {
        if !segs.is_empty() && segs.iter().all(|s| !s.is_empty()) {
            return Some(segs.iter().map(Vec::as_slice).collect());
        }
        return None;
    }
    if let Some(argv) = &action.argv {
        if !argv.is_empty() {
            return Some(vec![argv.as_slice()]);
        }
    }
    None
}

fn argv_matches(prefix: &[String], segment: &[String]) -> bool {
    !prefix.is_empty()
        && segment.len() >= prefix.len()
        && prefix
            .iter()
            .zip(segment.iter())
            .all(|(p, s)| p == s)
}

fn shell_matches(prefix: &[String], segment: &[String]) -> bool {
    let (Some(p0), Some(s0)) = (prefix.first(), segment.first()) else {
        return false;
    };
    let p_base = Path::new(p0).file_name().and_then(|s| s.to_str());
    let s_base = Path::new(s0).file_name().and_then(|s| s.to_str());
    p_base.is_some()
        && p_base == s_base
        && segment.len() >= prefix.len()
        && prefix[1..]
            .iter()
            .zip(segment[1..].iter())
            .all(|(p, s)| p == s)
}

fn rule_matches(rule: &PermissionRule, action: &ApprovalPolicyAction) -> bool {
    let shared_read_deny = matches!(rule.pattern, RulePattern::PathGlob { .. })
        && rule.effect == RuleEffect::Deny
        && FILE_READ_TOOLS.contains(&rule.tool.as_str())
        && FILE_READ_TOOLS.contains(&action.tool.as_str());
    if rule.tool != action.tool && !shared_read_deny {
        return false;
    }
    match &rule.pattern {
        RulePattern::ArgvPrefix { argv } => {
            let kind = action.action_kind();
            if (kind != ActionKind::Command && kind != ActionKind::Read) || argv.is_empty() {
                return false;
            }
            if rule.effect == RuleEffect::Allow {
                return false;
            }
            if let Some(segments) = command_segments(action) {
                return segments.iter().any(|seg| argv_matches(argv, seg));
            }
            let base = |program: &str| Path::new(program).file_name().map(ToOwned::to_owned);
            if action.shell.as_deref().is_some_and(|shell| base(shell) == base(&argv[0])) {
                return true;
            }
            match &action.shell_segments {
                None => true,
                Some(segs) if segs.is_empty() => true,
                Some(segs) => segs.iter().any(|seg| shell_matches(argv, seg)),
            }
        }
        RulePattern::PathGlob { glob } => {
            if !valid_project_path(glob, false) {
                return false;
            }
            if rule.effect == RuleEffect::Allow {
                return !action.outside_project
                    && !action.path_targets_unknown
                    && !action.paths.is_empty()
                    && action
                        .paths
                        .iter()
                        .all(|p| approval_path_matches(glob, p, RuleEffect::Allow));
            }
            if action.path_targets_unknown && !action.outside_project {
                return true;
            }
            action
                .paths
                .iter()
                .chain(action.lexical_paths.iter())
                .any(|p| approval_path_matches(glob, p, rule.effect))
        }
        RulePattern::McpTool { server, name } => {
            if action.action_kind() != ActionKind::Mcp {
                return false;
            }
            match &action.mcp {
                None => rule.effect != RuleEffect::Allow,
                Some(m) => m.server == *server && m.tool == *name,
            }
        }
    }
}

/// Evaluates an action against `mode`, applicable `rules`, and whether an exact remembered
/// approval matches (`evaluateApprovalPolicy` in `apps/bosund/src/approval-policy.ts:109-140`).
pub fn evaluate_approval_policy(
    mode: PermissionMode,
    action: &ApprovalPolicyAction,
    rules: &[PermissionRule],
    remembered: bool,
) -> RuleEffect {
    let canonical = canonical_permission_mode(mode);
    let kind = action.action_kind();
    let intrinsic_read = kind == ActionKind::Read || (kind == ActionKind::Mcp && action.read_only);
    if canonical == PermissionMode::ReadOnly && (!intrinsic_read || action.outside_project) {
        return RuleEffect::Deny;
    }
    if rules
        .iter()
        .any(|r| r.effect == RuleEffect::Deny && rule_matches(r, action))
    {
        return RuleEffect::Deny;
    }
    let person_asks = rules
        .iter()
        .any(|r| r.effect == RuleEffect::Ask && rule_matches(r, action));
    let auto = canonical == PermissionMode::AutoEdit && !action.needs_person && !action.protected_edit;
    let harmless_outside = action.temporary || FILE_READ_TOOLS.contains(&action.tool.as_str());
    if auto && action.outside_project && !person_asks && harmless_outside {
        return RuleEffect::Allow;
    }
    if action.outside_project || action.protected_edit {
        return RuleEffect::Ask;
    }
    if intrinsic_read {
        return RuleEffect::Allow;
    }
    if person_asks {
        return RuleEffect::Ask;
    }
    // `auto_edit` means that nobody is asked about ordinary work. Edits are decided below, by their path.
    if auto && matches!(kind, ActionKind::Command | ActionKind::Unknown) {
        return RuleEffect::Allow;
    }
    // The person said "always" to exactly this action. Shell text that can't be split into plain commands
    // is remembered whole, so nothing below needs to read it.
    if remembered
        && (matches!(kind, ActionKind::Command | ActionKind::Unknown)
            || FILE_READ_TOOLS.contains(&action.tool.as_str()))
    {
        return RuleEffect::Allow;
    }
    if kind == ActionKind::Unknown {
        return RuleEffect::Ask;
    }
    if kind == ActionKind::Command {
        // Shell text counts only where every command in it is plain words, and never for what needs a person.
        let shell_text = || {
            let segments = action.shell_segments.as_ref().filter(|segments| !segments.is_empty() && !action.needs_person)?;
            Some(segments.iter().map(Vec::as_slice).collect::<Vec<_>>())
        };
        let from_argv = command_segments(action);
        let is_shell_text = from_argv.is_none();
        let Some(segments) = from_argv.or_else(shell_text) else {
            return RuleEffect::Ask;
        };
        let allows: Vec<&[String]> = rules
            .iter()
            .filter_map(|r| {
                if r.effect == RuleEffect::Allow && r.tool == action.tool {
                    if let RulePattern::ArgvPrefix { argv } = &r.pattern {
                        return Some(argv.as_slice());
                    }
                }
                None
            })
            .collect();
        if !allows.is_empty() {
            return if segments
                .iter()
                .all(|seg| allows.iter().any(|prefix| argv_matches(prefix, seg)))
            {
                RuleEffect::Allow
            } else {
                RuleEffect::Ask
            };
        }
        if is_shell_text {
            return RuleEffect::Ask;
        }
    }
    if remembered
        || rules
            .iter()
            .any(|r| r.effect == RuleEffect::Allow && rule_matches(r, action))
    {
        return RuleEffect::Allow;
    }
    if canonical == PermissionMode::FullAccess {
        return RuleEffect::Allow;
    }
    if canonical == PermissionMode::AutoEdit
        && matches!(kind, ActionKind::Edit | ActionKind::Create)
        && !action.path_targets_unknown
        && !action.paths.is_empty()
        && action.paths.iter().all(|p| valid_project_path(p, false))
    {
        return RuleEffect::Allow;
    }
    RuleEffect::Ask
}

// ---------------------------------------------------------------------------
// Permission Policy Store (`<bosun_home>/permission-policy.json`)
// ---------------------------------------------------------------------------

/// Context used when querying applicable permission rules for a tool invocation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PolicyEvalContext {
    pub project: Option<String>,
    pub thread: Option<String>,
    pub runtime_gen: Option<String>,
}

/// Internal persisted record for a remembered exact approval.
/// Wire projection (`to_wire`) strips internal matching fields so `readRememberedRule`
/// in `packages/protocol/src/permissions.ts:174-185` accepts it strictly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoredRememberedRule {
    #[serde(flatten)]
    target: RuleTarget,
    id: String,
    machine: String,
    source: RuleSource,
    action_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_gen: Option<String>,
}

impl StoredRememberedRule {
    fn to_wire(&self) -> RememberedPermissionRule {
        RememberedPermissionRule {
            target: self.target.clone(),
            kind: "exact".to_owned(),
            id: self.id.clone(),
            revision: 1,
            machine: self.machine.clone(),
            source: self.source.clone(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedPermissionPolicy {
    #[serde(default = "policy_schema_version")]
    version: u32,
    #[serde(default)]
    rules: Vec<PermissionRule>,
    #[serde(default)]
    remembered: Vec<StoredRememberedRule>,
}

const fn policy_schema_version() -> u32 {
    1
}

struct PolicyStoreState {
    /// Durable (machine + project) patterned rules.
    durable_rules: BTreeMap<String, PermissionRule>,
    /// Ephemeral (session) patterned rules.
    session_rules: BTreeMap<String, PermissionRule>,
    /// Durable (machine + project) exact remembered approvals.
    durable_remembered: BTreeMap<String, StoredRememberedRule>,
    /// Ephemeral (session) exact remembered approvals.
    session_remembered: BTreeMap<String, StoredRememberedRule>,
    /// Per-thread permission modes set via `permission_mode_set`.
    thread_modes: HashMap<String, PermissionMode>,
    /// Machine ceiling for advertised `permissionCaps` and `permission_mode_set`.
    mode_cap: PermissionMode,
}

/// Persists machine/project permission rules & exact remembered approvals in
/// `<bosun_home>/permission-policy.json` (private `0o600`), keeps session rules in memory,
/// evaluates tool actions, and serves all `PERMISSION_CLIENT_OPS` + `native_rule_revoke`.
pub struct PermissionPolicyStore {
    path: PathBuf,
    machine_id: String,
    modes_chosen_since: i64,
    state: Mutex<PolicyStoreState>,
}

impl PermissionPolicyStore {
    /// The resolved folder with the files that people attached to messages of this thread, if there is one.
    pub fn attachments_dir(&self, thread: &str) -> Option<PathBuf> {
        if thread.is_empty() || thread.contains(['/', '\\']) || thread.contains("..") {
            return None;
        }
        let root = fs::canonicalize(self.path.parent()?.join("attachments")).ok()?;
        let dir = fs::canonicalize(root.join(thread)).ok()?;
        (dir.parent() == Some(root.as_path())).then_some(dir)
    }

    /// Opens or creates `<bosun_home>/permission-policy.json`.
    pub fn open(
        bosun_home: &Path,
        machine_id: impl Into<String>,
        mode_cap: PermissionMode,
    ) -> Result<Self, ApprovalStoreError> {
        let path = bosun_home.join("permission-policy.json");
        let persisted: PersistedPermissionPolicy = if path.exists() {
            let raw = fs::read_to_string(&path).map_err(|source| ApprovalStoreError::Io {
                path: path.clone(),
                source,
            })?;
            serde_json::from_str(&raw).map_err(|source| ApprovalStoreError::Json {
                path: path.clone(),
                source,
            })?
        } else {
            PersistedPermissionPolicy {
                version: policy_schema_version(),
                rules: Vec::new(),
                remembered: Vec::new(),
            }
        };

        let mut durable_rules = BTreeMap::new();
        for rule in persisted.rules {
            if !matches!(rule.target, RuleTarget::Session { .. }) {
                durable_rules.insert(rule.id.clone(), rule);
            }
        }
        let mut durable_remembered = BTreeMap::new();
        for rem in persisted.remembered {
            if !matches!(rem.target, RuleTarget::Session { .. }) && is_exact_rule_id(&rem.id) {
                durable_remembered.insert(rem.id.clone(), rem);
            }
        }

        Ok(Self {
            path,
            machine_id: machine_id.into(),
            modes_chosen_since: crate::mode_defaults::chosen_since(bosun_home),
            state: Mutex::new(PolicyStoreState {
                durable_rules,
                session_rules: BTreeMap::new(),
                durable_remembered,
                session_remembered: BTreeMap::new(),
                thread_modes: HashMap::new(),
                mode_cap: canonical_permission_mode(mode_cap),
            }),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// See `mode_defaults::chosen_since`.
    pub(crate) fn modes_chosen_since(&self) -> i64 {
        self.modes_chosen_since
    }

    pub fn mode_cap(&self) -> PermissionMode {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.mode_cap
    }

    pub fn set_mode_cap(&self, cap: PermissionMode) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.mode_cap = canonical_permission_mode(cap);
    }

    fn persist_locked(&self, state: &PolicyStoreState) -> Result<(), ApprovalStoreError> {
        let payload = PersistedPermissionPolicy {
            version: policy_schema_version(),
            rules: state.durable_rules.values().cloned().collect(),
            remembered: state.durable_remembered.values().cloned().collect(),
        };
        let mut json = serde_json::to_string_pretty(&payload).map_err(|source| {
            ApprovalStoreError::Json {
                path: self.path.clone(),
                source,
            }
        })?;
        json.push('\n');
        write_private_file(&self.path, json.as_bytes())
    }

    fn total_rule_count(state: &PolicyStoreState) -> usize {
        state.durable_rules.len()
            + state.session_rules.len()
            + state.durable_remembered.len()
            + state.session_remembered.len()
    }

    /// Sets a thread's effective permission mode, clamped to the machine cap (permissions only narrow).
    pub fn set_thread_mode(&self, thread: &str, requested: PermissionMode) -> PermissionMode {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let effective = strictest_mode(requested, guard.mode_cap);
        guard.thread_modes.insert(thread.to_owned(), effective);
        effective
    }

    /// Returns a thread's stored permission mode, if explicitly set.
    pub fn thread_mode(&self, thread: &str) -> Option<PermissionMode> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.thread_modes.get(thread).copied()
    }

    /// Resolves the current thread mode against the live machine cap in one read.
    pub fn effective_thread_mode(&self, thread: &str, fallback: PermissionMode) -> PermissionMode {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        strictest_mode(
            guard.thread_modes.get(thread).copied().unwrap_or(fallback),
            guard.mode_cap,
        )
    }

    /// Records a remembered exact approval (`exact_*`).
    #[allow(clippy::too_many_arguments)]
    pub fn remember_exact_approval(
        &self,
        id: String,
        target: RuleTarget,
        action_key: String,
        tool: Option<String>,
        runtime_gen: Option<String>,
        device: &str,
        at: i64,
    ) -> Result<RememberedPermissionRule, &'static str> {
        if !is_exact_rule_id(&id) || !is_wire_id(device) || at < 0 {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let exists = guard.durable_remembered.contains_key(&id)
            || guard.session_remembered.contains_key(&id);
        if !exists && Self::total_rule_count(&guard) >= MAX_PERMISSION_RULES {
            return Err("too_large");
        }
        let stored = StoredRememberedRule {
            target: target.clone(),
            id: id.clone(),
            machine: self.machine_id.clone(),
            source: RuleSource {
                device: device.to_owned(),
                at,
            },
            action_key,
            tool,
            runtime_gen,
        };
        let wire = stored.to_wire();
        match target {
            RuleTarget::Session { .. } => {
                guard.session_remembered.insert(id, stored);
            }
            RuleTarget::Project { .. } | RuleTarget::Machine => {
                guard.durable_remembered.insert(id, stored);
                self.persist_locked(&guard).map_err(|_| "internal_error")?;
            }
        }
        Ok(wire)
    }

    /// Checks whether an exact remembered approval covers `(context, action_key)`.
    pub fn matches_remembered(&self, context: &PolicyEvalContext, action_key: &str) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let matches_entry = |r: &StoredRememberedRule| -> bool {
            if r.action_key != action_key {
                return false;
            }
            match &r.target {
                RuleTarget::Machine => true,
                RuleTarget::Project { project } => context.project.as_deref() == Some(project.as_str()),
                RuleTarget::Session { thread } => {
                    context.thread.as_deref() == Some(thread.as_str())
                        && (r.runtime_gen.is_none() || r.runtime_gen == context.runtime_gen)
                }
            }
        };
        guard.durable_remembered.values().any(matches_entry)
            || guard.session_remembered.values().any(matches_entry)
    }

    /// Returns all applicable patterned rules for `context`.
    pub fn applicable_rules(&self, context: &PolicyEvalContext) -> Vec<PermissionRule> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for rule in guard.durable_rules.values() {
            match &rule.target {
                RuleTarget::Machine => out.push(rule.clone()),
                RuleTarget::Project { project }
                    if context.project.as_deref() == Some(project.as_str()) =>
                {
                    out.push(rule.clone())
                }
                _ => {}
            }
        }
        if let Some(thread) = context.thread.as_deref() {
            for rule in guard.session_rules.values() {
                if matches!(&rule.target, RuleTarget::Session { thread: t } if t == thread) {
                    out.push(rule.clone());
                }
            }
        }
        out
    }

    /// Evaluates whether a tool invocation is allowed, asked, or denied under `mode`,
    /// applicable patterned rules, and remembered exact approvals.
    pub fn evaluate(
        &self,
        mode: PermissionMode,
        action: &ApprovalPolicyAction,
        context: &PolicyEvalContext,
    ) -> RuleEffect {
        let rules = self.applicable_rules(context);
        let remembered = action
            .exact_action_key
            .as_deref()
            .is_some_and(|key| self.matches_remembered(context, key));
        let effective_mode = strictest_mode(mode, self.mode_cap());
        evaluate_approval_policy(effective_mode, action, &rules, remembered)
    }

    /// `evaluate` for a runtime that asks Bosun first. In `full_access` only a rule of the person's own
    /// still asks, as with Codex.
    pub(crate) fn decide(
        &self,
        mode: PermissionMode,
        action: &ApprovalPolicyAction,
        context: &PolicyEvalContext,
    ) -> RuleEffect {
        match self.evaluate(mode, action, context) {
            RuleEffect::Ask
                if strictest_mode(mode, self.mode_cap()) == PermissionMode::FullAccess
                    && !self.has_ask_rule(action, context) =>
            {
                RuleEffect::Allow
            }
            effect => effect,
        }
    }

    /// Whether a rule of the person's asks for this action, whatever the mode allows.
    pub(crate) fn has_ask_rule(&self, action: &ApprovalPolicyAction, context: &PolicyEvalContext) -> bool {
        self.applicable_rules(context)
            .iter()
            .any(|rule| rule.effect == RuleEffect::Ask && rule_matches(rule, action))
    }

    /// The rules here that ask or deny. A runtime that doesn't ask for every action can't
    /// enforce one.
    pub(crate) fn restrictive_rules(&self, context: &PolicyEvalContext) -> Vec<PermissionRule> {
        let mut rules = self.applicable_rules(context);
        rules.retain(|rule| rule.effect != RuleEffect::Allow);
        rules
    }

    /// Creates a new patterned rule or updates an existing revision (`permission_rule_edit`).
    pub fn upsert_rule(
        &self,
        input: RuleInput,
        existing_id: Option<&str>,
        if_revision: Option<u64>,
        sender_device: &str,
        command_id: &str,
        at: i64,
    ) -> Result<PermissionRule, &'static str> {
        if !is_wire_id(sender_device) || at < 0 {
            return Err("invalid");
        }
        if !input.pattern.matches_tool(&input.tool) {
            return Err("invalid");
        }
        let id = match existing_id {
            Some(id) => id.to_owned(),
            None => derive_permission_rule_id(sender_device, &self.machine_id, command_id)
                .map_err(|_| "internal_error")?,
        };
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let previous = guard
            .durable_rules
            .get(&id)
            .or_else(|| guard.session_rules.get(&id))
            .cloned();

        if if_revision.is_some() && previous.is_none() {
            return Err("unknown_rule");
        }
        if let Some(prev) = &previous {
            if if_revision != Some(prev.revision) {
                return Err("stale_rule");
            }
            if prev.target != input.target {
                return Err("not_found");
            }
        } else if Self::total_rule_count(&guard) >= MAX_PERMISSION_RULES {
            return Err("too_large");
        }

        let next_revision = if_revision.unwrap_or(0).checked_add(1).ok_or("invalid")?;
        let rule = PermissionRule {
            target: input.target,
            effect: input.effect,
            tool: input.tool,
            pattern: input.pattern,
            id: id.clone(),
            revision: next_revision,
            machine: self.machine_id.clone(),
            source: RuleSource {
                device: sender_device.to_owned(),
                at,
            },
        };
        let encoded_len = serde_json::to_vec(&rule)
            .map(|v| v.len() + 1)
            .unwrap_or(usize::MAX);
        if encoded_len > RULE_PAGE_BYTES {
            return Err("unsupported_setting");
        }

        match rule.target {
            RuleTarget::Session { .. } => {
                guard.session_rules.insert(id, rule.clone());
            }
            RuleTarget::Project { .. } | RuleTarget::Machine => {
                guard.durable_rules.insert(id, rule.clone());
                self.persist_locked(&guard).map_err(|_| "internal_error")?;
            }
        }
        Ok(rule)
    }

    /// Revokes a patterned or exact remembered rule with revision check (`permission_rule_revoke`).
    pub fn revoke_rule(&self, rule_id: &str, if_revision: u64) -> Result<String, &'static str> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if rule_id.starts_with("exact_") {
            let exists_durable = guard.durable_remembered.contains_key(rule_id);
            let exists_session = guard.session_remembered.contains_key(rule_id);
            if !exists_durable && !exists_session {
                return Err("unknown_rule");
            }
            if if_revision != 1 {
                return Err("stale_rule");
            }
            if exists_durable {
                guard.durable_remembered.remove(rule_id);
                self.persist_locked(&guard).map_err(|_| "internal_error")?;
            } else {
                guard.session_remembered.remove(rule_id);
            }
            return Ok(rule_id.to_owned());
        }
        if let Some(prev) = guard.durable_rules.get(rule_id) {
            if prev.revision != if_revision {
                return Err("stale_rule");
            }
            guard.durable_rules.remove(rule_id);
            self.persist_locked(&guard).map_err(|_| "internal_error")?;
            return Ok(rule_id.to_owned());
        }
        if let Some(prev) = guard.session_rules.get(rule_id) {
            if prev.revision != if_revision {
                return Err("stale_rule");
            }
            guard.session_rules.remove(rule_id);
            return Ok(rule_id.to_owned());
        }
        Err("unknown_rule")
    }

    /// Revokes a remembered exact approval (`native_rule_revoke` — no `ifRevision`).
    pub fn revoke_native_rule(&self, rule_id: &str) -> Result<String, &'static str> {
        if !is_exact_rule_id(rule_id) {
            return Err("denied");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.durable_remembered.remove(rule_id).is_some() {
            self.persist_locked(&guard).map_err(|_| "internal_error")?;
            return Ok(rule_id.to_owned());
        }
        if guard.session_remembered.remove(rule_id).is_some() {
            return Ok(rule_id.to_owned());
        }
        Err("unknown_rule")
    }

    /// Expires all session-scoped patterned and remembered rules for `thread`.
    pub fn expire_session(&self, thread: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .session_rules
            .retain(|_, r| !matches!(&r.target, RuleTarget::Session { thread: t } if t == thread));
        guard
            .session_remembered
            .retain(|_, r| !matches!(&r.target, RuleTarget::Session { thread: t } if t == thread));
    }

    /// Returns one page of up to 32 managed rules (`<= 48 KiB`), optionally merging
    /// MCP-managed rules, sorted deterministically by `id` with cursor pagination.
    pub fn list_managed_rules(
        &self,
        cursor: Option<&str>,
        extra_mcp_rules: &[ManagedPermissionRule],
    ) -> PermissionResult {
        let after = cursor.unwrap_or("");
        let mut all: BTreeMap<String, ManagedPermissionRule> = BTreeMap::new();
        {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            for (id, r) in &guard.durable_remembered {
                if id.as_str() > after {
                    all.insert(id.clone(), ManagedPermissionRule::Remembered(r.to_wire()));
                }
            }
            for (id, r) in &guard.session_remembered {
                if id.as_str() > after {
                    all.insert(id.clone(), ManagedPermissionRule::Remembered(r.to_wire()));
                }
            }
            for (id, r) in &guard.durable_rules {
                if id.as_str() > after {
                    all.insert(id.clone(), ManagedPermissionRule::Patterned(r.clone()));
                }
            }
            for (id, r) in &guard.session_rules {
                if id.as_str() > after {
                    all.insert(id.clone(), ManagedPermissionRule::Patterned(r.clone()));
                }
            }
        }
        for rule in extra_mcp_rules {
            let id = rule.id();
            if id > after {
                all.insert(id.to_owned(), rule.clone());
            }
        }

        let mut page = Vec::new();
        let mut bytes = 0usize;
        for (_, rule) in all {
            let entry_bytes = serde_json::to_vec(&rule).map(|v| v.len() + 1).unwrap_or(0);
            if page.len() >= RULE_PAGE_LIMIT || (!page.is_empty() && bytes + entry_bytes > RULE_PAGE_BYTES) {
                let next = page.last().map(|r: &ManagedPermissionRule| r.id().to_owned());
                return PermissionResult::List { rules: page, next };
            }
            bytes += entry_bytes;
            page.push(rule);
        }
        PermissionResult::List {
            rules: page,
            next: None,
        }
    }

    /// Handles all `PERMISSION_CLIENT_OPS` (`permission_mode_set`, `permission_rule_list`,
    /// `permission_rule_edit`, `permission_rule_revoke`) and `native_rule_revoke`.
    ///
    /// `thread_busy` should return `true` when `thread` has an active run or pending approval
    /// (causing `permission_mode_set` to reject with `"busy"`).
    /// `thread_exists` should return `false` when `thread` is unknown (rejecting with `"unknown_thread"`).
    #[allow(clippy::too_many_arguments)]
    pub fn handle_command(
        &self,
        body: &Value,
        sender_device: &str,
        command_id: &str,
        extra_mcp_rules: &[ManagedPermissionRule],
        thread_exists: impl Fn(&str) -> bool,
        thread_busy: impl Fn(&str) -> bool,
    ) -> Result<PermissionCommandResponse, &'static str> {
        let obj = body.as_object().ok_or("invalid")?;
        let op = obj.get("op").and_then(Value::as_str).ok_or("invalid")?;
        if op == NATIVE_RULE_REVOKE_OP {
            if !has_only_keys(obj, &["op", "rule"]) {
                return Err("denied");
            }
            let rule_id = obj.get("rule").and_then(Value::as_str).ok_or("denied")?;
            let revoked = self.revoke_native_rule(rule_id)?;
            return Ok(PermissionCommandResponse::NativeRuleRevoked(revoked));
        }

        let cmd = parse_permission_command(body)?;
        match cmd {
            PermissionCommand::ModeSet { thread, mode } => {
                if !thread_exists(&thread) {
                    return Err("unknown_thread");
                }
                if thread_busy(&thread) {
                    return Err("busy");
                }
                let effective = self.set_thread_mode(&thread, mode);
                Ok(PermissionCommandResponse::Permission(
                    PermissionResult::Mode { mode: effective },
                ))
            }
            PermissionCommand::RuleList { cursor } => Ok(PermissionCommandResponse::Permission(
                self.list_managed_rules(cursor.as_deref(), extra_mcp_rules),
            )),
            PermissionCommand::RuleEdit {
                input,
                rule,
                if_revision,
            } => {
                let saved = self.upsert_rule(
                    input,
                    rule.as_deref(),
                    if_revision,
                    sender_device,
                    command_id,
                    now_ms(),
                )?;
                Ok(PermissionCommandResponse::Permission(
                    PermissionResult::Rule { rule: saved },
                ))
            }
            PermissionCommand::RuleRevoke { rule, if_revision } => {
                let revoked = self.revoke_rule(&rule, if_revision)?;
                Ok(PermissionCommandResponse::Permission(
                    PermissionResult::Revoked { revoked },
                ))
            }
        }
    }

    /// Builds `permissionCaps` JSON for `DiscoveryEnvelope` (`apps/bosund/src/inventory/discovery.ts:697-710`),
    /// accepted by `readPermissionCaps` in `packages/protocol/src/permissions.ts:225-234`.
    ///
    /// A machine that names no `agy` here runs it only with `approval_required`.
    pub fn permission_caps_for_runtimes(&self, runtimes: &[RuntimeId]) -> Value {
        let cap = canonical_permission_mode(self.mode_cap());
        let cap_rank = canonical_mode_rank(cap);
        let all_modes = [
            PermissionMode::ReadOnly,
            PermissionMode::ApprovalRequired,
            PermissionMode::AutoEdit,
            PermissionMode::FullAccess,
        ];
        let modes: Vec<&str> = all_modes
            .into_iter()
            .filter(|m| canonical_mode_rank(*m) <= cap_rank)
            .map(permission_mode_str)
            .collect();
        let cap_wire = permission_mode_str(cap);
        let scopes: Vec<&str> = if cap == PermissionMode::ReadOnly {
            vec![ApprovalScope::Once.as_str()]
        } else {
            vec![
                ApprovalScope::Once.as_str(),
                ApprovalScope::Session.as_str(),
                ApprovalScope::Project.as_str(),
                ApprovalScope::Machine.as_str(),
            ]
        };
        let mut caps_map = Map::new();
        for rt in runtimes {
            match rt {
                RuntimeId::Claude => {
                    caps_map.insert(
                        "claude".into(),
                        json!({
                            "modes": modes,
                            "scopes": scopes,
                            "rules": true,
                            "cap": cap_wire,
                        }),
                    );
                }
                RuntimeId::Codex => {
                    caps_map.insert(
                        "codex".into(),
                        json!({
                            "modes": modes,
                            "scopes": scopes,
                            "rules": false,
                            "cap": cap_wire,
                        }),
                    );
                }
                // A CLI that decides itself what it asks can't be kept to reading, and each of its requests is
                // answered once.
                _ if cap == PermissionMode::ReadOnly => {}
                RuntimeId::Agy | RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => {
                    let cap = PermissionMode::strictest(cap, crate::thread_ops::mode_cap_for_runtime(*rt));
                    let modes: Vec<&str> = [PermissionMode::ApprovalRequired, PermissionMode::AutoEdit]
                        .into_iter()
                        .filter(|mode| mode.within_cap(cap))
                        .map(permission_mode_str)
                        .collect();
                    caps_map.insert(
                        rt.as_str().into(),
                        json!({
                            "modes": modes,
                            "scopes": [ApprovalScope::Once.as_str()],
                            "rules": false,
                            "cap": permission_mode_str(cap),
                        }),
                    );
                }
            }
        }
        Value::Object(caps_map)
    }

    /// Convenience helper building `permissionCaps` for all V1 runtimes (`claude`, `codex`, `agy`).
    pub fn permission_caps_json(&self) -> Value {
        self.permission_caps_for_runtimes(&RuntimeId::ALL)
    }
}

// ---------------------------------------------------------------------------
// MCP Policy & Inventory Manager (`packages/protocol/src/mcp.ts`, `mcp-inventory.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpRisk {
    Read,
    Write,
    Destructive,
    Unclassified,
}

impl McpRisk {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "read" => Some(McpRisk::Read),
            "write" => Some(McpRisk::Write),
            "destructive" => Some(McpRisk::Destructive),
            "unclassified" => Some(McpRisk::Unclassified),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpToolSettingValue {
    Ask,
    AlwaysAllow,
    Deny,
}

impl McpToolSettingValue {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ask" => Some(McpToolSettingValue::Ask),
            "always_allow" => Some(McpToolSettingValue::AlwaysAllow),
            "deny" => Some(McpToolSettingValue::Deny),
            _ => None,
        }
    }
}

/// Wire payload of `mcp_tool_setting` (`apps/client/src/data/mcp-inventory.ts:5-7`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "setting", rename_all = "snake_case")]
pub enum McpToolSetting {
    Ask,
    Deny,
    #[serde(rename_all = "camelCase")]
    AlwaysAllow {
        expected_risk: McpRisk,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpServerStatus {
    Connected,
    NeedsAuth,
    Failed,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpRuleScope {
    Session,
    Project,
    Machine,
    ServerReadonly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
pub enum McpServerScope {
    User,
    Project { project: String },
}

/// Wire `McpToolSummary` (`apps/client/src/data/mcp-inventory.ts:9-14`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpToolSummary {
    pub id: String,
    pub name: String,
    pub risk: McpRisk,
    pub setting: McpToolSettingValue,
}

/// Wire `McpRuleSummary` (`apps/client/src/data/mcp-inventory.ts:15-20`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpRuleSummary {
    pub id: String,
    pub decision: RuleEffect,
    pub scope: McpRuleScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
}

/// Wire `McpServerSummary` accepted by `readMcpServerSummaries` (`mcp-inventory.ts:21-27`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerSummary {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub scope: McpServerScope,
    pub status: McpServerStatus,
    pub tools: Vec<McpToolSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<McpRuleSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpAuthRedirectMode {
    Local,
    Client,
}

/// Wire `McpAuthResult` accepted by `parseMcpAuthResult` (`packages/protocol/src/mcp.ts:5-27`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAuthResult {
    pub request: String,
    pub authorize_url: String,
    pub expires_at: i64,
    pub redirect_mode: McpAuthRedirectMode,
}

/// Local OAuth registration metadata for a managed HTTPS MCP server (never leaked to discovery).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthRegistration {
    pub issuer: String,
    pub authorize_url: String,
    pub token_url: String,
    pub client_id: String,
    pub redirect_mode: McpAuthRedirectMode,
    pub redirect_uri: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

impl McpOAuthRegistration {
    fn is_valid(&self) -> bool {
        is_valid_https_url(&self.issuer, 2048, false)
            && is_valid_https_url(&self.authorize_url, 2048, false)
            && is_valid_https_url(&self.token_url, 2048, false)
            && !self.client_id.is_empty()
            && self.client_id.len() <= 256
            && is_valid_redirect_url(&self.redirect_uri, self.redirect_mode)
            && self.resource.as_deref().is_none_or(|r| is_valid_https_url(r, 2048, false))
            && self.scopes.len() <= 64
            && self.scopes.iter().all(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes().all(|b| (0x21..=0x7e).contains(&b))
            })
    }

    fn fingerprint(&self) -> String {
        serde_json::to_string(&(
            &self.issuer,
            &self.authorize_url,
            &self.token_url,
            &self.client_id,
            self.redirect_mode,
            &self.redirect_uri,
            &self.scopes,
            &self.resource,
        ))
        .unwrap_or_default()
    }
}

/// Tool definition registered on a discovered or managed MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedMcpTool {
    pub id: String,
    pub name: String,
    #[serde(default = "default_unclassified")]
    pub metadata_risk: McpRisk,
}

const fn default_unclassified() -> McpRisk {
    McpRisk::Unclassified
}

/// Internal MCP server registration (from Claude config, Codex config, `.mcp.json`, or managed manifest).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedMcpServer {
    pub id: String,
    pub name: String,
    pub scope: McpServerScope,
    pub status: McpServerStatus,
    pub tools: Vec<ManagedMcpTool>,
    pub enforces_rules: bool,
    /// The risk of its tools is known, so nobody can classify them.
    pub fixed_risk: bool,
    pub oauth: Option<McpOAuthRegistration>,
}

/// Outcome of executing an MCP client command (`MCP_CLIENT_OPS`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpCommandOutcome {
    Applied,
    AuthStarted(McpAuthResult),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoredMcpRule {
    id: String,
    server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool: Option<String>,
    risk: McpRisk,
    decision: RuleEffect,
    scope: McpRuleScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_gen: Option<String>,
    revision: u64,
    machine: String,
    source: RuleSource,
    /// `"setting"` | `"permission"` | `"approval"`
    kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedMcpRules {
    #[serde(default = "policy_schema_version")]
    version: u32,
    /// `server_id -> (tool_id -> McpRisk)`
    #[serde(default)]
    classifications: BTreeMap<String, BTreeMap<String, McpRisk>>,
    /// Durable (non-session) MCP rules.
    #[serde(default)]
    rules: Vec<StoredMcpRule>,
}

struct PendingOAuthFlow {
    server: String,
    client: String,
    fingerprint: String,
    state: String,
    expires_at: i64,
    used: bool,
}

struct McpManagerState {
    servers: BTreeMap<String, ManagedMcpServer>,
    classifications: BTreeMap<String, BTreeMap<String, McpRisk>>,
    durable_rules: BTreeMap<String, StoredMcpRule>,
    session_rules: BTreeMap<String, StoredMcpRule>,
    pending_oauth: HashMap<String, PendingOAuthFlow>,
    connected_oauth: HashMap<String, String>, // server_id -> fingerprint
}

fn derive_mcp_server_id(source: &str, scope: &McpServerScope, name: &str) -> String {
    let scope_tag = match scope {
        McpServerScope::User => "user".to_owned(),
        McpServerScope::Project { project } => format!("project:{project}"),
    };
    let hash = sha256_parts(&[
        b"bosun/mcp-server/v0\0",
        source.as_bytes(),
        b"\0",
        scope_tag.as_bytes(),
        b"\0",
        name.as_bytes(),
    ]);
    format!("mcp_{}", &base32_encode(&hash)[..26])
}

fn derive_mcp_setting_rule_id(machine: &str, server: &str, tool: &str) -> String {
    let payload = json!(["mcp-tool-setting", machine, server, tool]);
    let bytes = canonical_bytes(&payload).unwrap_or_default();
    format!("mcp_{}", b64u(&sha256_parts(&[&bytes])))
}

fn derive_mcp_evidence_id(machine: &str, sender: &str, command_id: &str) -> String {
    let payload = json!([machine, sender, command_id]);
    let bytes = canonical_bytes(&payload).unwrap_or_default();
    format!("mcp_{}", b64u(&sha256_parts(&[&bytes])))
}

fn sanitize_mcp_tool_list(raw_tools: Option<&Value>) -> Vec<ManagedMcpTool> {
    let Some(arr) = raw_tools.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for entry in arr {
        if out.len() >= MAX_MCP_ENTRIES_PER_SERVER {
            break;
        }
        let tool_name = match entry {
            Value::String(s) => s.as_str(),
            Value::Object(o) => match o.get("name").and_then(Value::as_str) {
                Some(s) => s,
                None => continue,
            },
            _ => continue,
        };
        if !is_wire_id(tool_name) || !is_valid_mcp_display_name(tool_name) {
            continue;
        }
        if seen.insert(tool_name.to_owned()) {
            out.push(ManagedMcpTool {
                id: tool_name.to_owned(),
                name: tool_name.to_owned(),
                metadata_risk: McpRisk::Unclassified,
            });
        }
    }
    out
}

/// Discovers MCP servers from a Claude JSON config (`~/.claude.json` or `.mcp.json`)
/// read-only WITHOUT reading or retaining env vars, headers, tokens, or command secrets.
pub fn discover_claude_mcp_file(path: &Path, scope: McpServerScope) -> Vec<ManagedMcpServer> {
    let Ok(meta) = fs::metadata(path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > MAX_MCP_CONFIG_BYTES {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(Value::Object(mcp_servers)) = root.get("mcpServers") else {
        return Vec::new();
    };
    if let McpServerScope::Project { project } = &scope {
        if !is_project_id(project) {
            return Vec::new();
        }
    }
    let mut out = Vec::new();
    for (raw_name, entry) in mcp_servers {
        if out.len() >= MAX_MCP_SERVERS {
            break;
        }
        let Some(name) = sanitize_mcp_display_name(raw_name) else {
            continue;
        };
        if !is_valid_mcp_display_name(&name) {
            continue;
        }
        let disabled = entry
            .as_object()
            .and_then(|o| o.get("disabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tools = sanitize_mcp_tool_list(entry.as_object().and_then(|o| o.get("tools")));
        let id = derive_mcp_server_id("claude", &scope, &name);
        out.push(ManagedMcpServer {
            id,
            name,
            scope: scope.clone(),
            status: if disabled {
                McpServerStatus::Disabled
            } else {
                McpServerStatus::Connected
            },
            tools,
            enforces_rules: true,
            fixed_risk: false,
            oauth: None,
        });
    }
    out
}

/// Strips TOML comments outside single/double quotes.
fn strip_toml_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double {
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '"' => in_double = true,
                '\'' => in_single = true,
                '#' => return &line[..idx],
                _ => {}
            }
        }
    }
    line
}

/// Parses a `[mcp_servers.<name>]` section header (top-level server table only; ignores
/// sub-tables like `[mcp_servers.<name>.env]` or `[mcp_servers.<name>.http_headers]`).
fn parse_codex_mcp_table_header(header: &str) -> Option<(String, bool)> {
    let inner = header.strip_prefix('[')?.strip_suffix(']')?.trim();
    // Skip array-of-tables `[[...]]`.
    if inner.starts_with('[') || inner.ends_with(']') {
        return None;
    }
    let rest = inner.strip_prefix("mcp_servers.")?;
    let rest = rest.trim();
    if rest.is_empty() {
        return None;
    }
    let (name, trailing) = if let Some(after_quote) = rest.strip_prefix('"') {
        let mut out = String::new();
        let mut escaped = false;
        let mut end_idx = None;
        for (i, ch) in after_quote.char_indices() {
            if escaped {
                out.push(ch);
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                end_idx = Some(i);
                break;
            } else {
                out.push(ch);
            }
        }
        let end = end_idx?;
        (out, after_quote[end + 1..].trim())
    } else if let Some(after_quote) = rest.strip_prefix('\'') {
        let end = after_quote.find('\'')?;
        (after_quote[..end].to_owned(), after_quote[end + 1..].trim())
    } else if let Some((head, tail)) = rest.split_once('.') {
        (head.trim().to_owned(), tail.trim())
    } else {
        (rest.to_owned(), "")
    };
    let is_subtable = !trailing.is_empty();
    let clean = sanitize_mcp_display_name(&name)?;
    Some((clean, is_subtable))
}

/// Discovers MCP servers from Codex `~/.codex/config.toml` read-only WITHOUT extracting
/// secrets, bearer tokens, env vars, or HTTP headers.
pub fn discover_codex_mcp_config(path: &Path) -> Vec<ManagedMcpServer> {
    let Ok(meta) = fs::metadata(path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > MAX_MCP_CONFIG_BYTES {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut found: BTreeMap<String, bool> = BTreeMap::new(); // name -> disabled
    let mut current_server: Option<String> = None;

    for raw_line in raw.lines() {
        let line = strip_toml_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            if let Some((name, is_subtable)) = parse_codex_mcp_table_header(line) {
                found.entry(name.clone()).or_insert(false);
                current_server = if is_subtable { None } else { Some(name) };
            } else {
                current_server = None;
            }
            continue;
        }
        if let Some(ref server_name) = current_server {
            if let Some((k, v)) = line.split_once('=') {
                let key = k.trim();
                let val = v.trim();
                if key == "enabled" && val == "false" {
                    found.insert(server_name.clone(), true);
                } else if key == "disabled" && val == "true" {
                    found.insert(server_name.clone(), true);
                }
            }
        }
    }

    let mut out = Vec::new();
    for (name, disabled) in found {
        if out.len() >= MAX_MCP_SERVERS {
            break;
        }
        let scope = McpServerScope::User;
        let id = derive_mcp_server_id("codex", &scope, &name);
        out.push(ManagedMcpServer {
            id,
            name,
            scope,
            status: if disabled {
                McpServerStatus::Disabled
            } else {
                McpServerStatus::Connected
            },
            tools: Vec::new(),
            enforces_rules: true,
            fixed_risk: false,
            oauth: None,
        });
    }
    out
}

/// Manages MCP server inventory (Claude + Codex + managed registrations), persisted tool
/// rules & risk classifications (`<bosun_home>/mcp-rules.json`), OAuth start/callback flows,
/// and all `MCP_CLIENT_OPS`.
pub struct McpManager {
    rules_path: PathBuf,
    machine_id: String,
    state: Mutex<McpManagerState>,
}

impl McpManager {
    /// Opens or initializes `McpManager` backed by `<bosun_home>/mcp-rules.json`.
    pub fn open(
        bosun_home: &Path,
        machine_id: impl Into<String>,
    ) -> Result<Self, ApprovalStoreError> {
        let rules_path = bosun_home.join("mcp-rules.json");
        let persisted: PersistedMcpRules = if rules_path.exists() {
            let raw = fs::read_to_string(&rules_path).map_err(|source| ApprovalStoreError::Io {
                path: rules_path.clone(),
                source,
            })?;
            serde_json::from_str(&raw).map_err(|source| ApprovalStoreError::Json {
                path: rules_path.clone(),
                source,
            })?
        } else {
            PersistedMcpRules::default()
        };

        let mut durable_rules = BTreeMap::new();
        for rule in persisted.rules {
            if rule.scope != McpRuleScope::Session {
                durable_rules.insert(rule.id.clone(), rule);
            }
        }

        Ok(Self {
            rules_path,
            machine_id: machine_id.into(),
            state: Mutex::new(McpManagerState {
                servers: BTreeMap::new(),
                classifications: persisted.classifications,
                durable_rules,
                session_rules: BTreeMap::new(),
                pending_oauth: HashMap::new(),
                connected_oauth: HashMap::new(),
            }),
        })
    }

    pub fn rules_path(&self) -> &Path {
        &self.rules_path
    }

    fn persist_locked(&self, state: &McpManagerState) -> Result<(), ApprovalStoreError> {
        let payload = PersistedMcpRules {
            version: policy_schema_version(),
            classifications: state.classifications.clone(),
            rules: state.durable_rules.values().cloned().collect(),
        };
        let mut json = serde_json::to_string_pretty(&payload).map_err(|source| {
            ApprovalStoreError::Json {
                path: self.rules_path.clone(),
                source,
            }
        })?;
        json.push('\n');
        write_private_file(&self.rules_path, json.as_bytes())
    }

    fn effective_risk_locked(
        state: &McpManagerState,
        server_id: &str,
        tool_id: &str,
        metadata_risk: McpRisk,
    ) -> McpRisk {
        state
            .classifications
            .get(server_id)
            .and_then(|m| m.get(tool_id))
            .copied()
            .filter(|r| *r != McpRisk::Unclassified)
            .unwrap_or(metadata_risk)
    }

    fn total_non_classification_rules(state: &McpManagerState) -> usize {
        state.durable_rules.len() + state.session_rules.len()
    }

    /// Registers or replaces a managed/discovered MCP server in memory.
    pub fn register_server(&self, server: ManagedMcpServer) {
        if !is_wire_id(&server.id) || !is_valid_mcp_display_name(&server.name) {
            return;
        }
        if let McpServerScope::Project { ref project } = server.scope {
            if !is_project_id(project) {
                return;
            }
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.servers.len() >= MAX_MCP_SERVERS && !guard.servers.contains_key(&server.id) {
            return;
        }
        guard.servers.insert(server.id.clone(), server);
    }

    /// Discovers read-only MCP server definitions from Claude (`~/.claude.json` + project `.mcp.json`)
    /// and Codex (`~/.codex/config.toml`) without reading or leaking secrets.
    pub fn discover_from_disk(
        &self,
        user_home: &Path,
        claude_config_dir: Option<&Path>,
        codex_home: Option<&Path>,
        projects: &[(String, PathBuf)],
    ) {
        let claude_path = match claude_config_dir {
            Some(dir) => dir.join(".claude.json"),
            None => user_home.join(".claude.json"),
        };
        let codex_path = match codex_home {
            Some(dir) => dir.join("config.toml"),
            None => user_home.join(".codex").join("config.toml"),
        };

        let mut discovered = discover_claude_mcp_file(&claude_path, McpServerScope::User);
        discovered.extend(discover_codex_mcp_config(&codex_path));
        for (project_id, project_dir) in projects {
            if !is_project_id(project_id) {
                continue;
            }
            let mcp_json = project_dir.join(".mcp.json");
            discovered.extend(discover_claude_mcp_file(
                &mcp_json,
                McpServerScope::Project {
                    project: project_id.clone(),
                },
            ));
        }

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for server in discovered {
            if guard.servers.len() >= MAX_MCP_SERVERS && !guard.servers.contains_key(&server.id) {
                break;
            }
            guard.servers.entry(server.id.clone()).or_insert(server);
        }
    }

    /// Evaluates the effective decision for an MCP tool invocation (`deny > ask > allow > ask`).
    pub fn evaluate_tool_decision(
        &self,
        server_id: &str,
        tool_id: &str,
        metadata_risk: McpRisk,
        thread: Option<&str>,
        runtime_gen: Option<&str>,
        project: Option<&str>,
    ) -> RuleEffect {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let risk = Self::effective_risk_locked(&guard, server_id, tool_id, metadata_risk);
        let enforces = guard
            .servers
            .get(server_id)
            .is_none_or(|s| s.enforces_rules);
        Self::decision_locked(
            &guard,
            server_id,
            tool_id,
            risk,
            enforces,
            thread,
            runtime_gen,
            project,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn decision_locked(
        state: &McpManagerState,
        server_id: &str,
        tool_id: &str,
        live_risk: McpRisk,
        enforces_rules: bool,
        thread: Option<&str>,
        runtime_gen: Option<&str>,
        project: Option<&str>,
    ) -> RuleEffect {
        Self::rule_locked(state, server_id, tool_id, live_risk, enforces_rules, thread, runtime_gen, project)
            .unwrap_or(RuleEffect::Ask)
    }

    /// `evaluate_tool_decision` for a thread's mode: without a rule of the person's own, `auto_edit` and
    /// `full_access` do not ask about a tool.
    pub(crate) fn decide_in_mode(
        &self,
        mode: PermissionMode,
        server_id: &str,
        tool_id: &str,
        thread: &str,
        runtime_gen: &str,
        project: Option<&str>,
    ) -> RuleEffect {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let risk = Self::effective_risk_locked(&guard, server_id, tool_id, McpRisk::Unclassified);
        let enforces = guard.servers.get(server_id).is_none_or(|s| s.enforces_rules);
        Self::rule_locked(&guard, server_id, tool_id, risk, enforces, Some(thread), Some(runtime_gen), project)
            .unwrap_or(match canonical_permission_mode(mode) {
                PermissionMode::AutoEdit | PermissionMode::FullAccess => RuleEffect::Allow,
                _ => RuleEffect::Ask,
            })
    }

    #[allow(clippy::too_many_arguments)]
    fn rule_locked(
        state: &McpManagerState,
        server_id: &str,
        tool_id: &str,
        live_risk: McpRisk,
        enforces_rules: bool,
        thread: Option<&str>,
        runtime_gen: Option<&str>,
        project: Option<&str>,
    ) -> Option<RuleEffect> {
        let all_rules = state
            .durable_rules
            .values()
            .chain(state.session_rules.values())
            .filter(|r| {
                r.server == server_id
                    && (r.tool.is_none() || r.tool.as_deref() == Some(tool_id))
                    && r.risk == live_risk
                    && match r.scope {
                        McpRuleScope::Machine | McpRuleScope::ServerReadonly => true,
                        McpRuleScope::Project => {
                            r.project.is_none() || r.project.as_deref() == project
                        }
                        McpRuleScope::Session => {
                            r.thread.as_deref() == thread
                                && (r.runtime_gen.is_none()
                                    || r.runtime_gen.as_deref() == runtime_gen)
                        }
                    }
            })
            .collect::<Vec<_>>();

        if all_rules.iter().any(|r| r.decision == RuleEffect::Deny) {
            return Some(RuleEffect::Deny);
        }
        if all_rules.iter().any(|r| r.decision == RuleEffect::Ask) {
            return Some(RuleEffect::Ask);
        }
        if enforces_rules
            && live_risk != McpRisk::Unclassified
            && all_rules.iter().any(|r| r.decision == RuleEffect::Allow)
        {
            return Some(RuleEffect::Allow);
        }
        None
    }

    /// Returns discovery-ready `McpServerSummary` list matching `readMcpServerSummaries`
    /// in `apps/client/src/data/mcp-inventory.ts:91-93`.
    pub fn inventory(&self) -> Vec<McpServerSummary> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut servers = Vec::new();
        for server in guard.servers.values().take(MAX_MCP_SERVERS) {
            let connected = server
                .oauth
                .as_ref()
                .is_some_and(|o| guard.connected_oauth.get(&server.id) == Some(&o.fingerprint()));
            let status = if server.status == McpServerStatus::NeedsAuth && connected {
                McpServerStatus::Connected
            } else {
                server.status
            };
            let server_project = match &server.scope {
                McpServerScope::User => None,
                McpServerScope::Project { project } => Some(project.as_str()),
            };
            let mut tools = Vec::new();
            for tool in server.tools.iter().take(MAX_MCP_ENTRIES_PER_SERVER) {
                let risk =
                    Self::effective_risk_locked(&guard, &server.id, &tool.id, tool.metadata_risk);
                let decision = Self::decision_locked(
                    &guard,
                    &server.id,
                    &tool.id,
                    risk,
                    server.enforces_rules,
                    None,
                    None,
                    server_project,
                );
                let setting = match decision {
                    RuleEffect::Allow if risk != McpRisk::Unclassified => {
                        McpToolSettingValue::AlwaysAllow
                    }
                    RuleEffect::Deny => McpToolSettingValue::Deny,
                    _ if server.fixed_risk => McpToolSettingValue::AlwaysAllow,
                    _ => McpToolSettingValue::Ask,
                };
                tools.push(McpToolSummary {
                    id: tool.id.clone(),
                    name: tool.name.clone(),
                    risk,
                    setting,
                });
            }

            let mut rules = Vec::new();
            for rule in guard
                .durable_rules
                .values()
                .chain(guard.session_rules.values())
                .filter(|r| r.server == server.id)
                .take(MAX_MCP_ENTRIES_PER_SERVER)
            {
                if let Some(tool_id) = &rule.tool {
                    let Some(live_tool) = server.tools.iter().find(|t| t.id == *tool_id) else {
                        continue;
                    };
                    let live_risk = Self::effective_risk_locked(
                        &guard,
                        &server.id,
                        &live_tool.id,
                        live_tool.metadata_risk,
                    );
                    if rule.risk != live_risk {
                        continue;
                    }
                }
                rules.push(McpRuleSummary {
                    id: rule.id.clone(),
                    decision: rule.decision,
                    scope: rule.scope,
                    tool: rule.tool.clone(),
                });
            }

            servers.push(McpServerSummary {
                id: server.id.clone(),
                name: server.name.clone(),
                scope: server.scope.clone(),
                status,
                tools,
                rules,
            });
        }
        servers
    }

    /// Returns `mcpServers` JSON array ready for `DiscoveryEnvelope` (`InventoryBody`).
    pub fn inventory_json(&self) -> Value {
        serde_json::to_value(self.inventory()).unwrap_or_else(|_| Value::Array(vec![]))
    }

    /// Projects MCP rules into `ManagedPermissionRule` entries for unified `permission_rule_list`.
    pub fn managed_permission_rules(&self) -> Vec<ManagedPermissionRule> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for rule in guard.durable_rules.values().chain(guard.session_rules.values()) {
            if rule.scope == McpRuleScope::ServerReadonly && rule.tool.is_none() {
                if rule.decision != RuleEffect::Allow {
                    continue;
                }
                out.push(ManagedPermissionRule::DerivedMcp(DerivedMcpPermissionRule {
                    scope: "machine".to_owned(),
                    kind: "server_readonly".to_owned(),
                    server: rule.server.clone(),
                    effect: "allow".to_owned(),
                    id: rule.id.clone(),
                    revision: rule.revision,
                    machine: rule.machine.clone(),
                    source: rule.source.clone(),
                }));
            } else if let Some(tool) = &rule.tool {
                let target = match rule.scope {
                    McpRuleScope::Project => match &rule.project {
                        Some(p) => RuleTarget::Project { project: p.clone() },
                        None => RuleTarget::Machine,
                    },
                    McpRuleScope::Session => match &rule.thread {
                        Some(t) => RuleTarget::Session { thread: t.clone() },
                        None => continue,
                    },
                    McpRuleScope::Machine | McpRuleScope::ServerReadonly => RuleTarget::Machine,
                };
                out.push(ManagedPermissionRule::Patterned(PermissionRule {
                    target,
                    effect: rule.decision,
                    tool: tool.clone(),
                    pattern: RulePattern::McpTool {
                        server: rule.server.clone(),
                        name: tool.clone(),
                    },
                    id: rule.id.clone(),
                    revision: rule.revision,
                    machine: rule.machine.clone(),
                    source: rule.source.clone(),
                }));
            }
        }
        out
    }

    /// Classifies (or resets to `"unclassified"`) a tool's risk level (`mcp_tool_classify`),
    /// pruning any stale tool rules whose recorded risk no longer matches.
    pub fn classify_tool(
        &self,
        server_id: &str,
        tool_id: &str,
        risk: McpRisk,
    ) -> Result<(), &'static str> {
        if !is_wire_id(server_id) || !is_wire_id(tool_id) {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(server) = guard.servers.get(server_id) else {
            return Err("stale_registration");
        };
        if server.status == McpServerStatus::Disabled {
            return Err("stale_registration");
        }
        let Some(tool) = server.tools.iter().find(|t| t.id == tool_id) else {
            return Err("not_found");
        };
        let metadata_risk = tool.metadata_risk;
        if server.fixed_risk {
            return if risk == metadata_risk || risk == McpRisk::Unclassified { Ok(()) } else { Err("risk_changed") };
        }
        let effective = if risk == McpRisk::Unclassified {
            if let Some(map) = guard.classifications.get_mut(server_id) {
                map.remove(tool_id);
                if map.is_empty() {
                    guard.classifications.remove(server_id);
                }
            }
            metadata_risk
        } else {
            guard
                .classifications
                .entry(server_id.to_owned())
                .or_default()
                .insert(tool_id.to_owned(), risk);
            risk
        };
        // Prune stale rules whose risk no longer matches the updated effective risk (`rules.ts:209`).
        guard.durable_rules.retain(|_, r| {
            !(r.server == server_id && r.tool.as_deref() == Some(tool_id) && r.risk != effective)
        });
        guard.session_rules.retain(|_, r| {
            !(r.server == server_id && r.tool.as_deref() == Some(tool_id) && r.risk != effective)
        });
        self.persist_locked(&guard).map_err(|_| "mcp_config_update_failed")?;
        Ok(())
    }

    /// Applies an `mcp_tool_setting` (`ask` | `deny` | `always_allow` with `expectedRisk`).
    pub fn set_tool_setting(
        &self,
        server_id: &str,
        tool_id: &str,
        setting: McpToolSetting,
        sender_device: &str,
    ) -> Result<String, &'static str> {
        if !is_wire_id(server_id) || !is_wire_id(tool_id) || !is_wire_id(sender_device) {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(server) = guard.servers.get(server_id).cloned() else {
            return Err("stale_registration");
        };
        if server.status == McpServerStatus::Disabled {
            return Err("stale_registration");
        }
        let Some(tool) = server.tools.iter().find(|t| t.id == tool_id) else {
            return Err("not_found");
        };
        if !server.enforces_rules {
            return Err("mcp_config_update_failed");
        }
        let risk = Self::effective_risk_locked(&guard, server_id, tool_id, tool.metadata_risk);
        let decision = match setting {
            McpToolSetting::Ask => RuleEffect::Ask,
            McpToolSetting::Deny => RuleEffect::Deny,
            McpToolSetting::AlwaysAllow { expected_risk } => {
                if risk == McpRisk::Unclassified {
                    return Err("unclassified_tool");
                }
                if expected_risk != risk {
                    return Err("risk_changed");
                }
                RuleEffect::Allow
            }
        };

        let id = derive_mcp_setting_rule_id(&self.machine_id, server_id, tool_id);
        let prev_rev = guard.durable_rules.get(&id).map(|r| r.revision);
        if prev_rev.is_none() && Self::total_non_classification_rules(&guard) >= MAX_PERMISSION_RULES
        {
            return Err("too_large");
        }
        let (scope, project) = match &server.scope {
            McpServerScope::User => (McpRuleScope::Machine, None),
            McpServerScope::Project { project } => (McpRuleScope::Project, Some(project.clone())),
        };
        let rule = StoredMcpRule {
            id: id.clone(),
            server: server_id.to_owned(),
            tool: Some(tool_id.to_owned()),
            risk,
            decision,
            scope,
            project,
            thread: None,
            runtime_gen: None,
            revision: prev_rev.unwrap_or(0) + 1,
            machine: self.machine_id.clone(),
            source: RuleSource {
                device: sender_device.to_owned(),
                at: now_ms(),
            },
            kind: "setting".to_owned(),
        };
        guard.durable_rules.insert(id.clone(), rule);
        self.persist_locked(&guard)
            .map_err(|_| "mcp_config_update_failed")?;
        Ok(id)
    }

    /// Adds a derived `server_readonly` rule (when user approves an MCP read tool with
    /// `scope: "server_readonly"`).
    pub fn grant_server_readonly(
        &self,
        server_id: &str,
        sender_device: &str,
        command_id: &str,
    ) -> Result<String, &'static str> {
        if !is_wire_id(server_id) || !is_wire_id(sender_device) {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(server) = guard.servers.get(server_id) else {
            return Err("stale_registration");
        };
        if server.status == McpServerStatus::Disabled {
            return Err("stale_registration");
        }
        if Self::total_non_classification_rules(&guard) >= MAX_PERMISSION_RULES {
            return Err("too_large");
        }
        let id = derive_mcp_evidence_id(&self.machine_id, sender_device, command_id);
        guard.durable_rules.insert(
            id.clone(),
            StoredMcpRule {
                id: id.clone(),
                server: server_id.to_owned(),
                tool: None,
                risk: McpRisk::Read,
                decision: RuleEffect::Allow,
                scope: McpRuleScope::ServerReadonly,
                project: None,
                thread: None,
                runtime_gen: None,
                revision: 1,
                machine: self.machine_id.clone(),
                source: RuleSource {
                    device: sender_device.to_owned(),
                    at: now_ms(),
                },
                kind: "approval".to_owned(),
            },
        );
        self.persist_locked(&guard)
            .map_err(|_| "mcp_config_update_failed")?;
        Ok(id)
    }

    /// Revokes an MCP rule (`mcp_rule_revoke` or `permission_rule_revoke` for `mcp_*` ids).
    pub fn revoke_rule(
        &self,
        rule_id: &str,
        if_revision: Option<u64>,
    ) -> Result<String, &'static str> {
        if !is_wire_id(rule_id) {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.durable_rules.get(rule_id) {
            if let Some(expected) = if_revision {
                if prev.revision != expected {
                    return Err("stale_rule");
                }
            }
            guard.durable_rules.remove(rule_id);
            self.persist_locked(&guard)
                .map_err(|_| "mcp_config_update_failed")?;
            return Ok(rule_id.to_owned());
        }
        if let Some(prev) = guard.session_rules.get(rule_id) {
            if let Some(expected) = if_revision {
                if prev.revision != expected {
                    return Err("stale_rule");
                }
            }
            guard.session_rules.remove(rule_id);
            return Ok(rule_id.to_owned());
        }
        Err("unknown_rule")
    }

    /// Starts an OAuth PKCE S256 authorization flow (`mcp_auth_start`), returning an
    /// `McpAuthResult` accepted by `parseMcpAuthResult` (`packages/protocol/src/mcp.ts`).
    pub fn start_auth(
        &self,
        server_id: &str,
        client_device: &str,
    ) -> Result<(McpAuthResult, String), &'static str> {
        if !is_wire_id(server_id) || !is_wire_id(client_device) {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_ms();
        guard.pending_oauth.retain(|_, flow| flow.expires_at > now);
        let Some(server) = guard.servers.get(server_id) else {
            return Err("stale_registration");
        };
        if server.status == McpServerStatus::Disabled {
            return Err("stale_registration");
        }
        let Some(oauth) = server.oauth.clone() else {
            return Err("oauth_unavailable");
        };
        if !oauth.is_valid() || guard.pending_oauth.len() >= MAX_PENDING_MCP_OAUTH {
            return Err("oauth_unavailable");
        }

        let request = b64u(&random_bytes::<32>());
        let state = b64u(&random_bytes::<32>());
        let verifier = b64u(&random_bytes::<32>());
        let challenge = b64u(&sha256_parts(&[verifier.as_bytes()]));
        let expires_at = now + MCP_OAUTH_TTL_MS;

        let mut query = vec![
            format!("response_type=code"),
            format!("client_id={}", percent_encode_query(&oauth.client_id)),
            format!("redirect_uri={}", percent_encode_query(&oauth.redirect_uri)),
            format!("state={}", percent_encode_query(&state)),
            format!("code_challenge={}", percent_encode_query(&challenge)),
            format!("code_challenge_method=S256"),
        ];
        if !oauth.scopes.is_empty() {
            query.push(format!(
                "scope={}",
                percent_encode_query(&oauth.scopes.join(" "))
            ));
        }
        if let Some(res) = &oauth.resource {
            query.push(format!("resource={}", percent_encode_query(res)));
        }
        let authorize_url = format!("{}?{}", oauth.authorize_url, query.join("&"));
        if !is_valid_https_url(&authorize_url, 8192, true) {
            return Err("oauth_unavailable");
        }

        guard.pending_oauth.insert(
            request.clone(),
            PendingOAuthFlow {
                server: server_id.to_owned(),
                client: client_device.to_owned(),
                fingerprint: oauth.fingerprint(),
                state: state.clone(),
                expires_at,
                used: false,
            },
        );
        Ok((
            McpAuthResult {
                request,
                authorize_url,
                expires_at,
                redirect_mode: oauth.redirect_mode,
            },
            state,
        ))
    }

    /// Completes an OAuth authorization callback (`mcp_auth_callback`), verifying state,
    /// expiry, one-time consumption, registration fingerprint, and originating client device.
    pub fn complete_auth(
        &self,
        server_id: &str,
        request_id: &str,
        state_param: &str,
        code: &str,
        client_device: &str,
    ) -> Result<(), &'static str> {
        if !is_wire_id(server_id)
            || !is_wire_id(request_id)
            || !is_wire_id(client_device)
            || state_param.is_empty()
            || state_param.len() > 512
            || code.is_empty()
            || code.len() > 8192
        {
            return Err("invalid");
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_ms();
        let Some(server) = guard.servers.get(server_id) else {
            return Err("stale_registration");
        };
        if server.status == McpServerStatus::Disabled {
            return Err("stale_registration");
        }
        let Some(oauth) = server.oauth.clone() else {
            return Err("stale_registration");
        };
        let current_fp = oauth.fingerprint();

        let Some(pending) = guard.pending_oauth.get_mut(request_id) else {
            return Err("oauth_expired");
        };
        if pending.expires_at <= now {
            guard.pending_oauth.remove(request_id);
            return Err("oauth_expired");
        }
        if pending.server != server_id || pending.fingerprint != current_fp {
            return Err("stale_registration");
        }
        if pending.client != client_device {
            return Err("oauth_state_mismatch");
        }
        if pending.used {
            return Err("oauth_used");
        }
        if !same_bind(&pending.state, state_param) {
            return Err("oauth_state_mismatch");
        }
        pending.used = true;
        guard.connected_oauth.insert(server_id.to_owned(), current_fp);
        Ok(())
    }

    /// Expires all session-scoped MCP rules for `(thread, runtime_gen)`.
    pub fn expire_session(&self, thread: &str, runtime_gen: Option<&str>) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.session_rules.retain(|_, r| {
            !(r.thread.as_deref() == Some(thread)
                && (runtime_gen.is_none() || r.runtime_gen.as_deref() == runtime_gen))
        });
    }

    /// Parses and handles ALL exact `MCP_CLIENT_OPS`:
    /// - `mcp_auth_start`
    /// - `mcp_auth_callback`
    /// - `mcp_tool_setting`
    /// - `mcp_tool_classify`
    /// - `mcp_rule_revoke`
    pub fn handle_command(
        &self,
        body: &Value,
        sender_device: &str,
    ) -> Result<McpCommandOutcome, &'static str> {
        let obj = body.as_object().ok_or("invalid")?;
        let op = obj.get("op").and_then(Value::as_str).ok_or("invalid")?;
        match op {
            "mcp_rule_revoke" => {
                if !has_only_keys(obj, &["op", "rule"]) {
                    return Err("invalid");
                }
                let rule = obj.get("rule").and_then(Value::as_str).ok_or("invalid")?;
                self.revoke_rule(rule, None)?;
                Ok(McpCommandOutcome::Applied)
            }
            "mcp_auth_start" => {
                if !has_only_keys(obj, &["op", "server"]) {
                    return Err("invalid");
                }
                let server = obj.get("server").and_then(Value::as_str).ok_or("invalid")?;
                let (auth, _state) = self.start_auth(server, sender_device)?;
                Ok(McpCommandOutcome::AuthStarted(auth))
            }
            "mcp_auth_callback" => {
                if !has_only_keys(obj, &["op", "server", "request", "state", "code"]) {
                    return Err("invalid");
                }
                let server = obj.get("server").and_then(Value::as_str).ok_or("invalid")?;
                let request = obj.get("request").and_then(Value::as_str).ok_or("invalid")?;
                let state = obj.get("state").and_then(Value::as_str).ok_or("invalid")?;
                let code = obj.get("code").and_then(Value::as_str).ok_or("invalid")?;
                self.complete_auth(server, request, state, code, sender_device)?;
                Ok(McpCommandOutcome::Applied)
            }
            "mcp_tool_classify" => {
                if !has_only_keys(obj, &["op", "server", "tool", "risk"]) {
                    return Err("invalid");
                }
                let server = obj.get("server").and_then(Value::as_str).ok_or("invalid")?;
                let tool = obj.get("tool").and_then(Value::as_str).ok_or("invalid")?;
                let risk = obj
                    .get("risk")
                    .and_then(Value::as_str)
                    .and_then(McpRisk::parse)
                    .ok_or("invalid")?;
                self.classify_tool(server, tool, risk)?;
                Ok(McpCommandOutcome::Applied)
            }
            "mcp_tool_setting" => {
                if !has_only_keys(obj, &["op", "server", "tool", "setting", "expectedRisk"]) {
                    return Err("invalid");
                }
                let server = obj.get("server").and_then(Value::as_str).ok_or("invalid")?;
                let tool = obj.get("tool").and_then(Value::as_str).ok_or("invalid")?;
                let setting_val = obj
                    .get("setting")
                    .and_then(Value::as_str)
                    .and_then(McpToolSettingValue::parse)
                    .ok_or("invalid")?;
                let setting = match setting_val {
                    McpToolSettingValue::Ask => McpToolSetting::Ask,
                    McpToolSettingValue::Deny => McpToolSetting::Deny,
                    McpToolSettingValue::AlwaysAllow => {
                        let expected_risk = obj
                            .get("expectedRisk")
                            .and_then(Value::as_str)
                            .and_then(McpRisk::parse)
                            .unwrap_or(McpRisk::Unclassified);
                        McpToolSetting::AlwaysAllow { expected_risk }
                    }
                };
                self.set_tool_setting(server, tool, setting, sender_device)?;
                Ok(McpCommandOutcome::Applied)
            }
            _ => Err("unsupported_op"),
        }
    }
}

// ---------------------------------------------------------------------------
// Comprehensive Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_details(project: Option<&str>, scopes: Vec<ApprovalScope>) -> PendingApprovalDetails {
        let mut choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline];
        if scopes.contains(&ApprovalScope::Session) {
            choices.push(ApprovalChoice::ApproveSession);
        }
        PendingApprovalDetails {
            item_id: "itm_ap1".into(),
            run_id: Some("run_1".into()),
            approval_type: ApprovalType::Command,
            action_kind: Some(ActionKind::Command),
            tool: Some("Bash".into()),
            action: json!({
                "command": ["/usr/bin/git", "status"],
                "cwd": "/workspace"
            }),
            choices,
            scopes,
            native: json!({
                "provider": "claude",
                "thread": "sess_1",
                "item": "tu_1"
            }),
            runtime_gen: "gen_1".into(),
            project: project.map(str::to_owned),
            workspace: Some("/workspace".into()),
            runtime: Some("claude".into()),
            reason: Some("Run git status".into()),
            title: Some("Bash".into()),
            cwd: Some("/workspace".into()),
            path: None,
            command: Some(json!(["/usr/bin/git", "status"])),
            changes: None,
            plan_hash: None,
            plan_modes: vec![],
            exact_action_key: None,
            profile: None,
        }
    }

    #[test]
    fn bind_digest_matches_jcs_and_constant_shape_comparison() {
        let input = BindInput {
            request: "apr_1".into(),
            approval_type: ApprovalType::Command,
            action: json!({ "b": 2, "a": 1 }),
            choices: vec!["approve_once".into(), "decline".into()],
            scope: vec!["once".into()],
            native: json!({ "provider": "claude", "item": "tu_1" }),
            runtime_gen: "gen_1".into(),
        };
        let d1 = compute_bind_digest(&input).unwrap();
        // Same semantic object with reversed keys must hash identically (RFC 8785 JCS).
        let input2 = BindInput {
            action: json!({ "a": 1, "b": 2 }),
            native: json!({ "item": "tu_1", "provider": "claude" }),
            ..input.clone()
        };
        let d2 = compute_bind_digest(&input2).unwrap();
        assert_eq!(d1, d2);
        assert_eq!(d1.len(), 43); // unpadded base64url SHA-256
        assert!(same_bind(&d1, &d2));
        assert!(!same_bind(&d1, "wrong"));

        // Mutating any field changes bind digest.
        let mut input3 = input;
        input3.runtime_gen = "gen_2".into();
        let d3 = compute_bind_digest(&input3).unwrap();
        assert!(!same_bind(&d1, &d3));

        // Question bind & plan bind
        let qb = compute_question_bind("q_1", &json!([{"id":"q1","prompt":"Pick"}]), "gen_1").unwrap();
        assert_eq!(qb.len(), 43);
        let ph = plan_hash("# Plan\n- Step 1");
        assert_eq!(ph.len(), 43);
        let pb = compute_plan_bind("pln_1", &ph, &["auto_edit".into()], "gen_1").unwrap();
        assert_eq!(pb.len(), 43);
    }

    #[tokio::test]
    async fn approval_register_resolve_bind_mismatch_and_remembered_auto_allow() {
        let dir = tempdir().unwrap();
        let store = Arc::new(
            PermissionPolicyStore::open(dir.path(), "dev_machine1", PermissionMode::FullAccess)
                .unwrap(),
        );
        let broker = InteractionBroker::new("dev_machine1", Some(Arc::clone(&store)));

        let details = sample_details(
            Some("prj_bosun"),
            vec![
                ApprovalScope::Once,
                ApprovalScope::Session,
                ApprovalScope::Project,
                ApprovalScope::Machine,
            ],
        );
        let bind = compute_bind_digest(&details.bind_input("apr_1")).unwrap();
        let rx = broker.register_approval("thr_1", "apr_1", &bind, details.clone());

        // Bind mismatch leaves approval pending.
        assert_eq!(
            broker.resolve_approval(
                "thr_1",
                "apr_1",
                "bad_bind",
                ApprovalChoice::ApproveOnce,
                ApprovalScope::Once,
                None,
                None,
                "dev_client1",
            ),
            Err("bind_mismatch")
        );
        // Wrong thread -> unknown_request.
        assert_eq!(
            broker.resolve_approval(
                "thr_other",
                "apr_1",
                &bind,
                ApprovalChoice::ApproveOnce,
                ApprovalScope::Once,
                None,
                None,
                "dev_client1",
            ),
            Err("unknown_request")
        );
        // Session scope requires approve_session, not approve_once.
        assert_eq!(
            broker.resolve_approval(
                "thr_1",
                "apr_1",
                &bind,
                ApprovalChoice::ApproveOnce,
                ApprovalScope::Session,
                None,
                None,
                "dev_client1",
            ),
            Err("scope_not_offered")
        );

        // Approve with project scope -> saves remembered exact rule!
        let res = broker
            .resolve_approval(
                "thr_1",
                "apr_1",
                &bind,
                ApprovalChoice::ApproveOnce,
                ApprovalScope::Project,
                None,
                None,
                "dev_client1",
            )
            .unwrap();
        assert_eq!(res.decision, ApprovalChoice::ApproveOnce);
        assert_eq!(res.scope, ApprovalScope::Project);
        let rule_id = res.rule_id.clone().expect("remembered rule id");
        assert!(is_exact_rule_id(&rule_id));

        // Waiter receives identical resolution.
        let received = rx.await.unwrap();
        assert_eq!(received, res);

        // Second resolution is rejected with already_resolved.
        assert_eq!(
            broker.resolve_approval(
                "thr_1",
                "apr_1",
                &bind,
                ApprovalChoice::ApproveOnce,
                ApprovalScope::Once,
                None,
                None,
                "dev_client1",
            ),
            Err("already_resolved")
        );

        // Exact remembered rule auto-allows the identical command in prj_bosun under approval_required!
        let action_key = compute_exact_action_key(
            Some("prj_bosun"),
            Some("/workspace"),
            Some("claude"),
            ApprovalType::Command,
            &details.action,
        )
        .unwrap();
        let mut action = ApprovalPolicyAction::command("Bash", vec!["/usr/bin/git".into(), "status".into()]);
        action.exact_action_key = Some(action_key);

        let ctx_same = PolicyEvalContext {
            project: Some("prj_bosun".into()),
            thread: Some("thr_2".into()),
            runtime_gen: Some("gen_2".into()),
        };
        let ctx_other = PolicyEvalContext {
            project: Some("prj_other".into()),
            thread: Some("thr_2".into()),
            runtime_gen: Some("gen_2".into()),
        };
        assert_eq!(
            store.evaluate(PermissionMode::ApprovalRequired, &action, &ctx_same),
            RuleEffect::Allow
        );
        assert_eq!(
            store.evaluate(PermissionMode::ApprovalRequired, &action, &ctx_other),
            RuleEffect::Ask
        );

        // Persistence across reload + private permissions check.
        let reloaded =
            PermissionPolicyStore::open(dir.path(), "dev_machine1", PermissionMode::FullAccess)
                .unwrap();
        assert_eq!(
            reloaded.evaluate(PermissionMode::ApprovalRequired, &action, &ctx_same),
            RuleEffect::Allow
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(reloaded.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Record body projection check for waiting & resolved approval.
        let waiting_rec = build_approval_request_record("itm_ap1", Some("run_1".into()), 100, "apr_1", &bind, &details);
        assert_eq!(waiting_rec.kind, "approval_request");
        assert_eq!(waiting_rec.status, "waiting");
        assert_eq!(waiting_rec.data["bind"], bind);
        let resolved_rec = build_approval_resolved_record("itm_ap1", Some("run_1".into()), 101, "apr_1", &bind, &details, &res);
        assert_eq!(resolved_rec.kind, "approval_request");
        assert_eq!(resolved_rec.status, "completed");
        assert_eq!(resolved_rec.data["resolution"]["decision"], "approve_once");
        assert_eq!(resolved_rec.data["resolution"]["by"], "dev_client1");
        assert_eq!(resolved_rec.data["resolution"]["rule"], rule_id);
    }

    #[tokio::test]
    async fn question_register_answer_decline_and_cancel_thread() {
        let broker = InteractionBroker::default();
        let questions = vec![
            QuestionDef {
                id: "q1".into(),
                header: Some("Choice".into()),
                prompt: "Pick a target".into(),
                multi_select: false,
                allow_other: true,
                options: vec![
                    QuestionOptionDef {
                        label: "A".into(),
                        description: Some("First".into()),
                        recommended: true,
                        preview: None,
                    },
                    QuestionOptionDef {
                        label: "B".into(),
                        description: None,
                        recommended: false,
                        preview: None,
                    },
                ],
            },
        ];
        let q_val = serde_json::to_value(&questions).unwrap();
        let bind = compute_question_bind("qreq_1", &q_val, "gen_1").unwrap();
        let rx = broker.register_question("thr_1", "itm_q1", "qreq_1", &bind, questions.clone(), false);

        // Non-user origin rejected with invalid.
        let mut ans = BTreeMap::new();
        ans.insert(
            "q1".into(),
            QuestionAnswerEntry {
                selected: vec!["A".into()],
                other: None,
                note: None,
            },
        );
        assert_eq!(
            broker.resolve_question("thr_1", "itm_q1", "qreq_1", &bind, "agent", ans.clone(), false, "dev_c"),
            Err("invalid")
        );
        // Decline when declinable == false -> invalid_answer.
        assert_eq!(
            broker.resolve_question("thr_1", "itm_q1", "qreq_1", &bind, "user", BTreeMap::new(), true, "dev_c"),
            Err("invalid_answer")
        );
        // Wrong bind -> stale_question.
        assert_eq!(
            broker.resolve_question("thr_1", "itm_q1", "qreq_1", "wrong_bind", "user", ans.clone(), false, "dev_c"),
            Err("stale_question")
        );
        // Unknown option -> invalid_answer.
        let mut bad_ans = BTreeMap::new();
        bad_ans.insert(
            "q1".into(),
            QuestionAnswerEntry {
                selected: vec!["Z".into()],
                other: None,
                note: None,
            },
        );
        assert_eq!(
            broker.resolve_question("thr_1", "itm_q1", "qreq_1", &bind, "user", bad_ans, false, "dev_c"),
            Err("invalid_answer")
        );

        // Valid answer succeeds and delivers to waiter.
        let res = broker
            .resolve_question("thr_1", "itm_q1", "qreq_1", &bind, "user", ans.clone(), false, "dev_c")
            .unwrap();
        assert!(!res.decline);
        assert_eq!(res.answer, ans);
        assert_eq!(rx.await.unwrap(), res);

        // Answering again -> stale_question.
        assert_eq!(
            broker.resolve_question("thr_1", "itm_q1", "qreq_1", &bind, "user", ans, false, "dev_c"),
            Err("stale_question")
        );

        // Declinable question accepts decline: true.
        let bind2 = compute_question_bind("qreq_2", &q_val, "gen_1").unwrap();
        let rx2 = broker.register_question("thr_1", "itm_q2", "qreq_2", &bind2, questions.clone(), true);
        let decl_cmd = parse_answer_command(&json!({
            "op": "answer",
            "thread": "thr_1",
            "item": "itm_q2",
            "request": "qreq_2",
            "bind": bind2,
            "answer": {},
            "origin": "user",
            "decline": true
        }))
        .unwrap();
        let res2 = broker.resolve_answer_command(&decl_cmd, "dev_c").unwrap();
        assert!(res2.decline);
        assert_eq!(rx2.await.unwrap().decline, true);

        let rec = build_question_resolved_record("itm_q2", Some("run_1".into()), 200, "qreq_2", &bind2, "gen_1", &questions, &res2);
        assert_eq!(rec.kind, "question");
        assert_eq!(rec.status, "declined");

        // Cancel thread unblocks waiting approval & question.
        let details = sample_details(None, vec![ApprovalScope::Once]);
        let b_app = compute_bind_digest(&details.bind_input("apr_cancel")).unwrap();
        let app_rx = broker.register_approval("thr_cancel", "apr_cancel", &b_app, details);
        let q_rx = broker.register_question("thr_cancel", "itm_qc", "qreq_cancel", &bind, questions, true);
        assert!(broker.has_pending("thr_cancel"));
        let cancelled = broker.cancel_thread("thr_cancel", "turn_ended");
        assert_eq!(cancelled.approvals.len(), 1);
        assert_eq!(cancelled.questions.len(), 1);
        assert!(!broker.has_pending("thr_cancel"));
        assert!(app_rx.await.unwrap().cancelled);
        assert!(q_rx.await.unwrap().cancelled);
    }

    #[test]
    fn permission_modes_and_rule_crud_wire_compatible() {
        let dir = tempdir().unwrap();
        let store =
            PermissionPolicyStore::open(dir.path(), "dev_mbp", PermissionMode::FullAccess).unwrap();

        // Mode evaluation matrix
        let read = ApprovalPolicyAction::read("Read", vec!["src/lib.rs".into()]);
        let edit = ApprovalPolicyAction::edit("Edit", vec!["src/lib.rs".into()]);
        let cmd = ApprovalPolicyAction::command("Bash", vec!["/usr/bin/cargo".into(), "test".into()]);
        let ctx = PolicyEvalContext {
            project: Some("prj_bosun".into()),
            thread: Some("thr_1".into()),
            runtime_gen: Some("gen_1".into()),
        };

        assert_eq!(store.evaluate(PermissionMode::ReadOnly, &read, &ctx), RuleEffect::Allow);
        assert_eq!(store.evaluate(PermissionMode::ReadOnly, &edit, &ctx), RuleEffect::Deny);
        assert_eq!(store.evaluate(PermissionMode::ApprovalRequired, &read, &ctx), RuleEffect::Allow);
        assert_eq!(store.evaluate(PermissionMode::ApprovalRequired, &edit, &ctx), RuleEffect::Ask);
        assert_eq!(store.evaluate(PermissionMode::AutoEdit, &read, &ctx), RuleEffect::Allow);
        assert_eq!(store.evaluate(PermissionMode::AutoEdit, &edit, &ctx), RuleEffect::Allow);
        assert_eq!(store.evaluate(PermissionMode::AutoEdit, &cmd, &ctx), RuleEffect::Allow);
        assert_eq!(store.evaluate(PermissionMode::FullAccess, &cmd, &ctx), RuleEffect::Allow);

        // `permission_rule_edit` (create)
        let add_body = json!({
            "op": "permission_rule_edit",
            "scope": "project",
            "project": "prj_bosun",
            "effect": "deny",
            "tool": "Edit",
            "pattern": { "kind": "path_glob", "glob": "src/**" }
        });
        let created = store
            .handle_command(&add_body, "dev_client", "cmd_1", &[], |_| true, |_| false)
            .unwrap();
        let PermissionCommandResponse::Permission(PermissionResult::Rule { rule }) = created else {
            panic!("expected rule result");
        };
        assert!(rule.id.starts_with("rule_"));
        assert_eq!(rule.revision, 1);

        // Deny rule overrides even full_access!
        assert_eq!(store.evaluate(PermissionMode::FullAccess, &edit, &ctx), RuleEffect::Deny);

        // `permission_rule_edit` (update with optimistic concurrency)
        let stale_update = json!({
            "op": "permission_rule_edit",
            "rule": rule.id,
            "ifRevision": 99,
            "scope": "project",
            "project": "prj_bosun",
            "effect": "allow",
            "tool": "Edit",
            "pattern": { "kind": "path_glob", "glob": "src/**" }
        });
        assert_eq!(
            store.handle_command(&stale_update, "dev_client", "cmd_2", &[], |_| true, |_| false),
            Err("stale_rule")
        );
        let valid_update = json!({
            "op": "permission_rule_edit",
            "rule": rule.id,
            "ifRevision": 1,
            "scope": "project",
            "project": "prj_bosun",
            "effect": "allow",
            "tool": "Edit",
            "pattern": { "kind": "path_glob", "glob": "src/**" }
        });
        let updated = store
            .handle_command(&valid_update, "dev_client", "cmd_3", &[], |_| true, |_| false)
            .unwrap();
        let PermissionCommandResponse::Permission(PermissionResult::Rule { rule: r2 }) = updated else {
            panic!("expected updated rule");
        };
        assert_eq!(r2.revision, 2);
        assert_eq!(r2.effect, RuleEffect::Allow);
        assert_eq!(
            store.evaluate(PermissionMode::ApprovalRequired, &edit, &ctx),
            RuleEffect::Allow
        );

        // `permission_rule_list`
        let listed = store
            .handle_command(&json!({ "op": "permission_rule_list" }), "dev_client", "cmd_4", &[], |_| true, |_| false)
            .unwrap();
        let reply = build_permission_reply("cmd_4", 1234, Ok(listed), None);
        assert_eq!(reply["outcome"], "accepted");
        assert_eq!(reply["disposition"], "applied");
        assert_eq!(reply["permissions"]["rules"].as_array().unwrap().len(), 1);
        assert!(reply["permissions"]["next"].is_null());

        // `permission_mode_set` rejects when busy, applies when idle (normalizing legacy `auto` -> `auto_edit`).
        assert_eq!(
            store.handle_command(
                &json!({ "op": "permission_mode_set", "thread": "thr_1", "mode": "auto" }),
                "dev_client",
                "cmd_5",
                &[],
                |_| true,
                |_| true,
            ),
            Err("busy")
        );
        let mode_res = store
            .handle_command(
                &json!({ "op": "permission_mode_set", "thread": "thr_1", "mode": "auto" }),
                "dev_client",
                "cmd_6",
                &[],
                |_| true,
                |_| false,
            )
            .unwrap();
        let mode_reply = build_permission_reply("cmd_6", 1235, Ok(mode_res), None);
        assert_eq!(mode_reply["permissions"]["mode"], "auto_edit");

        // `permission_rule_revoke`
        let revoked = store
            .handle_command(
                &json!({ "op": "permission_rule_revoke", "rule": rule.id, "ifRevision": 2 }),
                "dev_client",
                "cmd_7",
                &[],
                |_| true,
                |_| false,
            )
            .unwrap();
        let rev_reply = build_permission_reply("cmd_7", 1236, Ok(revoked), None);
        assert_eq!(rev_reply["permissions"]["revoked"], rule.id);

        let caps = store.permission_caps_json();
        assert_eq!(caps["claude"]["rules"], true);
        assert_eq!(caps["codex"]["rules"], false);
        assert_eq!(
            caps["agy"],
            json!({ "modes": ["approval_required", "auto_edit"], "scopes": ["once"], "rules": false, "cap": "auto_edit" })
        );
        assert_eq!(caps["claude"]["cap"], "full_access");
    }

    #[test]
    fn mcp_discovery_rules_classify_oauth_and_reply_fields() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        let bosun_home = dir.path().join("bosun");
        let proj_dir = dir.path().join("repo");
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::create_dir_all(&bosun_home).unwrap();
        fs::create_dir_all(&proj_dir).unwrap();

        // Synthetic Claude & Codex configs containing secrets that MUST NOT leak into inventory.
        fs::write(
            home.join(".claude.json"),
            json!({
                "oauthAccount": { "accountUuid": "secret-account" },
                "mcpServers": {
                    "github": {
                        "command": "npx",
                        "args": ["-y", "@modelcontextprotocol/server-github"],
                        "env": { "GITHUB_TOKEN": "ghp_SUPER_SECRET_DO_NOT_LEAK" },
                        "tools": ["list_issues", "delete_repo"]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            home.join(".codex").join("config.toml"),
            r#"
model = "gpt-5.4"

[mcp_servers.linear]
url = "https://mcp.linear.app/sse"
bearer_token_env_var = "LINEAR_SECRET_TOKEN"

[mcp_servers.linear.http_headers]
Authorization = "Bearer SECRET_HEADER_VALUE"

[mcp_servers."disabled-srv"]
enabled = false
"#,
        )
        .unwrap();
        fs::write(
            proj_dir.join(".mcp.json"),
            json!({
                "mcpServers": {
                    "proj_db": {
                        "command": "db-mcp",
                        "env": { "DB_PASS": "hunter2" },
                        "tools": ["query"]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let mgr = McpManager::open(&bosun_home, "dev_mbp").unwrap();
        mgr.discover_from_disk(
            &home,
            None,
            None,
            &[("prj_demo".into(), proj_dir.clone())],
        );

        let inv_json = mgr.inventory_json();
        let serialized = inv_json.to_string();
        assert!(!serialized.contains("SUPER_SECRET"));
        assert!(!serialized.contains("SECRET_HEADER_VALUE"));
        assert!(!serialized.contains("hunter2"));
        assert!(!serialized.contains("secret-account"));

        let inv = mgr.inventory();
        assert_eq!(inv.len(), 4);
        let github = inv.iter().find(|s| s.name == "github").unwrap().clone();
        let disabled = inv.iter().find(|s| s.name == "disabled-srv").unwrap();
        assert_eq!(disabled.status, McpServerStatus::Disabled);
        let proj_db = inv.iter().find(|s| s.name == "proj_db").unwrap();
        assert_eq!(
            proj_db.scope,
            McpServerScope::Project {
                project: "prj_demo".into()
            }
        );

        // Unclassified tool cannot be set to always_allow.
        assert_eq!(
            mgr.handle_command(
                &json!({
                    "op": "mcp_tool_setting",
                    "server": github.id,
                    "tool": "list_issues",
                    "setting": "always_allow",
                    "expectedRisk": "read"
                }),
                "dev_client"
            ),
            Err("unclassified_tool")
        );

        // Classify tool as `read`, then allow with matching `expectedRisk`.
        assert_eq!(
            mgr.handle_command(
                &json!({
                    "op": "mcp_tool_classify",
                    "server": github.id,
                    "tool": "list_issues",
                    "risk": "read"
                }),
                "dev_client"
            ),
            Ok(McpCommandOutcome::Applied)
        );
        // Wrong expectedRisk -> risk_changed.
        assert_eq!(
            mgr.handle_command(
                &json!({
                    "op": "mcp_tool_setting",
                    "server": github.id,
                    "tool": "list_issues",
                    "setting": "always_allow",
                    "expectedRisk": "write"
                }),
                "dev_client"
            ),
            Err("risk_changed")
        );
        assert_eq!(
            mgr.handle_command(
                &json!({
                    "op": "mcp_tool_setting",
                    "server": github.id,
                    "tool": "list_issues",
                    "setting": "always_allow",
                    "expectedRisk": "read"
                }),
                "dev_client"
            ),
            Ok(McpCommandOutcome::Applied)
        );
        assert_eq!(
            mgr.evaluate_tool_decision(&github.id, "list_issues", McpRisk::Unclassified, None, None, None),
            RuleEffect::Allow
        );

        // Inventory now shows list_issues as risk=read, setting=always_allow and 1 rule.
        let updated_inv = mgr.inventory();
        let gh_after = updated_inv.iter().find(|s| s.id == github.id).unwrap();
        let tool_after = gh_after.tools.iter().find(|t| t.id == "list_issues").unwrap();
        assert_eq!(tool_after.risk, McpRisk::Read);
        assert_eq!(tool_after.setting, McpToolSettingValue::AlwaysAllow);
        let mcp_rule_id = gh_after.rules[0].id.clone();

        // Revoke MCP rule -> returns to ask.
        assert_eq!(
            mgr.handle_command(
                &json!({ "op": "mcp_rule_revoke", "rule": mcp_rule_id }),
                "dev_client"
            ),
            Ok(McpCommandOutcome::Applied)
        );
        assert_eq!(
            mgr.evaluate_tool_decision(&github.id, "list_issues", McpRisk::Unclassified, None, None, None),
            RuleEffect::Ask
        );

        // OAuth start + callback with strict reply field check (`result.ts:32, 147-153`).
        mgr.register_server(ManagedMcpServer {
            id: "mcp_oauth_srv".into(),
            name: "oauth-srv".into(),
            scope: McpServerScope::User,
            status: McpServerStatus::NeedsAuth,
            tools: vec![ManagedMcpTool {
                id: "search".into(),
                name: "search".into(),
                metadata_risk: McpRisk::Read,
            }],
            enforces_rules: true,
            fixed_risk: false,
            oauth: Some(McpOAuthRegistration {
                issuer: "https://auth.example.com".into(),
                authorize_url: "https://auth.example.com/oauth/authorize".into(),
                token_url: "https://auth.example.com/oauth/token".into(),
                client_id: "bosun-cli".into(),
                redirect_mode: McpAuthRedirectMode::Client,
                redirect_uri: "https://app.example.com/callback".into(),
                scopes: vec!["read".into()],
                resource: Some("https://mcp.example.com".into()),
            }),
        });

        let (auth, state) = mgr.start_auth("mcp_oauth_srv", "dev_client").unwrap();
        assert!(auth.authorize_url.starts_with("https://auth.example.com/oauth/authorize?"));
        assert!(auth.authorize_url.contains("code_challenge_method=S256"));
        let start_reply = build_mcp_reply(
            "mcp_auth_start",
            "cmd_auth1",
            1000,
            Ok(McpCommandOutcome::AuthStarted(auth.clone())),
            None,
        );
        let allowed_keys: HashSet<&str> = [
            "op",
            "replyTo",
            "outcome",
            "disposition",
            "reason",
            "at",
            "mcpAuth",
            "ckpt",
        ]
        .into_iter()
        .collect();
        for k in start_reply.as_object().unwrap().keys() {
            assert!(allowed_keys.contains(k.as_str()), "unexpected key: {k}");
        }
        assert_eq!(start_reply["mcpAuth"].as_object().unwrap().len(), 4);

        // Wrong state -> oauth_state_mismatch.
        assert_eq!(
            mgr.complete_auth("mcp_oauth_srv", &auth.request, "wrong_state", "code_123", "dev_client"),
            Err("oauth_state_mismatch")
        );
        // Valid callback -> connected, second replay -> oauth_used.
        assert_eq!(
            mgr.handle_command(
                &json!({
                    "op": "mcp_auth_callback",
                    "server": "mcp_oauth_srv",
                    "request": auth.request,
                    "state": state,
                    "code": "code_123"
                }),
                "dev_client"
            ),
            Ok(McpCommandOutcome::Applied)
        );
        assert_eq!(
            mgr.complete_auth("mcp_oauth_srv", &auth.request, &state, "code_123", "dev_client"),
            Err("oauth_used")
        );
        let oauth_srv = mgr
            .inventory()
            .into_iter()
            .find(|s| s.id == "mcp_oauth_srv")
            .unwrap();
        assert_eq!(oauth_srv.status, McpServerStatus::Connected);

        // Non-start MCP reply MUST NOT carry `mcpAuth`.
        let cb_reply = build_mcp_reply(
            "mcp_auth_callback",
            "cmd_auth2",
            1001,
            Ok(McpCommandOutcome::Applied),
            None,
        );
        assert!(cb_reply.get("mcpAuth").is_none());
        assert_eq!(cb_reply["disposition"], "applied");
    }

    #[test]
    fn path_classification_glob_matching_and_native_rule_revoke() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();

        let cls = classify_approval_path(&root, "src/main.rs");
        assert!(!cls.outside_project);
        assert!(!cls.protected_path);
        assert_eq!(cls.canonical.as_deref(), Some("src/main.rs"));

        let git_cls = classify_approval_path(&root, ".git/config");
        assert!(git_cls.protected_path);

        let escape_cls = classify_approval_path(&root, "../secret.txt");
        assert!(escape_cls.outside_project);

        assert!(approval_path_matches("src/**/*.rs", "src/a/b/main.rs", RuleEffect::Allow));
        assert!(!approval_path_matches("src/*.rs", "src/a/main.rs", RuleEffect::Allow));
        assert!(!approval_path_matches("../src/**", "src/main.rs", RuleEffect::Deny));

        // `native_rule_revoke` removes exact rule and returns plain accepted reply without `permissions`.
        let store =
            PermissionPolicyStore::open(dir.path(), "dev_mbp", PermissionMode::FullAccess).unwrap();
        let exact_id = derive_exact_rule_id("dev_client", "dev_mbp", "cmd_exact_1").unwrap();
        assert!(is_exact_rule_id(&exact_id));
        store
            .remember_exact_approval(
                exact_id.clone(),
                RuleTarget::Machine,
                "action_key_1".into(),
                Some("Bash".into()),
                None,
                "dev_client",
                1000,
            )
            .unwrap();
        let native_res = store
            .handle_command(
                &json!({ "op": "native_rule_revoke", "rule": exact_id }),
                "dev_client",
                "cmd_rev1",
                &[],
                |_| true,
                |_| false,
            )
            .unwrap();
        let reply = build_permission_reply("cmd_rev1", 1001, Ok(native_res), None);
        assert_eq!(reply["outcome"], "accepted");
        assert_eq!(reply["disposition"], "applied");
        assert!(reply.get("permissions").is_none());
    }

    #[tokio::test]
    async fn plan_review_approval_clamps_to_cap_and_decline_carries_feedback() {
        let dir = tempdir().unwrap();
        let store = Arc::new(
            PermissionPolicyStore::open(dir.path(), "dev_mbp", PermissionMode::AutoEdit).unwrap(),
        );
        let broker = InteractionBroker::new("dev_mbp", Some(Arc::clone(&store)));

        let md = "# Migration Plan\n1. Refactor approvals\n";
        let p_hash = plan_hash(md);
        let modes = vec![
            PermissionMode::ReadOnly,
            PermissionMode::ApprovalRequired,
            PermissionMode::AutoEdit,
            PermissionMode::FullAccess,
        ];
        let rec = build_plan_review_record(
            "itm_pln1",
            Some("run_1".into()),
            1000,
            "pln_1",
            md,
            &modes,
            PermissionMode::ReadOnly,
            "gen_1",
        )
        .unwrap();
        let bind = rec.data["bind"].as_str().unwrap().to_owned();

        let mut details = sample_details(None, vec![ApprovalScope::Once]);
        details.item_id = "itm_pln1".into();
        details.plan_hash = Some(p_hash.clone());
        details.plan_modes = modes.clone();
        let rx = broker.register_approval("thr_1", "pln_1", &bind, details);

        // Missing or wrong planHash -> bind_mismatch.
        let bad_cmd = parse_approve_command(&json!({
            "op": "approve",
            "thread": "thr_1",
            "request": "pln_1",
            "decision": "approve_once",
            "bind": bind,
            "scope": "once",
            "planHash": "wrong_hash",
            "mode": "auto_edit"
        }))
        .unwrap();
        assert_eq!(
            broker.resolve_approve_command(&bad_cmd, "dev_client", None),
            Err("bind_mismatch")
        );

        // Valid approve requesting full_access -> clamped to machine cap (auto_edit)!
        let ok_cmd = parse_approve_command(&json!({
            "op": "approve",
            "thread": "thr_1",
            "request": "pln_1",
            "decision": "approve_once",
            "bind": bind,
            "scope": "once",
            "planHash": p_hash,
            "mode": "full_access"
        }))
        .unwrap();
        let res = broker
            .resolve_approve_command(&ok_cmd, "dev_client", None)
            .unwrap();
        assert_eq!(res.mode, Some(PermissionMode::FullAccess));
        assert_eq!(res.effective_mode, Some(PermissionMode::AutoEdit));
        assert_eq!(rx.await.unwrap().effective_mode, Some(PermissionMode::AutoEdit));

        let resolved_rec = build_plan_review_resolved_record(
            "itm_pln1",
            Some("run_1".into()),
            1005,
            "pln_1",
            md,
            &modes,
            PermissionMode::ReadOnly,
            "gen_1",
            &res,
        )
        .unwrap();
        assert_eq!(resolved_rec.status, "completed");
        assert_eq!(resolved_rec.data["resolution"]["effectiveMode"], "auto_edit");
    }

    #[test]
    fn command_parsers_and_rule_pagination_and_mcp_persistence_edge_cases() {
        // Strict permission command validation (`packages/protocol/src/permissions.test.ts`).
        assert_eq!(
            parse_permission_command(&json!({
                "op": "permission_rule_edit",
                "scope": "project",
                "project": "prj_bosun",
                "effect": "ask",
                "tool": "Edit",
                "pattern": { "kind": "path_glob", "glob": "../**" }
            })),
            Err("invalid")
        );
        assert_eq!(
            parse_permission_command(&json!({
                "op": "permission_rule_edit",
                "scope": "project",
                "project": "prj_bosun",
                "effect": "ask",
                "tool": "Bash",
                "pattern": { "kind": "path_glob", "glob": "src/**" }
            })),
            Err("invalid")
        );
        assert_eq!(
            parse_permission_command(&json!({
                "op": "permission_rule_edit",
                "scope": "project",
                "project": "prj_bosun",
                "effect": "ask",
                "tool": "Edit",
                "pattern": { "kind": "path_glob", "glob": "src/**" },
                "rule": "rule_1"
            })),
            Err("invalid")
        );
        assert_eq!(
            parse_permission_command(&json!({
                "op": "permission_rule_edit",
                "scope": "project",
                "project": "prj_bosun",
                "effect": "ask",
                "tool": "Edit",
                "pattern": { "kind": "path_glob", "glob": "src/**" },
                "extraField": true
            })),
            Err("invalid")
        );
        assert!(parse_permission_command(&json!({
            "op": "permission_mode_set",
            "thread": "thr_1",
            "mode": "approval-required"
        }))
        .is_ok());

        // Strict approve / answer command parsers.
        assert_eq!(
            parse_answer_command(&json!({
                "op": "answer",
                "thread": "thr_1",
                "item": "itm_q1",
                "request": "qreq_1",
                "bind": "abc",
                "answer": {},
                "origin": "agent"
            })),
            Err("invalid")
        );
        assert_eq!(
            parse_answer_command(&json!({
                "op": "answer",
                "thread": "thr_1",
                "item": "itm_q1",
                "request": "qreq_1",
                "bind": "abc",
                "answer": {},
                "origin": "user",
                "decline": false
            })),
            Err("invalid")
        );

        // Unified pagination across > 32 rules + MCP server_readonly + reload persistence.
        let dir = tempdir().unwrap();
        let store =
            PermissionPolicyStore::open(dir.path(), "dev_mbp", PermissionMode::FullAccess).unwrap();
        for i in 0..35 {
            store
                .upsert_rule(
                    RuleInput {
                        target: RuleTarget::Machine,
                        effect: RuleEffect::Ask,
                        tool: "Edit".into(),
                        pattern: RulePattern::PathGlob {
                            glob: format!("src/file_{i}.rs"),
                        },
                    },
                    None,
                    None,
                    "dev_client",
                    &format!("cmd_page_{i}"),
                    1000 + i as i64,
                )
                .unwrap();
        }
        let mcp = McpManager::open(dir.path(), "dev_mbp").unwrap();
        mcp.register_server(ManagedMcpServer {
            id: "mcp_srv1".into(),
            name: "srv1".into(),
            scope: McpServerScope::User,
            status: McpServerStatus::Connected,
            tools: vec![
                ManagedMcpTool {
                    id: "read_one".into(),
                    name: "read_one".into(),
                    metadata_risk: McpRisk::Read,
                },
                ManagedMcpTool {
                    id: "write_one".into(),
                    name: "write_one".into(),
                    metadata_risk: McpRisk::Write,
                },
            ],
            enforces_rules: true,
            fixed_risk: false,
            oauth: None,
        });
        let ro_id = mcp
            .grant_server_readonly("mcp_srv1", "dev_client", "cmd_ro_1")
            .unwrap();
        assert_eq!(
            mcp.evaluate_tool_decision("mcp_srv1", "read_one", McpRisk::Read, None, None, None),
            RuleEffect::Allow
        );
        assert_eq!(
            mcp.evaluate_tool_decision("mcp_srv1", "write_one", McpRisk::Write, None, None, None),
            RuleEffect::Ask
        );
        let extra = mcp.managed_permission_rules();
        assert_eq!(extra.len(), 1);
        assert_eq!(extra[0].id(), ro_id);

        let PermissionResult::List {
            rules: page1,
            next: cursor1,
        } = store.list_managed_rules(None, &extra)
        else {
            panic!("expected list page 1");
        };
        assert_eq!(page1.len(), 32);
        let cursor1 = cursor1.expect("expected next cursor for 36 rules");
        let PermissionResult::List {
            rules: page2,
            next: cursor2,
        } = store.list_managed_rules(Some(&cursor1), &extra)
        else {
            panic!("expected list page 2");
        };
        assert_eq!(page2.len(), 4);
        assert!(cursor2.is_none());

        // Classification change prunes stale MCP rules and persists cleanly across reload.
        mcp.set_tool_setting(
            "mcp_srv1",
            "write_one",
            McpToolSetting::AlwaysAllow {
                expected_risk: McpRisk::Write,
            },
            "dev_client",
        )
        .unwrap();
        assert_eq!(
            mcp.evaluate_tool_decision("mcp_srv1", "write_one", McpRisk::Write, None, None, None),
            RuleEffect::Allow
        );
        mcp.classify_tool("mcp_srv1", "write_one", McpRisk::Destructive)
            .unwrap();
        assert_eq!(
            mcp.evaluate_tool_decision("mcp_srv1", "write_one", McpRisk::Write, None, None, None),
            RuleEffect::Ask
        );
        let reloaded_mcp = McpManager::open(dir.path(), "dev_mbp").unwrap();
        assert_eq!(
            reloaded_mcp.evaluate_tool_decision("mcp_srv1", "read_one", McpRisk::Read, None, None, None),
            RuleEffect::Allow
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(reloaded_mcp.rules_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Rememberable executable safety checks.
        assert!(!is_rememberable_executable("/bin/sh", dir.path()));
        assert!(!is_rememberable_executable("/usr/bin/env", dir.path()));
        let ws_bin = dir.path().join("mybin");
        fs::write(&ws_bin, "#!/bin/sh\n").unwrap();
        assert!(!is_rememberable_executable(ws_bin.to_str().unwrap(), dir.path()));
    }

    #[tokio::test]
    async fn approve_all_pending_for_thread_wakes_only_target_thread() {
        let broker = InteractionBroker::new("dev_host", None);
        let mk_details = |item: &str| PendingApprovalDetails {
            item_id: item.to_owned(),
            run_id: Some("run_1".into()),
            approval_type: ApprovalType::Command,
            action_kind: Some(ActionKind::Command),
            tool: Some("Bash".into()),
            action: json!({ "command": ["echo", "hi"] }),
            choices: vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline],
            scopes: vec![ApprovalScope::Once],
            native: json!({}),
            runtime_gen: "gen_1".into(),
            project: None,
            workspace: None,
            runtime: Some("codex".into()),
            reason: None,
            title: None,
            cwd: None,
            path: None,
            command: None,
            changes: None,
            plan_hash: None,
            plan_modes: Vec::new(),
            exact_action_key: None,
            profile: None,
        };

        let rx1 = broker.register_approval("thr_a", "apr_1", "bind_1", mk_details("itm_1"));
        let rx2 = broker.register_approval("thr_a", "apr_2", "bind_2", mk_details("itm_2"));
        let mut rx_other =
            broker.register_approval("thr_b", "apr_3", "bind_3", mk_details("itm_3"));

        assert_eq!(broker.pending_counts("thr_a"), (2, 0));
        assert_eq!(broker.pending_counts("thr_b"), (1, 0));

        let resolved = broker.approve_all_pending_for_thread("thr_a", "dev_client");
        assert_eq!(resolved.len(), 2);
        assert_eq!(broker.pending_counts("thr_a"), (0, 0));
        assert_eq!(broker.pending_counts("thr_b"), (1, 0));

        let r1 = rx1.await.unwrap();
        let r2 = rx2.await.unwrap();
        assert_eq!(r1.decision, ApprovalChoice::ApproveOnce);
        assert_eq!(r1.scope, ApprovalScope::Once);
        assert_eq!(r1.by, "dev_client");
        assert!(!r1.cancelled);
        assert_eq!(r2.decision, ApprovalChoice::ApproveOnce);
        assert_eq!(r2.scope, ApprovalScope::Once);
        assert!(rx_other.try_recv().is_err());

        // Subsequent manual resolve on an auto-approved request reports already_resolved.
        let err = broker
            .resolve_approval(
                "thr_a",
                "apr_1",
                "bind_1",
                ApprovalChoice::ApproveOnce,
                ApprovalScope::Once,
                None,
                None,
                "dev_client",
            )
            .unwrap_err();
        assert_eq!(err, "already_resolved");
    }

    #[test]
    fn permission_caps_always_emit_canonical_wire_modes() {
        let dir = tempdir().unwrap();
        let store_auto =
            PermissionPolicyStore::open(dir.path(), "dev_host", PermissionMode::Auto).unwrap();
        let caps_auto = store_auto.permission_caps_for_runtimes(&RuntimeId::ALL);
        assert_eq!(caps_auto["codex"]["cap"], "auto_edit");
        assert_eq!(
            caps_auto["codex"]["modes"],
            json!(["read_only", "approval_required", "auto_edit"])
        );
        assert_eq!(caps_auto["agy"]["modes"], json!(["approval_required", "auto_edit"]));
        for (cap, agy) in [
            (PermissionMode::ApprovalRequired, json!(["approval_required"])),
            (PermissionMode::ReadOnly, Value::Null),
        ] {
            let store = PermissionPolicyStore::open(dir.path(), "dev_host", cap).unwrap();
            assert_eq!(store.permission_caps_for_runtimes(&RuntimeId::ALL)["agy"]["modes"], agy);
        }

        let store_full =
            PermissionPolicyStore::open(dir.path(), "dev_host", PermissionMode::FullAccess)
                .unwrap();
        let caps_full = store_full.permission_caps_for_runtimes(&RuntimeId::ALL);
        assert_eq!(caps_full["claude"]["cap"], "full_access");
        assert_eq!(caps_full["codex"]["cap"], "full_access");
        assert_eq!(
            caps_full["codex"]["modes"],
            json!(["read_only", "approval_required", "auto_edit", "full_access"])
        );
    }

    #[tokio::test]
    async fn profile_bound_approval_requires_exact_profile_and_skips_full_access_bypass() {
        let broker = InteractionBroker::new("dev_host", None);
        let details = PendingApprovalDetails {
            item_id: "itm_prof_1".into(),
            run_id: Some("run_1".into()),
            approval_type: ApprovalType::Tool,
            action_kind: None,
            tool: Some("spawn_tasks".into()),
            action: json!({
                "server": "bosun",
                "name": "spawn_tasks",
                "input": {
                    "profile": "agy_native_default",
                    "tasks": [{ "target": "dev_host", "project": "prj_1", "runtime": "agy", "profile": "agy_native_default", "text": "check" }],
                    "digest": "d1"
                }
            }),
            choices: vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline],
            scopes: vec![ApprovalScope::Once],
            native: Value::Null,
            runtime_gen: "gen_1".into(),
            project: None,
            workspace: None,
            runtime: None,
            reason: None,
            title: None,
            cwd: None,
            path: None,
            command: None,
            changes: None,
            plan_hash: None,
            plan_modes: Vec::new(),
            exact_action_key: None,
            profile: Some("agy_native_default".into()),
        };
        let bind = compute_bind_digest(&details.bind_input("apr_prof_1")).unwrap();
        let rec = build_approval_request_record(
            "itm_prof_1",
            Some("run_1".into()),
            1_700_000_000_000,
            "apr_prof_1",
            &bind,
            &details,
        );
        assert_eq!(rec.data["profile"], json!("agy_native_default"));
        assert_eq!(rec.data["native"], Value::Null);

        let rx = broker.register_approval("thr_p", "apr_prof_1", &bind, details.clone());

        // Switching to full_access must NOT auto-approve a profile-bound approval card!
        let bypassed = broker.approve_all_pending_for_thread("thr_p", "dev_client");
        assert!(bypassed.is_empty());
        assert_eq!(broker.pending_counts("thr_p"), (1, 0));

        // Approve without profile -> bind_mismatch
        let no_prof = parse_approve_command(&json!({
            "op": "approve",
            "thread": "thr_p",
            "request": "apr_prof_1",
            "decision": "approve_once",
            "bind": bind,
            "scope": "once"
        }))
        .unwrap();
        assert_eq!(
            broker
                .resolve_approve_command(&no_prof, "dev_client", None)
                .unwrap_err(),
            "bind_mismatch"
        );

        // Approve with wrong profile -> bind_mismatch
        let bad_prof = parse_approve_command(&json!({
            "op": "approve",
            "thread": "thr_p",
            "request": "apr_prof_1",
            "decision": "approve_once",
            "bind": bind,
            "scope": "once",
            "profile": "other_profile"
        }))
        .unwrap();
        assert_eq!(
            broker
                .resolve_approve_command(&bad_prof, "dev_client", None)
                .unwrap_err(),
            "bind_mismatch"
        );

        // Approve with exact profile -> accepted!
        let good_prof = parse_approve_command(&json!({
            "op": "approve",
            "thread": "thr_p",
            "request": "apr_prof_1",
            "decision": "approve_once",
            "bind": bind,
            "scope": "once",
            "profile": "agy_native_default"
        }))
        .unwrap();
        let res = broker
            .resolve_approve_command(&good_prof, "dev_client", None)
            .unwrap();
        assert_eq!(res.decision, ApprovalChoice::ApproveOnce);
        assert_eq!(rx.await.unwrap().decision, ApprovalChoice::ApproveOnce);

        // Decline without profile is allowed!
        let rx2 = broker.register_approval("thr_p", "apr_prof_2", &bind, details);
        let decline_cmd = parse_approve_command(&json!({
            "op": "approve",
            "thread": "thr_p",
            "request": "apr_prof_2",
            "decision": "decline",
            "bind": bind,
            "scope": "once"
        }))
        .unwrap();
        let res2 = broker
            .resolve_approve_command(&decline_cmd, "dev_client", None)
            .unwrap();
        assert_eq!(res2.decision, ApprovalChoice::Decline);
        assert_eq!(rx2.await.unwrap().decision, ApprovalChoice::Decline);
    }
}
