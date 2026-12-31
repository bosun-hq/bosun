//! Wire-compatible thread lifecycle, exact `queue_edit`, subtask orchestration commands,
//! E2E artifacts registry, encrypted attachment spool, and client-compatible `RecordBody` builders.
//!
//! Strictly aligned with:
//! - `apps/bosund/src/commands.ts` & `apps/bosund/src/bosund.ts`
//! - `packages/protocol/src/` (`artifact.ts`, `fork.ts`, `limit.ts`, `paused-actions.ts`,
//!   `permissions.ts`, `profiles.ts`, `send.ts`, `task-orchestration.ts`, `validate.ts`, `workspace.ts`)
//! - `packages/identity/src/thread-deletion.ts`
//! - `apps/client/src/commands/result.ts` & `apps/client/src/data/`
//!
//! V1 3-Runtime Lock: strictly limited to `claude`, `codex`, and `agy`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;

use crate::crypto::{
    b64u, base32_encode, canonical_bytes, canonicalize_value, command_digest, from_b64u,
    from_b64u_fixed, random_bytes, sha256_parts, xchacha20poly1305_open, xchacha20poly1305_seal,
    CryptoError, DeviceIdentity,
};
use crate::identity_ext::{
    is_blob_id, is_project_id, is_thread_id, is_wire_id, parse_checkpoint, sign_thread_deleted,
    DeviceList, IdentityError, ListCheckpoint, ThreadDeletionHead, MAX_SAFE_INTEGER,
};
use crate::websites::Website;
use crate::local_relay::LocalEncryptedBlobStore;
use crate::protocol::{ModelEffort, PermissionMode, RecordBody, RuntimeId};

// ---------------------------------------------------------------------------
// Wire Constants (§3.3, §3.6, §5.2, §5.5, §5.7, §8.8, #918, #994)
// ---------------------------------------------------------------------------

/// Maximum command text length in UTF-16 code units (`packages/protocol/src/types.ts`).
pub const MAX_COMMAND_TEXT_UNITS: usize = 256 * 1024;
/// Maximum sender-chosen send deadline ahead of sender time (7 days, matching §9 mailbox retention).
pub const SEND_NOT_AFTER_MAX_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Clock-skew tolerance added to the future send admission horizon (§5.2, #918).
pub const SEND_CLOCK_SKEW_MS: i64 = 60_000;

/// Maximum `thread_delete` deadline ahead of writer clock (§5.2.4).
pub const THREAD_DELETE_MAX_TTL_MS: i64 = 300_000;
/// Client default `thread_delete` deadline margin (§5.2.4).
pub const THREAD_DELETE_DEADLINE_MS: i64 = 240_000;

/// Maximum image attachment size in bytes (`apps/bosund/src/commands.ts`).
pub const MAX_IMAGE_ATTACHMENT_BYTES: u64 = 10_000_000;
/// Maximum non-image attachment size in bytes (`apps/bosund/src/commands.ts`).
pub const MAX_FILE_ATTACHMENT_BYTES: u64 = 50_000_000;

/// Single-file plaintext ceiling for html, markdown, and text artifacts (16 MiB).
pub const MAX_ARTIFACT_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Total uncompressed member content ceiling for a `site` artifact (50 MiB).
pub const MAX_ARTIFACT_SITE_CONTENT_BYTES: u64 = 50 * 1024 * 1024;
/// Uncompressed tar archive plaintext ceiling for a `site` artifact (52 MiB).
pub const MAX_ARTIFACT_SITE_ARCHIVE_BYTES: u64 = 52 * 1024 * 1024;
/// Maximum regular files allowed inside a `site` archive.
pub const MAX_ARTIFACT_SITE_FILES: u64 = 2_000;
/// Maximum artifact title length in UTF-16 code units.
pub const MAX_ARTIFACT_TITLE_LENGTH: usize = 200;
/// Maximum relative entry path length in UTF-8 bytes for a `site` artifact.
pub const MAX_ARTIFACT_ENTRY_LENGTH: usize = 512;
/// Compact canonical JSON byte ceiling for `{ text, data }` in `artifact_reply` (64 KiB).
pub const MAX_ARTIFACT_REPLY_BYTES: usize = 64 * 1024;
/// Maximum container nesting depth for `artifact_reply.data`.
pub const MAX_ARTIFACT_REPLY_DEPTH: usize = 32;
/// Pretty-printed JSON byte ceiling for `artifact_reply.data` (256 KiB).
pub const MAX_ARTIFACT_REPLY_PRETTY_BYTES: usize = 256 * 1024;

/// Fixed item ID of the single `limit` record per thread (§3.3).
pub const LIMIT_ITEM: &str = "itm_limit";
/// Fixed item ID of the thread header record (§3.3).
pub const THREAD_HEADER_ITEM: &str = "itm_thread";
/// `role` of a project's main chat, in `thread_create` and in the thread header.
pub const PROJECT_CHAT_ROLE: &str = "project";
/// Maximum jitter added to `resetAt` when scheduling auto-resume (§5.7).
pub const LIMIT_JITTER_MAX_MS: i64 = 90_000;
/// Auto-resume stops after this many postponements (§5.7).
pub const LIMIT_MAX_POSTPONEMENTS: u32 = 3;
/// Fixed continuation input when auto-resuming after a usage limit reset (§5.7).
pub const LIMIT_RESUME_TEXT: &str =
    "Continue where you left off. (Bosun: the usage limit has reset.)";

/// User retries one subtask may spend (§8.8).
pub const TASK_USER_RETRY_LIMIT: u32 = 3;
/// Inline JSON result ceiling for a structured subtask (§8.7).
pub const TASK_RESULT_INLINE_BYTES: usize = 16 * 1024;
/// Overflow JSON result ceiling for a structured subtask (§8.7).
pub const TASK_OUTPUT_VALUE_BYTES: usize = 256 * 1024;
/// Maximum framed handoff text size in UTF-8 bytes (§8.8).
pub const HANDOFF_MAX_BYTES: usize = 64 * 1024;
/// Maximum header entry size in framed handoff text (§8.8).
pub const HANDOFF_HEADER_MAX_BYTES: usize = 1024;

/// BSB0 encrypted blob constants (`packages/crypto/src/blob.ts`).
pub const BLOB_CHUNK_BYTES: usize = 65_536;
pub const MAX_BLOB_PLAINTEXT_BYTES: usize = 64 * 1024 * 1024;
const BLOB_MAGIC: &[u8; 4] = b"BSB0";
const BLOB_AAD: &[u8] = b"bosun/blob/v0";
const BLOB_HEADER_BYTES: usize = 20;
const BLOB_TAG_BYTES: usize = 16;

/// V1 native execution profile ID for Antigravity (`agy`).
pub const AGY_NATIVE_PROFILE_ID: &str = "agy_native_default";

/// Allowed rejection reason codes for `thread_delete` (`apps/client/src/data/thread-deletion.ts`).
pub const THREAD_DELETE_REJECTIONS: &[&str] = &[
    "busy",
    "unknown_thread",
    "not_target",
    "expired",
    "invalid",
    "unsupported_op",
    "unavailable",
    "internal_error",
    "not_client",
    "missing_checkpoint",
    "wrong_account",
    "fork",
    "bad_thread_id",
];

/// Allowed rejection reason codes for `task_cancel` / `task_reopen` (`apps/client/src/data/subtask-actions.ts`).
pub const TASK_COMMAND_REJECTIONS: &[&str] = &[
    "invalid",
    "not_client",
    "unknown_thread",
    "not_target",
    "stale_attempt",
    "closed",
    "breaker_not_open",
    "busy",
    "unsupported_op",
    "unavailable",
    "internal_error",
    "missing_checkpoint",
    "wrong_account",
    "fork",
    "target_not_revoked",
    // The commits or the branch are not those that the user looked at.
    "stale",
];

/// Allowed rejection reason codes for `task_retry` (`apps/client/src/data/subtask-retry.ts`).
pub const TASK_RETRY_REJECTIONS: &[&str] = &[
    "invalid",
    "not_client",
    "unknown_thread",
    "not_target",
    "read_only_thread",
    "busy",
    "unsupported_op",
    "stale_attempt",
    "closed",
    "breaker_open",
    "retry_limit",
    "bind_mismatch",
    "read_only",
    "child_spawn_denied",
    "unknown_target",
    "policy_rejected",
    "runtime_unavailable",
    "unsupported_target",
    "unknown_project",
    "queue_full",
    "too_large",
    "fork",
    "unavailable",
    "internal_error",
    "missing_checkpoint",
    "wrong_account",
    "list_behind",
    "dispatch_unknown",
    "carry_secret",
    "same_runtime",
];

/// Closed field sets from `apps/client/src/data/thread-deletion.ts` and `subtask-actions.ts`.
pub const CLOSED_ACCEPTED_FIELDS: &[&str] = &[
    "op",
    "replyTo",
    "outcome",
    "disposition",
    "thread",
    "at",
    "ckpt",
];
pub const CLOSED_REJECTED_FIELDS: &[&str] = &["op", "replyTo", "outcome", "reason", "at", "ckpt"];
pub const CLOSED_INDETERMINATE_FIELDS: &[&str] = &[
    "op", "replyTo", "outcome", "reason", "at", "ckpt", "thread",
];

// ---------------------------------------------------------------------------
// Error Type
// ---------------------------------------------------------------------------

/// Structured protocol/command validation error carrying the exact Bosun rejection code.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{code}: {message}")]
pub struct ThreadOpError {
    pub code: &'static str,
    pub message: String,
}

impl ThreadOpError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    pub fn code(&self) -> &'static str {
        self.code
    }
}

impl From<IdentityError> for ThreadOpError {
    fn from(err: IdentityError) -> Self {
        Self::new(err.code(), err.to_string())
    }
}

impl From<CryptoError> for ThreadOpError {
    fn from(err: CryptoError) -> Self {
        match err {
            CryptoError::DecryptFailed => Self::new("decrypt_failed", err.to_string()),
            CryptoError::BadSignature => Self::new("bad_signature", err.to_string()),
            other => Self::invalid(other.to_string()),
        }
    }
}

impl From<std::io::Error> for ThreadOpError {
    fn from(err: std::io::Error) -> Self {
        Self::new("unavailable", err.to_string())
    }
}

impl From<serde_json::Error> for ThreadOpError {
    fn from(err: serde_json::Error) -> Self {
        Self::invalid(err.to_string())
    }
}

// ---------------------------------------------------------------------------
// Common Wire Validators & Profile Helpers
// ---------------------------------------------------------------------------

/// Generic Bosun wire command/item/run ID (`^[A-Za-z0-9_.:-]{1,128}$`).
pub fn is_command_id(s: &str) -> bool {
    is_wire_id(s)
}

/// Thread creation descriptor nonce (`^[A-Za-z0-9_-]{1,64}$`, `apps/bosund/src/commands.ts`).
pub fn is_nonce(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Artifact ID (`^art_[A-Za-z0-9_-]{1,96}$`, `packages/protocol/src/artifact.ts`).
pub fn is_artifact_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("art_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 96
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Wire storage ID (`^[A-Za-z0-9_.:-]{1,64}$`, `packages/crypto/src/blob.ts`).
pub fn is_storage_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// Worktree ID for `workspace: "attach"` (`^thr_[A-Za-z0-9_-]{1,100}$` or `^wtl_[a-z2-7]{26}$`).
pub fn is_worktree_id(s: &str) -> bool {
    if let Some(rest) = s.strip_prefix("thr_") {
        return !rest.is_empty()
            && rest.len() <= 100
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    }
    if let Some(rest) = s.strip_prefix("wtl_") {
        return rest.len() == 26
            && rest
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'));
    }
    false
}

/// Fork seed attempt ID (`^fsa_[a-z2-7]{26}$`, `packages/protocol/src/fork.ts`).
pub fn is_fork_seed_attempt(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("fsa_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// Canonical 32-byte base64url SHA-256 digest (43 chars).
pub fn is_sha256_digest(s: &str) -> bool {
    is_blob_id(s)
}

/// Full Git object ID (40 or 64 hex chars; lowercase-only if `lowercase_only` is true).
pub fn is_workspace_commit(s: &str, lowercase_only: bool) -> bool {
    if s.len() != 40 && s.len() != 64 {
        return false;
    }
    if lowercase_only {
        s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    } else {
        s.bytes().all(|b| b.is_ascii_hexdigit())
    }
}

/// Validates that `attempt` belongs to `task` (`attempt.starts_with("{task}.") && attempt.len() > task.len() + 1`).
pub fn is_task_attempt_pair(task: &str, attempt: &str) -> bool {
    is_command_id(task)
        && is_command_id(attempt)
        && attempt
            .strip_prefix(task)
            .and_then(|s| s.strip_prefix('.'))
            .is_some_and(|suffix| !suffix.is_empty())
}

/// V1 profile check: only Antigravity's native execution profile is supported in V1.
pub fn is_v1_profile_id(profile: &str) -> bool {
    profile == AGY_NATIVE_PROFILE_ID
}

/// Returns the required native execution profile for a V1 runtime, if any.
pub const fn profile_for_runtime(runtime: RuntimeId) -> Option<&'static str> {
    match runtime {
        RuntimeId::Agy => Some(AGY_NATIVE_PROFILE_ID),
        RuntimeId::Claude | RuntimeId::Codex => None,
    }
}

/// The widest mode `runtime` runs in. Antigravity has no way to run without asking under its profile.
pub const fn mode_cap_for_runtime(runtime: RuntimeId) -> PermissionMode {
    match profile_for_runtime(runtime) {
        Some(_) => PermissionMode::AutoEdit,
        None => PermissionMode::FullAccess,
    }
}

/// Whether a thread of `runtime` can be set to `mode`. A profile runtime can't be kept to reading.
pub fn runtime_offers_mode(runtime: RuntimeId, mode: PermissionMode) -> bool {
    profile_for_runtime(runtime).is_none()
        || matches!(mode, PermissionMode::ApprovalRequired | PermissionMode::AutoEdit | PermissionMode::Auto)
}

/// Maps a V1 profile ID back to its owning runtime.
pub fn runtime_for_profile(profile: &str) -> Option<RuntimeId> {
    match profile {
        AGY_NATIVE_PROFILE_ID => Some(RuntimeId::Agy),
        _ => None,
    }
}

/// Normalizes a permission mode string per `packages/protocol/src/permissions.ts` (`auto` -> `auto_edit`).
pub fn normalize_permission_mode(s: &str) -> Option<PermissionMode> {
    match s {
        "read_only" => Some(PermissionMode::ReadOnly),
        "approval_required" | "approval-required" => Some(PermissionMode::ApprovalRequired),
        "auto" | "auto_edit" => Some(PermissionMode::AutoEdit),
        "full_access" => Some(PermissionMode::FullAccess),
        _ => None,
    }
}

/// Parses a permission mode for command bodies per `apps/bosund/src/commands.ts` (preserves `"auto"`).
pub fn parse_permission_mode_command(s: &str) -> Option<PermissionMode> {
    match s {
        "read_only" => Some(PermissionMode::ReadOnly),
        "approval_required" | "approval-required" => Some(PermissionMode::ApprovalRequired),
        "auto" => Some(PermissionMode::Auto),
        "auto_edit" => Some(PermissionMode::AutoEdit),
        "full_access" => Some(PermissionMode::FullAccess),
        _ => None,
    }
}

/// Exact canonical wire string for a `PermissionMode`.
pub const fn permission_mode_wire_str(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::ReadOnly => "read_only",
        PermissionMode::ApprovalRequired => "approval_required",
        PermissionMode::Auto => "auto",
        PermissionMode::AutoEdit => "auto_edit",
        PermissionMode::FullAccess => "full_access",
    }
}

/// Strictly parses `ModelEffort` (`low`, `medium`, `high`, `xhigh`, `max`); rejects with `unsupported_setting`.
pub fn parse_model_effort(s: &str) -> Result<ModelEffort, ThreadOpError> {
    match s {
        "low" => Ok(ModelEffort::Low),
        "medium" => Ok(ModelEffort::Medium),
        "high" => Ok(ModelEffort::High),
        "xhigh" => Ok(ModelEffort::Xhigh),
        "max" => Ok(ModelEffort::Max),
        _ => Err(ThreadOpError::new(
            "unsupported_setting",
            format!("unsupported effort '{s}'"),
        )),
    }
}

pub const fn model_effort_wire_str(effort: ModelEffort) -> &'static str {
    match effort {
        ModelEffort::Low => "low",
        ModelEffort::Medium => "medium",
        ModelEffort::High => "high",
        ModelEffort::Xhigh => "xhigh",
        ModelEffort::Max => "max",
    }
}

fn as_obj<'a>(value: &'a Value) -> Result<&'a Map<String, Value>, ThreadOpError> {
    value
        .as_object()
        .ok_or_else(|| ThreadOpError::invalid("command body must be a JSON object"))
}

fn ensure_allowed_keys(map: &Map<String, Value>, allowed: &[&str]) -> Result<(), ThreadOpError> {
    for k in map.keys() {
        if !allowed.contains(&k.as_str()) {
            return Err(ThreadOpError::invalid(format!("unexpected field '{k}'")));
        }
    }
    Ok(())
}

fn ensure_exact_keys(
    map: &Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> Result<(), ThreadOpError> {
    for &req in required {
        if !map.contains_key(req) {
            return Err(ThreadOpError::invalid(format!("missing field '{req}'")));
        }
    }
    for k in map.keys() {
        if !required.contains(&k.as_str()) && !optional.contains(&k.as_str()) {
            return Err(ThreadOpError::invalid(format!("unexpected field '{k}'")));
        }
    }
    Ok(())
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f)
}

fn read_id(map: &Map<String, Value>, key: &str) -> Result<String, ThreadOpError> {
    let s = map
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ThreadOpError::invalid(format!("{key} must be an id")))?;
    if !is_command_id(s) {
        return Err(ThreadOpError::invalid(format!("{key} must be an id")));
    }
    Ok(s.to_owned())
}

fn read_text(
    map: &Map<String, Value>,
    key: &str,
    allow_empty: bool,
) -> Result<String, ThreadOpError> {
    let s = map
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ThreadOpError::invalid(format!("{key} must be text")))?;
    if (!allow_empty && s.is_empty()) || utf16_len(s) > MAX_COMMAND_TEXT_UNITS {
        return Err(ThreadOpError::invalid(format!("{key} must be text")));
    }
    Ok(s.to_owned())
}

fn read_safe_u64(map: &Map<String, Value>, key: &str, min: u64) -> Result<u64, ThreadOpError> {
    let n = map
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| ThreadOpError::invalid(format!("{key} must be a safe integer")))?;
    if n < min || n > MAX_SAFE_INTEGER {
        return Err(ThreadOpError::invalid(format!(
            "{key} must be an integer >= {min}"
        )));
    }
    Ok(n)
}

fn read_safe_non_neg_i64(value: &Value, key: &str) -> Result<i64, ThreadOpError> {
    let n = value
        .as_u64()
        .ok_or_else(|| ThreadOpError::invalid(format!("{key} must be a non-negative integer")))?;
    if n > MAX_SAFE_INTEGER {
        return Err(ThreadOpError::invalid(format!(
            "{key} exceeds safe integer bound"
        )));
    }
    Ok(n as i64)
}

fn read_v1_runtime(map: &Map<String, Value>, key: &str) -> Result<RuntimeId, ThreadOpError> {
    let raw = read_id(map, key)?;
    raw.parse::<RuntimeId>().map_err(|_| {
        ThreadOpError::new(
            "runtime_unavailable",
            format!("runtime '{raw}' is not available in V1"),
        )
    })
}

fn cut_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_owned()
}

// ---------------------------------------------------------------------------
// 1. Exact Wire Parsers
// ---------------------------------------------------------------------------

// --- Workspace Selection (`packages/protocol/src/workspace.ts`) ---

/// Thread creation/fork workspace selection (§5.11).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "workspace", rename_all = "snake_case")]
pub enum WorkspaceSelection {
    /// Existing registered project checkout (`workspace` omitted or `"shared"`).
    Shared,
    /// Newly created Bosun-managed git worktree (`workspace: "worktree"`, optional `base`).
    Worktree {
        #[serde(skip_serializing_if = "Option::is_none")]
        base: Option<String>,
    },
    /// Attach to an existing managed or linked worktree (`workspace: "attach"`, `worktree: "thr_*" | "wtl_*"`).
    Attach { worktree: String },
}

/// Parses `{ workspace, base, worktree }` matching `packages/protocol/src/workspace.ts:parseWorkspaceSelection`.
pub fn parse_workspace_selection(
    map: &Map<String, Value>,
    allow_attach: bool,
) -> Result<WorkspaceSelection, ThreadOpError> {
    let workspace = map.get("workspace").filter(|v| !v.is_null());
    let base = map.get("base").filter(|v| !v.is_null());
    let worktree = map.get("worktree").filter(|v| !v.is_null());

    if allow_attach && workspace.and_then(Value::as_str) == Some("attach") {
        let wt = worktree
            .and_then(Value::as_str)
            .filter(|s| is_worktree_id(s))
            .ok_or_else(|| ThreadOpError::invalid("attach requires a valid worktree id"))?;
        if base.is_some() {
            return Err(ThreadOpError::invalid("attach must not include base"));
        }
        return Ok(WorkspaceSelection::Attach {
            worktree: wt.to_owned(),
        });
    }

    if worktree.is_some() {
        return Err(ThreadOpError::invalid(
            "worktree is only allowed when workspace is attach",
        ));
    }

    let ws_str = match workspace {
        None => None,
        Some(Value::String(s)) if s == "shared" || s == "worktree" => Some(s.as_str()),
        Some(_) => {
            return Err(ThreadOpError::invalid(
                "workspace must be shared, worktree, or attach",
            ));
        }
    };

    let parsed_base = match base {
        None => None,
        Some(Value::String(b))
            if ws_str == Some("worktree")
                && !b.is_empty()
                && utf16_len(b) <= 1024
                && !b.contains('\0') =>
        {
            Some(b.clone())
        }
        Some(_) => {
            return Err(ThreadOpError::new(
                "invalid_base",
                "base requires workspace=worktree and a valid ref string",
            ));
        }
    };

    if ws_str == Some("worktree") {
        Ok(WorkspaceSelection::Worktree { base: parsed_base })
    } else {
        Ok(WorkspaceSelection::Shared)
    }
}

// --- `queue_edit` (Real Client Wire Format + Legacy `{ action, item }`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum QueueEditAction {
    Cancel,
    ClearAll,
    Retry,
    Promote {
        #[serde(skip_serializing_if = "Option::is_none")]
        expected_run: Option<String>,
    },
    Text {
        text: String,
    },
}

/// Parsed `queue_edit` command supporting BOTH:
/// - Real Bosun desktop/mobile client wire format (`apps/bosund/src/commands.ts` lines 271-278):
///   `{ op: "queue_edit", thread, queuedItem, cancel: true | retry: true | promote: true, expectedRun | text: "..." }`
/// - Legacy format (`{ op: "queue_edit", thread, action: "cancel"|"retry"|"promote"|"text", item|itemId|id, text?, expectedRun? }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedQueueEdit {
    pub thread: String,
    pub queued_item: String,
    pub action: QueueEditAction,
}

impl ParsedQueueEdit {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("queue_edit") {
            return Err(ThreadOpError::invalid("op must be queue_edit"));
        }
        let thread = read_id(map, "thread")?;

        // Real Bosun client wire format (`queuedItem` + boolean flag or `text`).
        if map.contains_key("queuedItem") && !map.contains_key("action") {
            let queued_item = read_text(map, "queuedItem", false)?;
            if map.get("cancel").and_then(Value::as_bool) == Some(true) {
                return Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Cancel,
                });
            }
            if map.get("retry").and_then(Value::as_bool) == Some(true) {
                return Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Retry,
                });
            }
            if map.get("promote").and_then(Value::as_bool) == Some(true) {
                let expected_run = read_id(map, "expectedRun")?;
                return Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Promote {
                        expected_run: Some(expected_run),
                    },
                });
            }
            if map.get("text").and_then(Value::as_str).is_some() {
                let text = read_text(map, "text", false)?;
                return Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Text { text },
                });
            }
            return Err(ThreadOpError::invalid(
                "queue_edit needs text, cancel, promote or retry",
            ));
        }

        // Legacy `{ action, item }` format.
        let action_str = map
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                ThreadOpError::invalid("queue_edit needs queuedItem or legacy action")
            })?;
        let item = map
            .get("queuedItem")
            .or_else(|| map.get("item"))
            .or_else(|| map.get("itemId"))
            .or_else(|| map.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= MAX_COMMAND_TEXT_UNITS)
            .map(str::to_owned);

        match action_str {
            "cancel" => match item {
                Some(queued_item) => Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Cancel,
                }),
                None => Ok(Self {
                    thread,
                    queued_item: String::new(),
                    action: QueueEditAction::ClearAll,
                }),
            },
            "retry" => Ok(Self {
                thread,
                queued_item: item.unwrap_or_default(),
                action: QueueEditAction::Retry,
            }),
            "promote" => {
                let queued_item = item
                    .ok_or_else(|| ThreadOpError::invalid("queue_edit promote requires item"))?;
                let expected_run = match map.get("expectedRun").filter(|v| !v.is_null()) {
                    Some(_) => Some(read_id(map, "expectedRun")?),
                    None => None,
                };
                Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Promote { expected_run },
                })
            }
            "text" => {
                let queued_item =
                    item.ok_or_else(|| ThreadOpError::invalid("queue_edit text requires item"))?;
                let text = read_text(map, "text", false)?;
                Ok(Self {
                    thread,
                    queued_item,
                    action: QueueEditAction::Text { text },
                })
            }
            _ => Err(ThreadOpError::invalid("invalid queue_edit action")),
        }
    }
}

// --- `thread_create` (`apps/bosund/src/commands.ts` lines 188-204) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedThreadCreate {
    pub thread: String,
    pub nonce: String,
    /// `None` for scratch threads (`project: null`); `Some("prj_...")` for registered projects.
    pub project: Option<String>,
    pub runtime: RuntimeId,
    pub mode: PermissionMode,
    pub profile: Option<String>,
    pub model: Option<String>,
    pub effort: Option<ModelEffort>,
    pub fast: Option<bool>,
    pub workspace: WorkspaceSelection,
    pub title: Option<String>,
    /// `role: "project"`: the project's main chat.
    pub project_chat: bool,
    /// The thread on another machine that this one takes over.
    pub continues: Option<Continues>,
    /// When the person's device gives up on a creation with `continues`, in milliseconds.
    pub expires_at: Option<i64>,
    /// The main chat this Thread belongs to.
    pub home: Option<String>,
    /// The project's context, for when the main chat is on another machine.
    pub context: Option<crate::project_context::ProjectContext>,
    /// The document that says what this Thread has to do.
    #[serde(default)]
    pub brief: Option<crate::thread_brief::Brief>,
    /// The ticket that this Thread was started from.
    #[serde(default)]
    pub ticket: Option<String>,
    /// The open tickets of a main chat that moves here.
    #[serde(default)]
    pub tickets: Vec<crate::project_tickets::Ticket>,
    /// The Threads it is linked to from the start.
    #[serde(default)]
    pub(crate) links: Vec<crate::thread_links::LinkChange>,
}

/// The longest `continues.history`, in bytes.
pub const MAX_CONTINUES_HISTORY_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Continues {
    pub thread: String,
    /// A summary of the earlier conversation, written by the client.
    pub history: String,
    /// The `package` the other machine returned from `thread_move`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<BlobReference>,
}

fn parse_continues(value: &Value, thread: &str) -> Result<Continues, ThreadOpError> {
    let map = as_obj(value)?;
    ensure_allowed_keys(map, &["thread", "history", "package"])?;
    let from = read_id(map, "thread")?;
    if !is_thread_id(&from) || from == thread {
        return Err(ThreadOpError::invalid("continues.thread must be another thread"));
    }
    let history = map
        .get("history")
        .and_then(Value::as_str)
        .filter(|text| text.len() <= MAX_CONTINUES_HISTORY_BYTES)
        .ok_or_else(|| ThreadOpError::invalid("continues.history must be a short text"))?;
    let package = match map.get("package") {
        None => None,
        Some(package) => {
            ensure_allowed_keys(as_obj(package)?, &["blob", "fileKey", "size", "storageId"])?;
            let package: BlobReference = serde_json::from_value(package.clone())
                .map_err(|_| ThreadOpError::invalid("continues.package must be a blob"))?;
            Some(package)
        }
    };
    Ok(Continues { thread: from, history: history.to_owned(), package })
}

impl ParsedThreadCreate {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("thread_create") {
            return Err(ThreadOpError::invalid("op must be thread_create"));
        }
        let thread = read_id(map, "thread")?;
        if !is_thread_id(&thread) {
            return Err(ThreadOpError::invalid("thread must be a valid thr_ id"));
        }
        let nonce = map
            .get("nonce")
            .and_then(Value::as_str)
            .filter(|s| is_nonce(s))
            .ok_or_else(|| ThreadOpError::invalid("nonce must be base64url"))?
            .to_owned();

        let project_chat = match map.get("role").filter(|v| !v.is_null()) {
            None => false,
            Some(role) if role == PROJECT_CHAT_ROLE => true,
            Some(_) => return Err(ThreadOpError::invalid("role must be project")),
        };

        let home = match map.get("home").filter(|v| !v.is_null()) {
            None => None,
            Some(_) => Some(read_id(map, "home")?),
        };
        if home.as_ref().is_some_and(|home| project_chat || *home == thread || !is_thread_id(home)) {
            return Err(ThreadOpError::invalid("home must be the main chat of this Thread"));
        }
        let context = match map.get("context").filter(|v| !v.is_null()) {
            None => None,
            // A main chat brings it along from the machine it was on.
            Some(_) if home.is_none() && !(project_chat && map.contains_key("continues")) => {
                return Err(ThreadOpError::invalid("context requires home"));
            }
            Some(value) => Some(crate::project_context::ProjectContext::parse_snapshot(value)?),
        };
        let brief = match map.get("brief").filter(|v| !v.is_null()) {
            None => None,
            Some(_) if home.is_none() => return Err(ThreadOpError::invalid("brief requires home")),
            Some(value) => Some(crate::thread_brief::Brief::parse_first(value)?),
        };
        let ticket = match map.get("ticket").filter(|v| !v.is_null()).map(Value::as_str) {
            None => None,
            Some(Some(id)) if home.is_some() && crate::project_tickets::is_ticket_id(id) => Some(id.to_owned()),
            Some(_) => return Err(ThreadOpError::invalid("ticket must be a tkt_ id and requires home")),
        };
        let tickets = match map.get("tickets").filter(|v| !v.is_null()) {
            None => Vec::new(),
            Some(value) if project_chat && map.contains_key("continues") => crate::project_tickets::parse_moved(value)?,
            Some(_) => return Err(ThreadOpError::invalid("tickets belong to a main chat that moves")),
        };

        let links = match map.get("links").filter(|v| !v.is_null()) {
            None => Vec::new(),
            Some(_) if project_chat => return Err(ThreadOpError::invalid("a main chat has no links")),
            Some(value) => crate::thread_links::parse_changes(value, &thread)?,
        };

        let scratch = matches!(map.get("project"), Some(Value::Null));
        if scratch {
            let mut allowed = vec![
                "op", "thread", "nonce", "project", "runtime", "model", "effort", "fast", "mode",
                "ckpt", "profile", "role", "continues", "expiresAt", "home", "context",
                "brief", "ticket", "tickets", "links",
            ];
            if project_chat || home.is_some() {
                allowed.push("title");
            }
            ensure_allowed_keys(map, &allowed)?;
        }

        let project = if scratch {
            None
        } else {
            let pid = map
                .get("project")
                .and_then(Value::as_str)
                .filter(|s| is_project_id(s))
                .ok_or_else(|| ThreadOpError::invalid("project must be null or prj_*"))?;
            Some(pid.to_owned())
        };

        let runtime = read_v1_runtime(map, "runtime")?;

        let mode = match map.get("mode").filter(|v| !v.is_null()) {
            None => PermissionMode::AutoEdit,
            Some(Value::String(s)) => parse_permission_mode_command(s)
                .ok_or_else(|| ThreadOpError::invalid("mode must be a valid permission mode"))?,
            Some(_) => return Err(ThreadOpError::invalid("mode must be a string")),
        };

        let profile = match map.get("profile").filter(|v| !v.is_null()) {
            None => None,
            Some(_) => Some(read_id(map, "profile")?),
        };

        let model = match map.get("model").filter(|v| !v.is_null()) {
            None => None,
            Some(_) => Some(read_text(map, "model", false)?),
        };

        let effort = match map.get("effort").filter(|v| !v.is_null()) {
            None => None,
            Some(Value::String(s)) => Some(parse_model_effort(s)?),
            Some(_) => {
                return Err(ThreadOpError::new(
                    "unsupported_setting",
                    "effort must be a valid model effort",
                ));
            }
        };

        let fast = match map.get("fast").filter(|v| !v.is_null()) {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err(ThreadOpError::invalid("fast must be a boolean")),
        };

        let workspace = if scratch {
            WorkspaceSelection::Shared
        } else {
            parse_workspace_selection(map, true)?
        };

        let title = map
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= MAX_COMMAND_TEXT_UNITS)
            .map(str::to_owned);

        let continues = match map.get("continues") {
            None => None,
            Some(value) => Some(parse_continues(value, &thread)?),
        };
        // Creating it after the device cancelled the move would leave two threads.
        let expires_at = match (&continues, map.get("expiresAt")) {
            (None, None) => None,
            (Some(_), Some(at)) => Some(
                at.as_i64()
                    .filter(|at| *at >= 0)
                    .ok_or_else(|| ThreadOpError::invalid("expiresAt must be a time"))?,
            ),
            _ => return Err(ThreadOpError::invalid("expiresAt belongs to continues")),
        };

        Ok(Self {
            thread,
            nonce,
            project,
            runtime,
            mode,
            profile,
            model,
            effort,
            fast,
            workspace,
            title,
            project_chat,
            continues,
            expires_at,
            home,
            context,
            brief,
            ticket,
            tickets,
            links,
        })
    }

    /// Whether the device that asked for it has given up meanwhile.
    pub(crate) fn expired(&self) -> bool {
        self.expires_at.is_some_and(|at| at <= chrono::Utc::now().timestamp_millis())
    }

    /// Profile enforcement matching `apps/bosund/src/bosund.ts:admitCreateProfile` (§5.3).
    pub fn validate_profile(&self) -> Result<Option<&'static str>, ThreadOpError> {
        match profile_for_runtime(self.runtime) {
            None => {
                if self.profile.is_some() {
                    return Err(ThreadOpError::invalid(
                        "profile is only valid for profile-mediated runtimes",
                    ));
                }
                Ok(None)
            }
            Some(expected) => {
                if self.profile.as_deref() != Some(expected)
                    || !runtime_offers_mode(self.runtime, self.mode)
                {
                    return Err(ThreadOpError::new(
                        "unsupported_setting",
                        "profile runtime requires its profile and approval_required or auto_edit mode",
                    ));
                }
                Ok(Some(expected))
            }
        }
    }
}

// --- `send` (`apps/bosund/src/commands.ts` lines 98-122, 168-187 + `send.ts`) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendDelivery {
    New,
    Queue,
    Steer,
}

impl SendDelivery {
    pub const fn as_str(self) -> &'static str {
        match self {
            SendDelivery::New => "new",
            SendDelivery::Queue => "queue",
            SendDelivery::Steer => "steer",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub blob: String,
    pub file_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
    /// Generated bytes are available through the writer's same-host blob broker.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub writer_local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendRef {
    #[serde(rename = "ref")]
    pub ref_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedSend {
    pub thread: String,
    pub text: String,
    pub delivery: SendDelivery,
    pub expected_run: Option<String>,
    pub attachments: Vec<AttachmentMeta>,
    pub refs: Vec<SendRef>,
    pub not_after: Option<i64>,
}

impl ParsedSend {
    /// Parses `send` without checking `notAfter` against wall clock.
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("send") {
            return Err(ThreadOpError::invalid("op must be send"));
        }
        let thread = read_id(map, "thread")?;
        let delivery = match map.get("delivery").and_then(Value::as_str) {
            Some("new") => SendDelivery::New,
            Some("queue") => SendDelivery::Queue,
            Some("steer") => SendDelivery::Steer,
            _ => return Err(ThreadOpError::invalid("invalid delivery")),
        };
        let expected_run = match map.get("expectedRun").filter(|v| !v.is_null()) {
            None => None,
            Some(_) => Some(read_id(map, "expectedRun")?),
        };
        if delivery == SendDelivery::Steer && expected_run.is_none() {
            return Err(ThreadOpError::invalid("steer needs expectedRun"));
        }

        let attachments = match map.get("attachments").filter(|v| !v.is_null()) {
            None => Vec::new(),
            Some(Value::Array(items)) => parse_attachment_metas(items)?,
            Some(_) => return Err(ThreadOpError::invalid("attachments must be a list")),
        };

        let refs = match map.get("refs").filter(|v| !v.is_null()) {
            None => Vec::new(),
            Some(Value::Array(items)) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let obj = item
                        .as_object()
                        .ok_or_else(|| ThreadOpError::invalid("ref entry must be an object"))?;
                    out.push(SendRef {
                        ref_id: read_id(obj, "ref")?,
                    });
                }
                out
            }
            Some(_) => return Err(ThreadOpError::invalid("refs must be a list")),
        };

        let not_after = if let Some(raw_na) = map.get("notAfter") {
            Some(read_safe_non_neg_i64(raw_na, "notAfter")?)
        } else {
            None
        };

        let allow_empty = !attachments.is_empty() || !refs.is_empty();
        let text = read_text(map, "text", allow_empty)?;

        Ok(Self {
            thread,
            text,
            delivery,
            expected_run,
            attachments,
            refs,
            not_after,
        })
    }

    /// Parses `send` AND enforces `notAfter` admission against `now_ms` (§5.2, #918).
    pub fn parse_at(body: &Value, now_ms: i64) -> Result<Self, ThreadOpError> {
        let parsed = Self::parse(body)?;
        parsed.check_not_after(now_ms)?;
        Ok(parsed)
    }

    /// Admission check for `notAfter` matching `packages/protocol/src/send.ts:checkSendNotAfterAdmission`.
    pub fn check_not_after(&self, now_ms: i64) -> Result<(), ThreadOpError> {
        let Some(not_after) = self.not_after else {
            return Ok(());
        };
        if not_after < 0 || (not_after as u64) > MAX_SAFE_INTEGER {
            return Err(ThreadOpError::invalid(
                "field notAfter must be a safe non-negative integer",
            ));
        }
        if not_after <= now_ms {
            return Err(ThreadOpError::new("expired", "send deadline has passed"));
        }
        if not_after - now_ms > SEND_NOT_AFTER_MAX_TTL_MS + SEND_CLOCK_SKEW_MS {
            return Err(ThreadOpError::invalid("send deadline is too far ahead"));
        }
        Ok(())
    }

    /// Pre-dispatch expiry check matching `packages/protocol/src/send.ts:isSendNotAfterExpired`.
    pub fn is_expired(&self, now_ms: i64) -> bool {
        self.not_after.is_some_and(|na| na <= now_ms)
    }
}

pub(crate) fn parse_attachment_metas(items: &[Value]) -> Result<Vec<AttachmentMeta>, ThreadOpError> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let obj = item.as_object().ok_or_else(|| {
            ThreadOpError::invalid("attachment needs id, name, mime and size")
        })?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ThreadOpError::invalid("attachment needs id, name, mime and size"))?;
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| ThreadOpError::invalid("attachment needs id, name, mime and size"))?;
        let mime = obj
            .get("mime")
            .and_then(Value::as_str)
            .ok_or_else(|| ThreadOpError::invalid("attachment needs id, name, mime and size"))?;
        let size_val = obj
            .get("size")
            .ok_or_else(|| ThreadOpError::invalid("attachment needs id, name, mime and size"))?;
        if !size_val.is_number() {
            return Err(ThreadOpError::invalid(
                "attachment needs id, name, mime and size",
            ));
        }
        let limit = if mime.starts_with("image/") {
            MAX_IMAGE_ATTACHMENT_BYTES
        } else {
            MAX_FILE_ATTACHMENT_BYTES
        };
        let Some(size) = size_val.as_u64() else {
            return Err(ThreadOpError::new("too_large", "attachment size invalid"));
        };
        if size > limit {
            return Err(ThreadOpError::new(
                "too_large",
                "attachment exceeds size limit",
            ));
        }
        let blob = obj
            .get("blob")
            .and_then(Value::as_str)
            .filter(|s| is_blob_id(s))
            .ok_or_else(|| {
                ThreadOpError::new("attachment_unavailable", "invalid attachment blob")
            })?;
        let file_key = obj
            .get("fileKey")
            .and_then(Value::as_str)
            .filter(|s| is_blob_id(s))
            .ok_or_else(|| {
                ThreadOpError::new("attachment_unavailable", "invalid attachment fileKey")
            })?;
        let storage_id = match obj.get("storageId") {
            None => None,
            Some(Value::String(s)) if is_storage_id(s) => Some(s.clone()),
            Some(_) => {
                return Err(ThreadOpError::new(
                    "attachment_unavailable",
                    "invalid attachment storageId",
                ));
            }
        };
        let width = obj
            .get("width")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 0);
        let height = obj
            .get("height")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 0);
        out.push(AttachmentMeta {
            id: id.to_owned(),
            name: name.to_owned(),
            mime: mime.to_owned(),
            size,
            blob: blob.to_owned(),
            file_key: file_key.to_owned(),
            storage_id,
            writer_local: false,
            width,
            height,
        });
    }
    Ok(out)
}

// --- `interrupt` & `thread_settings` (`apps/bosund/src/commands.ts` lines 248-270) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedInterrupt {
    pub thread: String,
    pub run: String,
    pub force: bool,
}

impl ParsedInterrupt {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("interrupt") {
            return Err(ThreadOpError::invalid("op must be interrupt"));
        }
        Ok(Self {
            thread: read_id(map, "thread")?,
            run: read_id(map, "run")?,
            force: map.get("force").and_then(Value::as_bool) == Some(true),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedThreadSettings {
    pub thread: String,
    pub expected_runtime: Option<String>,
    pub expected_runtime_epoch: Option<u64>,
    pub profile: Option<String>,
    /// `None` = omitted, `Some(None)` = explicit `null` (reset to default), `Some(Some(v))` = set value.
    pub model: Option<Option<String>>,
    pub effort: Option<Option<ModelEffort>>,
    pub fast: Option<Option<bool>>,
}

impl ParsedThreadSettings {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("thread_settings") {
            return Err(ThreadOpError::invalid("op must be thread_settings"));
        }
        ensure_allowed_keys(
            map,
            &[
                "op",
                "thread",
                "model",
                "effort",
                "fast",
                "ckpt",
                "expectedRuntime",
                "expectedRuntimeEpoch",
                "profile",
            ],
        )?;
        let thread = read_id(map, "thread")?;
        if !map.contains_key("model")
            && !map.contains_key("effort")
            && !map.contains_key("fast")
            && !map.contains_key("profile")
        {
            return Err(ThreadOpError::invalid(
                "thread_settings requires at least one setting field",
            ));
        }

        let expected_runtime = match map.get("expectedRuntime") {
            None => None,
            Some(_) => Some(read_id(map, "expectedRuntime")?),
        };
        let expected_runtime_epoch = match map.get("expectedRuntimeEpoch") {
            None => None,
            Some(_) => Some(read_safe_u64(map, "expectedRuntimeEpoch", 0)?),
        };
        let profile = match map.get("profile") {
            None => None,
            Some(_) => Some(read_id(map, "profile")?),
        };
        let model = match map.get("model") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(_) => Some(Some(read_text(map, "model", false)?)),
        };
        let effort = match map.get("effort") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => Some(Some(parse_model_effort(s)?)),
            Some(_) => {
                return Err(ThreadOpError::new(
                    "unsupported_setting",
                    "effort must be a valid model effort or null",
                ));
            }
        };
        let fast = match map.get("fast") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::Bool(b)) => Some(Some(*b)),
            Some(_) => return Err(ThreadOpError::invalid("fast must be a boolean or null")),
        };

        Ok(Self {
            thread,
            expected_runtime,
            expected_runtime_epoch,
            profile,
            model,
            effort,
            fast,
        })
    }
}

// --- `thread_runtime_switch` (`apps/bosund/src/commands.ts` lines 205-220) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedThreadRuntimeSwitch {
    pub thread: String,
    pub expected_runtime_epoch: u64,
    pub runtime: RuntimeId,
    pub profile: Option<String>,
    pub pause_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: Option<bool>,
}

impl ParsedThreadRuntimeSwitch {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("thread_runtime_switch") {
            return Err(ThreadOpError::invalid("op must be thread_runtime_switch"));
        }
        ensure_allowed_keys(
            map,
            &[
                "op",
                "thread",
                "expectedRuntimeEpoch",
                "runtime",
                "model",
                "effort",
                "fast",
                "ckpt",
                "pauseId",
                "profile",
            ],
        )?;
        let thread = read_id(map, "thread")?;
        let expected_runtime_epoch = read_safe_u64(map, "expectedRuntimeEpoch", 0)?;
        let runtime = read_v1_runtime(map, "runtime")?;
        let profile = match map.get("profile") {
            None => None,
            Some(_) => Some(read_id(map, "profile")?),
        };
        let pause_id = match map.get("pauseId") {
            None => None,
            Some(_) => Some(read_id(map, "pauseId")?),
        };
        let model = match map.get("model") {
            None => None,
            Some(_) => Some(read_text(map, "model", false)?),
        };
        let effort = match map.get("effort") {
            None => None,
            Some(_) => Some(read_text(map, "effort", false)?),
        };
        let fast = match map.get("fast") {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err(ThreadOpError::invalid("fast must be a boolean")),
        };

        Ok(Self {
            thread,
            expected_runtime_epoch,
            runtime,
            profile,
            pause_id,
            model,
            effort,
            fast,
        })
    }

    /// Switch profile & effort admission matching `apps/bosund/src/thread.ts:admitSwitchProfile`.
    pub fn validate_profile_and_effort(
        &self,
        current_mode: PermissionMode,
    ) -> Result<Option<&'static str>, ThreadOpError> {
        if let Some(ref eff) = self.effort {
            if parse_model_effort(eff).is_err() {
                return Err(ThreadOpError::new(
                    "unsupported_target",
                    format!("unsupported effort '{eff}'"),
                ));
            }
        }
        match profile_for_runtime(self.runtime) {
            None => {
                if self.profile.is_some() {
                    return Err(ThreadOpError::invalid(
                        "profile is not valid for non-profile runtime",
                    ));
                }
                Ok(None)
            }
            Some(expected) => {
                if self.profile.as_deref() != Some(expected)
                    || current_mode == PermissionMode::ReadOnly
                {
                    return Err(ThreadOpError::new(
                        "unsupported_target",
                        "profile runtime switch requires matching profile and non-read_only mode",
                    ));
                }
                Ok(Some(expected))
            }
        }
    }
}

// --- `thread_fork` & `thread_fork_seed_settle` (`commands.ts` lines 228-247) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkMethod {
    Context,
    Native,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedThreadFork {
    pub thread: String,
    pub nonce: String,
    pub source_thread: String,
    pub item: String,
    pub expected_runtime_epoch: u64,
    pub method: ForkMethod,
    pub mode: PermissionMode,
    pub profile: Option<String>,
    pub workspace: WorkspaceSelection,
}

impl ParsedThreadFork {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("thread_fork") {
            return Err(ThreadOpError::invalid("op must be thread_fork"));
        }
        ensure_allowed_keys(
            map,
            &[
                "op",
                "thread",
                "nonce",
                "sourceThread",
                "item",
                "expectedRuntimeEpoch",
                "method",
                "mode",
                "profile",
                "workspace",
                "base",
                "ckpt",
            ],
        )?;
        let thread = read_id(map, "thread")?;
        let nonce = map
            .get("nonce")
            .and_then(Value::as_str)
            .filter(|s| is_nonce(s))
            .ok_or_else(|| ThreadOpError::invalid("nonce must be base64url"))?
            .to_owned();
        let source_thread = read_id(map, "sourceThread")?;
        let item = read_id(map, "item")?;
        let expected_runtime_epoch = read_safe_u64(map, "expectedRuntimeEpoch", 0)?;
        let method = match map.get("method").and_then(Value::as_str) {
            Some("context") => ForkMethod::Context,
            Some("native") => ForkMethod::Native,
            _ => return Err(ThreadOpError::invalid("method must be context or native")),
        };
        let mode = map
            .get("mode")
            .and_then(Value::as_str)
            .and_then(parse_permission_mode_command)
            .ok_or_else(|| ThreadOpError::invalid("mode must be a valid permission mode"))?;
        let profile = match map.get("profile") {
            None => None,
            Some(Value::String(s)) if is_v1_profile_id(s) => Some(s.clone()),
            Some(_) => return Err(ThreadOpError::invalid("invalid fork profile id")),
        };
        let workspace = parse_workspace_selection(map, false)?;

        Ok(Self {
            thread,
            nonce,
            source_thread,
            item,
            expected_runtime_epoch,
            method,
            mode,
            profile,
            workspace,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkSeedChoice {
    Resend,
    Without,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedThreadForkSeedSettle {
    pub thread: String,
    pub item: String,
    pub attempt: String,
    pub choice: ForkSeedChoice,
}

impl ParsedThreadForkSeedSettle {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("thread_fork_seed_settle") {
            return Err(ThreadOpError::invalid("op must be thread_fork_seed_settle"));
        }
        ensure_allowed_keys(map, &["op", "thread", "item", "attempt", "choice", "ckpt"])?;
        let thread = read_id(map, "thread")?;
        let item = read_id(map, "item")?;
        let attempt = map
            .get("attempt")
            .and_then(Value::as_str)
            .filter(|s| is_fork_seed_attempt(s))
            .ok_or_else(|| ThreadOpError::invalid("attempt must match fsa_<26 base32>"))?
            .to_owned();
        let choice = match map.get("choice").and_then(Value::as_str) {
            Some("resend") => ForkSeedChoice::Resend,
            Some("without") => ForkSeedChoice::Without,
            _ => return Err(ThreadOpError::invalid("choice must be resend or without")),
        };
        Ok(Self {
            thread,
            item,
            attempt,
            choice,
        })
    }
}

// --- `thread_delete` (`packages/identity/src/thread-deletion.ts` + `apps/client/src/data/thread-deletion.ts`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedThreadDelete {
    pub thread: String,
    pub expires_at: i64,
    pub ckpt: Option<ListCheckpoint>,
}

impl ParsedThreadDelete {
    /// Parses a `thread_delete` command body (exact closed fields `op`, `thread`, `expiresAt`, optional `ckpt`).
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_exact_keys(map, &["op", "thread", "expiresAt"], &["ckpt"])?;
        if map.get("op").and_then(Value::as_str) != Some("thread_delete") {
            return Err(ThreadOpError::invalid("op must be thread_delete"));
        }
        let thread = map
            .get("thread")
            .and_then(Value::as_str)
            .filter(|s| is_thread_id(s))
            .ok_or_else(|| ThreadOpError::invalid("Invalid thread id"))?
            .to_owned();
        let expires_at = map
            .get("expiresAt")
            .ok_or_else(|| ThreadOpError::invalid("missing expiresAt"))
            .and_then(|v| read_safe_non_neg_i64(v, "expiresAt"))?;
        let ckpt = match map.get("ckpt") {
            None => None,
            Some(v) => Some(parse_checkpoint(v)?),
        };
        Ok(Self {
            thread,
            expires_at,
            ckpt,
        })
    }

    /// Strictly parses a signed `thread_delete` body requiring `ckpt` (`parseThreadDeleteCommand`).
    pub fn parse_strict(body: &Value) -> Result<Self, ThreadOpError> {
        let parsed = Self::parse(body)?;
        if parsed.ckpt.is_none() {
            return Err(ThreadOpError::invalid("thread_delete requires ckpt"));
        }
        Ok(parsed)
    }

    /// Enforces §5.2.4 deadline bounds (`expiresAt <= now` -> `expired`, `expiresAt - now > 300_000` -> `invalid`).
    pub fn check_deadline(&self, now_ms: i64) -> Result<(), ThreadOpError> {
        if self.expires_at <= now_ms {
            return Err(ThreadOpError::new(
                "expired",
                "Thread deletion deadline elapsed",
            ));
        }
        if self.expires_at - now_ms > THREAD_DELETE_MAX_TTL_MS {
            return Err(ThreadOpError::invalid(
                "Thread deletion deadline too far ahead",
            ));
        }
        Ok(())
    }

    /// Signs a relay `thread_deleted` marker using `identity_ext::sign_thread_deleted`.
    pub fn build_signed_marker(
        &self,
        list: &DeviceList,
        writer: &DeviceIdentity,
        tnonce: &str,
        head: ThreadDeletionHead,
    ) -> Result<Value, ThreadOpError> {
        Ok(sign_thread_deleted(list, writer, &self.thread, tnonce, head)?)
    }

    /// Builds the exact closed `accepted/applied` reply matching `parseThreadDeleteReply`.
    pub fn build_accepted_reply(
        &self,
        reply_to: &str,
        at: i64,
        ckpt: Option<&ListCheckpoint>,
    ) -> Result<Value, ThreadOpError> {
        build_thread_delete_accepted_reply(reply_to, &self.thread, at, ckpt)
    }
}

// --- `limit_resume` (`packages/protocol/src/validate.ts` lines 195-216) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitResumeTarget {
    Run(String),
    Attempt(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedLimitResume {
    pub thread: String,
    pub pause_id: String,
    pub target: LimitResumeTarget,
    pub enabled: bool,
    pub now: Option<bool>,
    pub end: bool,
}

impl ParsedLimitResume {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_allowed_keys(
            map,
            &[
                "op", "thread", "pauseId", "run", "attempt", "enabled", "now", "end", "origin",
                "ckpt",
            ],
        )?;
        if map.get("op").and_then(Value::as_str) != Some("limit_resume") {
            return Err(ThreadOpError::invalid("op must be limit_resume"));
        }
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let has_run = map.contains_key("run");
        let has_attempt = map.contains_key("attempt");
        if has_run == has_attempt {
            return Err(ThreadOpError::invalid(
                "exactly one of run and attempt is required",
            ));
        }
        let thread = read_id(map, "thread")?;
        let pause_id = read_id(map, "pauseId")?;
        let enabled = map
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| ThreadOpError::invalid("enabled must be a boolean"))?;
        let now = match map.get("now") {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err(ThreadOpError::invalid("now must be a boolean")),
        };
        if now == Some(true) && !enabled {
            return Err(ThreadOpError::invalid("now requires enabled"));
        }
        let end = match map.get("end") {
            None => false,
            Some(Value::Bool(true)) if !enabled && now.is_none() && !has_attempt => true,
            Some(_) => {
                return Err(ThreadOpError::invalid(
                    "end ends a thread's own pause, without a continue",
                ));
            }
        };
        let target = if has_run {
            LimitResumeTarget::Run(read_id(map, "run")?)
        } else {
            LimitResumeTarget::Attempt(read_id(map, "attempt")?)
        };
        Ok(Self {
            thread,
            pause_id,
            target,
            enabled,
            now,
            end,
        })
    }
}

// --- `session_restart` (`apps/bosund/src/commands.ts` lines 157-159) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedSessionRestart {
    pub thread: String,
}

impl ParsedSessionRestart {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_allowed_keys(map, &["op", "thread", "ckpt"])?;
        if map.get("op").and_then(Value::as_str) != Some("session_restart") {
            return Err(ThreadOpError::invalid("op must be session_restart"));
        }
        let thread = read_id(map, "thread")?;
        Ok(Self { thread })
    }
}

// --- `artifact_reply` & `artifact_delete` (`packages/protocol/src/artifact.ts`) ---

/// Validates relative HTML entry paths inside a `site` archive (`artifact.ts:isArtifactEntryPath`).
pub fn is_artifact_entry_path(s: &str) -> bool {
    if s.is_empty() || s.len() > MAX_ARTIFACT_ENTRY_LENGTH {
        return false;
    }
    if s.starts_with('/')
        || s.ends_with('/')
        || s.contains('\\')
        || s.contains('?')
        || s.contains('#')
        || has_control_chars(s)
    {
        return false;
    }
    for seg in s.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
    }
    let lower = s.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

/// Normalizes an artifact title for wire use (`artifact.ts:normalizeArtifactTitle`).
pub fn normalize_artifact_title(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_ctrl = false;
    for ch in raw.chars() {
        if (ch as u32) <= 0x1f || (ch as u32) == 0x7f {
            if !prev_ctrl {
                cleaned.push(' ');
                prev_ctrl = true;
            }
        } else {
            cleaned.push(ch);
            prev_ctrl = false;
        }
    }
    let trimmed = cleaned.trim();
    if utf16_len(trimmed) <= MAX_ARTIFACT_TITLE_LENGTH {
        return trimmed.to_owned();
    }
    let mut out = String::new();
    let mut units = 0usize;
    for ch in trimmed.chars() {
        let need = ch.len_utf16();
        if units + need > MAX_ARTIFACT_TITLE_LENGTH {
            break;
        }
        out.push(ch);
        units += need;
    }
    out.trim_end().to_owned()
}

/// Returns the length of the longest contiguous backtick run in `text`.
pub fn longest_backtick_run(text: &str) -> usize {
    let mut max_run = 0usize;
    let mut cur = 0usize;
    for b in text.bytes() {
        if b == b'`' {
            cur += 1;
            if cur > max_run {
                max_run = cur;
            }
        } else {
            cur = 0;
        }
    }
    max_run
}

/// Iteratively checks nesting depth and exact UTF-8 byte length of `JSON.stringify(value, null, 2)`.
pub fn measure_pretty_json_bytes(
    value: &Value,
    max_depth: usize,
    max_pretty_bytes: usize,
) -> Result<usize, ThreadOpError> {
    enum Frame<'a> {
        Val(&'a Value, usize),
        Raw(usize),
    }

    let mut stack = vec![Frame::Val(value, 0)];
    let mut total = 0usize;
    let add = |total: &mut usize, n: usize| -> Result<(), ThreadOpError> {
        *total = total.saturating_add(n);
        if *total > max_pretty_bytes {
            return Err(ThreadOpError::new(
                "too_large",
                format!("artifact reply pretty-printed JSON exceeds {max_pretty_bytes} bytes"),
            ));
        }
        Ok(())
    };

    while let Some(frame) = stack.pop() {
        match frame {
            Frame::Raw(bytes) => add(&mut total, bytes)?,
            Frame::Val(v, depth) => match v {
                Value::Null => add(&mut total, 4)?,
                Value::Bool(true) => add(&mut total, 4)?,
                Value::Bool(false) => add(&mut total, 5)?,
                Value::Number(n) => {
                    if let Some(f) = n.as_f64() {
                        if !f.is_finite() {
                            return Err(ThreadOpError::invalid(
                                "artifact reply data must not contain NaN or Infinity",
                            ));
                        }
                    }
                    add(&mut total, serde_json::to_string(n)?.len())?;
                }
                Value::String(s) => add(&mut total, serde_json::to_string(s)?.len())?,
                Value::Array(arr) => {
                    let next_depth = depth + 1;
                    if next_depth > max_depth {
                        return Err(ThreadOpError::invalid(format!(
                            "artifact reply data exceeds max nesting depth of {max_depth}"
                        )));
                    }
                    if arr.is_empty() {
                        add(&mut total, 2)?;
                        continue;
                    }
                    add(&mut total, 2)?; // "[\n"
                    let child_indent = next_depth * 2;
                    let close_indent = depth * 2;
                    let min_bytes =
                        arr.len() * (child_indent + 2) + (arr.len() - 1) + close_indent + 1;
                    if total.saturating_add(min_bytes) > max_pretty_bytes {
                        return Err(ThreadOpError::new(
                            "too_large",
                            format!(
                                "artifact reply pretty-printed JSON exceeds {max_pretty_bytes} bytes"
                            ),
                        ));
                    }
                    stack.push(Frame::Raw(close_indent + 1));
                    for (i, item) in arr.iter().enumerate().rev() {
                        stack.push(Frame::Raw(if i == arr.len() - 1 { 1 } else { 2 }));
                        stack.push(Frame::Val(item, next_depth));
                        stack.push(Frame::Raw(child_indent));
                    }
                }
                Value::Object(obj) => {
                    let next_depth = depth + 1;
                    if next_depth > max_depth {
                        return Err(ThreadOpError::invalid(format!(
                            "artifact reply data exceeds max nesting depth of {max_depth}"
                        )));
                    }
                    if obj.is_empty() {
                        add(&mut total, 2)?;
                        continue;
                    }
                    add(&mut total, 2)?; // "{\n"
                    let child_indent = next_depth * 2;
                    let close_indent = depth * 2;
                    let entries: Vec<(&String, &Value)> = obj.iter().collect();
                    let min_bytes =
                        entries.len() * (child_indent + 6) + (entries.len() - 1) + close_indent + 1;
                    if total.saturating_add(min_bytes) > max_pretty_bytes {
                        return Err(ThreadOpError::new(
                            "too_large",
                            format!(
                                "artifact reply pretty-printed JSON exceeds {max_pretty_bytes} bytes"
                            ),
                        ));
                    }
                    let mut key_budget = total.saturating_add(close_indent + 1);
                    let mut key_bytes = Vec::with_capacity(entries.len());
                    for (i, (k, _)) in entries.iter().enumerate() {
                        let prefix = child_indent + serde_json::to_string(k)?.len() + 2;
                        key_bytes.push(prefix);
                        key_budget = key_budget.saturating_add(
                            prefix + 1 + if i == entries.len() - 1 { 1 } else { 2 },
                        );
                        if key_budget > max_pretty_bytes {
                            return Err(ThreadOpError::new(
                                "too_large",
                                format!("artifact reply pretty-printed JSON exceeds {max_pretty_bytes} bytes"),
                            ));
                        }
                    }
                    stack.push(Frame::Raw(close_indent + 1));
                    for (i, (_, val)) in entries.iter().enumerate().rev() {
                        stack.push(Frame::Raw(if i == entries.len() - 1 { 1 } else { 2 }));
                        stack.push(Frame::Val(val, next_depth));
                        stack.push(Frame::Raw(key_bytes[i]));
                    }
                }
            },
        }
    }
    Ok(total)
}

/// Validates `{ text, data }` of an `artifact_reply` (`packages/protocol/src/artifact.ts:checkArtifactReplyPayload`).
pub fn check_artifact_reply_payload(
    text: Option<&str>,
    data: Option<&Value>,
) -> Result<(Option<String>, Option<Value>), ThreadOpError> {
    let has_text = text.is_some_and(|t| !t.trim().is_empty());
    let has_data = data.is_some_and(|d| !d.is_null());
    if !has_text && !has_data {
        return Err(ThreadOpError::invalid(
            "artifact reply requires non-empty text or non-null data",
        ));
    }
    if let Some(t) = text {
        if utf16_len(t) > MAX_ARTIFACT_REPLY_BYTES {
            return Err(ThreadOpError::new(
                "too_large",
                format!("artifact reply payload exceeds {MAX_ARTIFACT_REPLY_BYTES} bytes"),
            ));
        }
    }
    if let Some(d) = data.filter(|d| !d.is_null()) {
        measure_pretty_json_bytes(d, MAX_ARTIFACT_REPLY_DEPTH, MAX_ARTIFACT_REPLY_PRETTY_BYTES)?;
    }

    let mut wire = Map::new();
    if let Some(t) = text {
        wire.insert("text".to_owned(), Value::String(t.to_owned()));
    }
    if let Some(d) = data {
        wire.insert("data".to_owned(), d.clone());
    }
    let wire_bytes = canonicalize_value(&Value::Object(wire))?.len();
    if wire_bytes > MAX_ARTIFACT_REPLY_BYTES {
        return Err(ThreadOpError::new(
            "too_large",
            format!("artifact reply payload exceeds {MAX_ARTIFACT_REPLY_BYTES} bytes"),
        ));
    }

    Ok((
        text.map(str::to_owned),
        if has_data { data.cloned() } else { None },
    ))
}

fn fenced_block(lang: &str, content: &str) -> String {
    let fence = "`".repeat(3.max(longest_backtick_run(content) + 1));
    if content.ends_with('\n') {
        format!("{fence}{lang}\n{content}{fence}")
    } else {
        format!("{fence}{lang}\n{content}\n{fence}")
    }
}

/// Formats an `artifact_reply` payload into the provenance-bannered runtime prompt
/// (`packages/protocol/src/artifact.ts:formatArtifactReplyPrompt`).
pub fn format_artifact_reply_prompt(
    title: &str,
    artifact: &str,
    version: u64,
    text: Option<&str>,
    data: Option<&Value>,
) -> Result<String, ThreadOpError> {
    let (checked_text, checked_data) = check_artifact_reply_payload(text, data)?;
    let normalized = normalize_artifact_title(title).replace('"', "'");
    let safe_title = if normalized.is_empty() {
        "Untitled artifact"
    } else {
        normalized.as_str()
    };
    let header = format!(
        "[artifact reply] Sent from your published artifact \"{safe_title}\" ({artifact}, v{version}) while you were viewing it in Bosun. What the page sent is below; page scripts can send without a click."
    );
    let mut sections = vec![header];
    if let Some(ref t) = checked_text {
        if !t.trim().is_empty() {
            sections.push(fenced_block("text", t));
        }
    }
    if let Some(ref d) = checked_data {
        let pretty = serde_json::to_string_pretty(d)?;
        sections.push(fenced_block("json", &pretty));
    }
    Ok(sections.join("\n\n"))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ParsedArtifactReply {
    pub thread: String,
    pub artifact: String,
    pub version: u64,
    pub text: Option<String>,
    pub data: Option<Value>,
}

impl ParsedArtifactReply {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_allowed_keys(
            map,
            &[
                "op", "thread", "artifact", "version", "text", "data", "origin", "ckpt",
            ],
        )?;
        if map.get("op").and_then(Value::as_str) != Some("artifact_reply") {
            return Err(ThreadOpError::invalid("op must be artifact_reply"));
        }
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let thread = read_id(map, "thread")?;
        let artifact = map
            .get("artifact")
            .and_then(Value::as_str)
            .filter(|s| is_artifact_id(s))
            .ok_or_else(|| ThreadOpError::invalid("artifact must be an artifact id"))?
            .to_owned();
        let version = read_safe_u64(map, "version", 1)?;
        let raw_text = match map.get("text") {
            None => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => {
                return Err(ThreadOpError::invalid(
                    "artifact reply text must be a string",
                ));
            }
        };
        let raw_data = map.get("data");
        let (text, data) = check_artifact_reply_payload(raw_text, raw_data)?;
        Ok(Self {
            thread,
            artifact,
            version,
            text,
            data,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedArtifactDelete {
    pub thread: String,
    pub artifact: String,
}

impl ParsedArtifactDelete {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_allowed_keys(map, &["op", "thread", "artifact", "origin", "ckpt"])?;
        if map.get("op").and_then(Value::as_str) != Some("artifact_delete") {
            return Err(ThreadOpError::invalid("op must be artifact_delete"));
        }
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let thread = read_id(map, "thread")?;
        let artifact = map
            .get("artifact")
            .and_then(Value::as_str)
            .filter(|s| is_artifact_id(s))
            .ok_or_else(|| ThreadOpError::invalid("artifact must be an artifact id"))?
            .to_owned();
        Ok(Self { thread, artifact })
    }
}

// --- Subtask Orchestration Commands (`task-orchestration.ts`, `paused-actions.ts`, `bosund.ts`) ---

/// Reassign destination (`packages/protocol/src/paused-actions.ts:ReassignDestination`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReassignDestination {
    pub target: String,
    pub project: String,
    pub runtime: RuntimeId,
}

impl ReassignDestination {
    pub fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(value)?;
        ensure_exact_keys(map, &["target", "project", "runtime"], &[])?;
        let target = read_id(map, "target")?;
        let project = read_id(map, "project")?;
        let runtime = read_v1_runtime(map, "runtime")?;
        Ok(Self {
            target,
            project,
            runtime,
        })
    }
}

/// Signed history boundary of a paused child thread (`paused-actions.ts:HandoffBoundary`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffBoundary {
    pub epoch: u64,
    pub seq: u64,
    pub hash: String,
}

impl HandoffBoundary {
    pub fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(value)?;
        ensure_exact_keys(map, &["epoch", "seq", "hash"], &[])?;
        let epoch = read_safe_u64(map, "epoch", 0)?;
        let seq = read_safe_u64(map, "seq", 0)?;
        let hash = map
            .get("hash")
            .and_then(Value::as_str)
            .filter(|s| is_sha256_digest(s))
            .ok_or_else(|| ThreadOpError::invalid("handoff boundary hash must be sha256 b64u"))?
            .to_owned();
        Ok(Self { epoch, seq, hash })
    }
}

/// Carried context selector in a signed reassign (`paused-actions.ts:TaskCarry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCarry {
    pub pause_id: String,
    pub boundary: HandoffBoundary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
}

impl TaskCarry {
    pub fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(value)?;
        ensure_exact_keys(map, &["pauseId", "boundary"], &["excerpt"])?;
        let pause_id = read_id(map, "pauseId")?;
        let boundary = HandoffBoundary::parse(&map["boundary"])?;
        let excerpt = match map.get("excerpt") {
            None => None,
            Some(Value::String(s)) if is_sha256_digest(s) => Some(s.clone()),
            Some(_) => {
                return Err(ThreadOpError::invalid(
                    "carry excerpt must be a sha256 b64u digest",
                ));
            }
        };
        Ok(Self {
            pause_id,
            boundary,
            excerpt,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffEntryKind {
    Header,
    User,
    Assistant,
    AssistantPartial,
    Files,
}

impl HandoffEntryKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            HandoffEntryKind::Header => "header",
            HandoffEntryKind::User => "user",
            HandoffEntryKind::Assistant => "assistant",
            HandoffEntryKind::AssistantPartial => "assistant_partial",
            HandoffEntryKind::Files => "files",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "header" => Some(HandoffEntryKind::Header),
            "user" => Some(HandoffEntryKind::User),
            "assistant" => Some(HandoffEntryKind::Assistant),
            "assistant_partial" => Some(HandoffEntryKind::AssistantPartial),
            "files" => Some(HandoffEntryKind::Files),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffEntry {
    pub kind: HandoffEntryKind,
    pub content: String,
}

/// Formats framed handoff entries (`paused-actions.ts:frameHandoff`).
pub fn frame_handoff(entries: &[HandoffEntry]) -> String {
    let mut out = String::new();
    for (index, entry) in entries.iter().enumerate() {
        out.push_str(&format!(
            "[[bosun-handoff v1 entry={index} kind={} bytes={}]]\n{}\n",
            entry.kind.as_str(),
            entry.content.len(),
            entry.content
        ));
    }
    out
}

/// Strictly parses framed handoff text (`paused-actions.ts:parseHandoffText`).
pub fn parse_handoff_text(text: &str) -> Result<Vec<HandoffEntry>, ThreadOpError> {
    let bytes = text.as_bytes();
    let mut entries = Vec::new();
    let mut at = 0usize;
    while at < bytes.len() {
        let Some(rel_nl) = bytes[at..].iter().position(|&b| b == b'\n') else {
            return Err(ThreadOpError::invalid("handoff framing"));
        };
        let line_end = at + rel_nl;
        let header_line = std::str::from_utf8(&bytes[at..line_end])
            .map_err(|_| ThreadOpError::invalid("handoff framing"))?;
        let inner = header_line
            .strip_prefix("[[bosun-handoff v1 entry=")
            .and_then(|s| s.strip_suffix("]]"))
            .ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;
        let parts: Vec<&str> = inner.split(' ').collect();
        if parts.len() != 3 {
            return Err(ThreadOpError::invalid("handoff framing"));
        }
        let idx_str = parts[0];
        let kind_str = parts[1]
            .strip_prefix("kind=")
            .ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;
        let bytes_str = parts[2]
            .strip_prefix("bytes=")
            .ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;

        let valid_num = |s: &str| -> Option<usize> {
            if s == "0" {
                return Some(0);
            }
            if s.is_empty()
                || s.len() > 7
                || s.as_bytes()[0] == b'0'
                || !s.bytes().all(|b| b.is_ascii_digit())
            {
                return None;
            }
            s.parse::<usize>().ok()
        };
        let entry_idx =
            valid_num(idx_str).ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;
        let byte_len =
            valid_num(bytes_str).ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;
        let kind = HandoffEntryKind::parse(kind_str)
            .ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;
        if entry_idx != entries.len() || (kind == HandoffEntryKind::Header) != entries.is_empty() {
            return Err(ThreadOpError::invalid("handoff framing"));
        }
        let content_start = line_end + 1;
        let content_end = content_start
            .checked_add(byte_len)
            .ok_or_else(|| ThreadOpError::invalid("handoff framing"))?;
        if content_end >= bytes.len() || bytes[content_end] != b'\n' {
            return Err(ThreadOpError::invalid("handoff framing"));
        }
        let content = std::str::from_utf8(&bytes[content_start..content_end])
            .map_err(|_| ThreadOpError::invalid("handoff framing"))?
            .to_owned();
        entries.push(HandoffEntry { kind, content });
        at = content_end + 1;
    }
    if entries.is_empty()
        || entries[0].content.len() > HANDOFF_HEADER_MAX_BYTES
        || frame_handoff(&entries) != text
    {
        return Err(ThreadOpError::invalid("handoff framing"));
    }
    Ok(entries)
}

/// Private result payload of `task_handoff_preview` (`paused-actions.ts:HandoffPreview`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPreview {
    pub from_attempt: String,
    pub pause_id: String,
    pub boundary: HandoffBoundary,
    pub text: String,
    pub bytes: usize,
    pub entries: usize,
    pub excerpt: String,
}

impl HandoffPreview {
    pub fn build(
        from_attempt: impl Into<String>,
        pause_id: impl Into<String>,
        boundary: HandoffBoundary,
        entries: &[HandoffEntry],
    ) -> Result<Self, ThreadOpError> {
        let from_attempt = from_attempt.into();
        let pause_id = pause_id.into();
        if !is_command_id(&from_attempt) || !is_command_id(&pause_id) {
            return Err(ThreadOpError::invalid("invalid handoff preview ids"));
        }
        let text = frame_handoff(entries);
        let bytes = text.len();
        if bytes > HANDOFF_MAX_BYTES {
            return Err(ThreadOpError::new(
                "too_large",
                "handoff preview exceeds 64 KiB cap",
            ));
        }
        let parsed = parse_handoff_text(&text)?;
        let excerpt = command_digest(&text)?;
        Ok(Self {
            from_attempt,
            pause_id,
            boundary,
            text,
            bytes,
            entries: parsed.len(),
            excerpt,
        })
    }

    pub fn validate(&self) -> Result<(), ThreadOpError> {
        if !is_command_id(&self.from_attempt) || !is_command_id(&self.pause_id) {
            return Err(ThreadOpError::invalid("invalid handoff preview ids"));
        }
        if !is_sha256_digest(&self.boundary.hash) {
            return Err(ThreadOpError::invalid("invalid handoff boundary hash"));
        }
        if self.bytes != self.text.len() || self.bytes > HANDOFF_MAX_BYTES {
            return Err(ThreadOpError::invalid("invalid handoff byte length"));
        }
        let parsed = parse_handoff_text(&self.text)?;
        if self.entries != parsed.len() {
            return Err(ThreadOpError::invalid("handoff entry count mismatch"));
        }
        let expected_excerpt = command_digest(&self.text)?;
        if self.excerpt != expected_excerpt {
            return Err(ThreadOpError::invalid("handoff excerpt digest mismatch"));
        }
        Ok(())
    }
}

/// Closed 19-key v1 retry action (`task-orchestration.ts:RetryAction`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryAction {
    pub v: u8,
    pub orchestration_version: u8,
    pub thread: String,
    pub task: String,
    pub from: String,
    pub target: String,
    pub project: String,
    pub runtime: String,
    pub model: String,
    pub model_source: String,
    pub workspace: String,
    pub base: Option<String>,
    pub returns: Option<String>,
    pub text: String,
    pub attachments: Vec<Value>,
    pub refs: Vec<Value>,
    pub dependencies: Vec<Value>,
    pub peers: Vec<Value>,
    pub include_results: bool,
}

/// Closed 20-key v2 retry action for profiled subtasks (`task-orchestration.ts:RetryActionV2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryActionV2 {
    pub v: u8,
    pub orchestration_version: u8,
    pub thread: String,
    pub task: String,
    pub from: String,
    pub target: String,
    pub project: String,
    pub runtime: String,
    pub model: String,
    pub model_source: String,
    pub workspace: String,
    pub base: Option<String>,
    pub returns: Option<String>,
    pub text: String,
    pub attachments: Vec<Value>,
    pub refs: Vec<Value>,
    pub dependencies: Vec<Value>,
    pub peers: Vec<Value>,
    pub include_results: bool,
    pub profile: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AnyRetryAction {
    V2(RetryActionV2),
    V1(RetryAction),
}

impl AnyRetryAction {
    pub fn digest(&self) -> Result<String, ThreadOpError> {
        retry_action_digest(self)
    }
}

/// Base64url SHA-256 of the retry action's RFC 8785 JCS bytes (`task-orchestration.ts:retryActionDigest`).
pub fn retry_action_digest(action: &AnyRetryAction) -> Result<String, ThreadOpError> {
    let bytes = canonical_bytes(action)?;
    Ok(b64u(&sha256_parts(&[&bytes])))
}

/// Client-only discriminator for dual-form `task_cancel` (`task-orchestration.ts:isClientTaskCancellation`).
pub fn is_client_task_cancellation(body: &Value) -> bool {
    let Some(map) = body.as_object() else {
        return false;
    };
    map.get("op").and_then(Value::as_str) == Some("task_cancel")
        && (map.contains_key("thread") || map.contains_key("origin"))
}

/// Client-form (or machine-form via `parse_machine`) `task_cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTaskCancel {
    pub thread: Option<String>,
    pub task: String,
    pub attempt: String,
    pub origin: Option<String>,
    pub abandon_target: Option<String>,
    pub reason: Option<String>,
}

impl ParsedTaskCancel {
    /// Parses closed client-form `task_cancel` (`parseTaskClientCommand` in `task-orchestration.ts`).
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("task_cancel") {
            return Err(ThreadOpError::invalid("op must be task_cancel"));
        }
        ensure_exact_keys(
            map,
            &["op", "thread", "task", "attempt", "origin"],
            &["abandon", "ckpt"],
        )?;
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let thread = read_id(map, "thread")?;
        let task = read_id(map, "task")?;
        let attempt = read_id(map, "attempt")?;
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        let abandon_target = match map.get("abandon") {
            None => None,
            Some(v) => {
                let ab = as_obj(v)?;
                ensure_exact_keys(ab, &["target"], &[])?;
                Some(read_id(ab, "target")?)
            }
        };
        Ok(Self {
            thread: Some(thread),
            task,
            attempt,
            origin: Some("user".to_owned()),
            abandon_target,
            reason: None,
        })
    }

    /// Parses machine-to-machine `task_cancel` (`{ op: "task_cancel", task, attempt, reason? }`).
    pub fn parse_machine(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        if map.get("op").and_then(Value::as_str) != Some("task_cancel") {
            return Err(ThreadOpError::invalid("op must be task_cancel"));
        }
        ensure_exact_keys(map, &["op", "task", "attempt"], &["reason", "ckpt"])?;
        let task = read_id(map, "task")?;
        let attempt = read_id(map, "attempt")?;
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        let reason = match map.get("reason") {
            None => None,
            Some(Value::String(s)) if !s.is_empty() && s.len() <= 128 => Some(s.clone()),
            Some(_) => return Err(ThreadOpError::invalid("invalid task_cancel reason")),
        };
        Ok(Self {
            thread: None,
            task,
            attempt,
            origin: None,
            abandon_target: None,
            reason,
        })
    }
}

/// Closed `task_reopen` client command (`subtask-actions.ts`, `task-orchestration.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTaskReopen {
    pub thread: String,
    pub task: String,
    pub attempt: String,
    pub chain: String,
}

impl ParsedTaskReopen {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_exact_keys(
            map,
            &["op", "thread", "task", "attempt", "chain", "origin"],
            &["ckpt"],
        )?;
        if map.get("op").and_then(Value::as_str) != Some("task_reopen") {
            return Err(ThreadOpError::invalid("op must be task_reopen"));
        }
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let thread = read_id(map, "thread")?;
        let task = read_id(map, "task")?;
        let attempt = read_id(map, "attempt")?;
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        let chain = read_id(map, "chain")?;
        Ok(Self {
            thread,
            task,
            attempt,
            chain,
        })
    }
}

/// What the user decides about the stages of a task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskIntegrateAction {
    /// Merge exactly this commit into this branch.
    Merge { head: String, target: String },
    /// Send it back with a reason.
    Return { head: String, target: String, reason: String },
    /// Let a held stage start.
    Start,
}

/// Closed `task_integrate` client command (protocol §8.10).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTaskIntegrate {
    pub thread: String,
    pub task: String,
    pub attempt: String,
    pub action: TaskIntegrateAction,
}

const TASK_RETURN_MAX_BYTES: usize = 16 * 1024;

impl ParsedTaskIntegrate {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        let base = ["op", "thread", "task", "attempt", "action", "origin"];
        let text = |key: &str, max: usize| {
            map.get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty() && s.len() <= max && !s.contains('\0'))
                .map(str::to_owned)
                .ok_or_else(|| ThreadOpError::invalid(format!("invalid {key}")))
        };
        let commit = || {
            text("head", 64).and_then(|head| {
                if crate::files::is_workspace_commit(&head) { Ok(head) } else { Err(ThreadOpError::invalid("head must be a commit")) }
            })
        };
        let action = match map.get("action").and_then(Value::as_str) {
            Some("merge") => {
                ensure_exact_keys(map, &[&base[..], &["head", "target"]].concat(), &["ckpt"])?;
                TaskIntegrateAction::Merge { head: commit()?, target: text("target", 1024)? }
            }
            Some("return") => {
                ensure_exact_keys(map, &[&base[..], &["head", "target", "reason"]].concat(), &["ckpt"])?;
                TaskIntegrateAction::Return {
                    head: commit()?,
                    target: text("target", 1024)?,
                    reason: text("reason", TASK_RETURN_MAX_BYTES)?,
                }
            }
            Some("start") => {
                ensure_exact_keys(map, &base, &["ckpt"])?;
                TaskIntegrateAction::Start
            }
            _ => return Err(ThreadOpError::invalid("unknown action")),
        };
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let (thread, task, attempt) = (read_id(map, "thread")?, read_id(map, "task")?, read_id(map, "attempt")?);
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        Ok(Self { thread, task, attempt, action })
    }
}

/// Closed `task_retry` client command (covers both user retry and paused reassign via `to` + `carry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTaskRetry {
    pub thread: String,
    pub task: String,
    pub attempt: String,
    pub action: String,
    pub mode: PermissionMode,
    pub to: Option<ReassignDestination>,
    pub carry: Option<TaskCarry>,
}

impl ParsedTaskRetry {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_exact_keys(
            map,
            &["op", "thread", "task", "attempt", "action", "mode", "origin"],
            &["to", "carry", "ckpt"],
        )?;
        if map.get("op").and_then(Value::as_str) != Some("task_retry") {
            return Err(ThreadOpError::invalid("op must be task_retry"));
        }
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let thread = read_id(map, "thread")?;
        let task = read_id(map, "task")?;
        let attempt = read_id(map, "attempt")?;
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        let action = map
            .get("action")
            .and_then(Value::as_str)
            .filter(|s| is_sha256_digest(s))
            .ok_or_else(|| ThreadOpError::invalid("action must be a 32-byte sha256 b64u digest"))?
            .to_owned();
        let mode_str = map
            .get("mode")
            .and_then(Value::as_str)
            .ok_or_else(|| ThreadOpError::invalid("mode must be a permission mode"))?;
        // Strict PERMISSION_MODES: read_only, approval_required, auto_edit, full_access.
        let mode = match mode_str {
            "read_only" => PermissionMode::ReadOnly,
            "approval_required" => PermissionMode::ApprovalRequired,
            "auto_edit" => PermissionMode::AutoEdit,
            "full_access" => PermissionMode::FullAccess,
            _ => return Err(ThreadOpError::invalid("invalid task_retry mode")),
        };
        if map.contains_key("carry") && !map.contains_key("to") {
            return Err(ThreadOpError::invalid("carry requires destination to"));
        }
        let to = match map.get("to") {
            None => None,
            Some(v) => Some(ReassignDestination::parse(v)?),
        };
        let carry = match map.get("carry") {
            None => None,
            Some(v) => Some(TaskCarry::parse(v)?),
        };
        Ok(Self {
            thread,
            task,
            attempt,
            action,
            mode,
            to,
            carry,
        })
    }

    pub fn is_reassign(&self) -> bool {
        self.to.is_some()
    }
}

/// Closed `task_handoff_preview` client command (`paused-actions.ts`, `task-orchestration.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTaskHandoffPreview {
    pub thread: String,
    pub task: String,
    pub attempt: String,
}

impl ParsedTaskHandoffPreview {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_exact_keys(map, &["op", "thread", "task", "attempt", "origin"], &["ckpt"])?;
        if map.get("op").and_then(Value::as_str) != Some("task_handoff_preview") {
            return Err(ThreadOpError::invalid("op must be task_handoff_preview"));
        }
        if map.get("origin").and_then(Value::as_str) != Some("user") {
            return Err(ThreadOpError::invalid("origin must be user"));
        }
        let thread = read_id(map, "thread")?;
        let task = read_id(map, "task")?;
        let attempt = read_id(map, "attempt")?;
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        Ok(Self {
            thread,
            task,
            attempt,
        })
    }
}

/// Reassign view over the canonical `task_retry` + `to` wire form (also accepts `op: "task_reassign"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTaskReassign {
    pub thread: String,
    pub task: String,
    pub attempt: String,
    pub action: String,
    pub mode: PermissionMode,
    pub to: ReassignDestination,
    pub carry: Option<TaskCarry>,
}

impl ParsedTaskReassign {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        let op = map.get("op").and_then(Value::as_str);
        if op == Some("task_retry") {
            let retry = ParsedTaskRetry::parse(body)?;
            let to = retry
                .to
                .ok_or_else(|| ThreadOpError::invalid("reassign requires destination to"))?;
            return Ok(Self {
                thread: retry.thread,
                task: retry.task,
                attempt: retry.attempt,
                action: retry.action,
                mode: retry.mode,
                to,
                carry: retry.carry,
            });
        }
        if op == Some("task_reassign") {
            let mut normalized = map.clone();
            normalized.insert("op".to_owned(), Value::String("task_retry".to_owned()));
            let retry = ParsedTaskRetry::parse(&Value::Object(normalized))?;
            let to = retry
                .to
                .ok_or_else(|| ThreadOpError::invalid("task_reassign requires destination to"))?;
            return Ok(Self {
                thread: retry.thread,
                task: retry.task,
                attempt: retry.attempt,
                action: retry.action,
                mode: retry.mode,
                to,
                carry: retry.carry,
            });
        }
        Err(ThreadOpError::invalid(
            "expected task_retry (with to) or task_reassign",
        ))
    }
}

/// Abandon / give-up view over the canonical `task_cancel` + `abandon: { target }` wire form
/// (also accepts `op: "task_abandon"` with `target` or `abandon: { target }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTaskAbandon {
    pub thread: String,
    pub task: String,
    pub attempt: String,
    pub target: String,
}

impl ParsedTaskAbandon {
    pub fn parse(body: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        let op = map.get("op").and_then(Value::as_str);
        if op == Some("task_cancel") {
            let cancel = ParsedTaskCancel::parse(body)?;
            let target = cancel
                .abandon_target
                .ok_or_else(|| ThreadOpError::invalid("abandon requires abandon.target"))?;
            return Ok(Self {
                thread: cancel.thread.unwrap_or_default(),
                task: cancel.task,
                attempt: cancel.attempt,
                target,
            });
        }
        if op == Some("task_abandon") {
            ensure_allowed_keys(
                map,
                &[
                    "op", "thread", "task", "attempt", "origin", "target", "abandon", "ckpt",
                ],
            )?;
            if map.get("origin").and_then(Value::as_str) != Some("user") {
                return Err(ThreadOpError::invalid("origin must be user"));
            }
            let thread = read_id(map, "thread")?;
            let task = read_id(map, "task")?;
            let attempt = read_id(map, "attempt")?;
            if !is_task_attempt_pair(&task, &attempt) {
                return Err(ThreadOpError::invalid("attempt must belong to task"));
            }
            let target = if let Some(ab) = map.get("abandon") {
                if map.contains_key("target") {
                    return Err(ThreadOpError::invalid(
                        "specify either abandon or target, not both",
                    ));
                }
                let ab_obj = as_obj(ab)?;
                ensure_exact_keys(ab_obj, &["target"], &[])?;
                read_id(ab_obj, "target")?
            } else {
                read_id(map, "target")?
            };
            return Ok(Self {
                thread,
                task,
                attempt,
                target,
            });
        }
        Err(ThreadOpError::invalid(
            "expected task_cancel (with abandon) or task_abandon",
        ))
    }
}

/// Unified client-signed subtask command (`packages/protocol/src/task-orchestration.ts:parseTaskClientCommand`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParsedTaskClientCommand {
    Cancel(ParsedTaskCancel),
    Reopen(ParsedTaskReopen),
    Retry(ParsedTaskRetry),
    HandoffPreview(ParsedTaskHandoffPreview),
}

pub fn parse_task_client_command(body: &Value) -> Result<ParsedTaskClientCommand, ThreadOpError> {
    let map = as_obj(body)?;
    match map.get("op").and_then(Value::as_str) {
        Some("task_cancel") => Ok(ParsedTaskClientCommand::Cancel(ParsedTaskCancel::parse(
            body,
        )?)),
        Some("task_reopen") => Ok(ParsedTaskClientCommand::Reopen(ParsedTaskReopen::parse(
            body,
        )?)),
        Some("task_retry") => Ok(ParsedTaskClientCommand::Retry(ParsedTaskRetry::parse(
            body,
        )?)),
        Some("task_handoff_preview") => Ok(ParsedTaskClientCommand::HandoffPreview(
            ParsedTaskHandoffPreview::parse(body)?,
        )),
        _ => Err(ThreadOpError::invalid("unknown task client command")),
    }
}

// --- `task_ack` (`apps/bosund/src/bosund.ts` lines 3880-3906 + `task-orchestration.ts`) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStartFailure {
    RuntimeMissing,
    RuntimeLoggedOut,
    NativeStartRefused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskResultOverflow {
    pub item: String,
    pub bytes: u64,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskAckPending {
    Question(String),
    Approval(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ParsedTaskAck {
    pub task: String,
    pub attempt: String,
    pub state: String,
    pub reason: Option<String>,
    pub run: Option<String>,
    pub result_text: Option<String>,
    pub result_json: Option<Value>,
    pub result_overflow: Option<TaskResultOverflow>,
    pub failure: Option<RunFailure>,
    pub pending: Option<TaskAckPending>,
    pub limit: Option<LimitState>,
    pub start_failure: Option<TaskStartFailure>,
    pub followups_closed: bool,
    pub destroyed: bool,
}

impl ParsedTaskAck {
    /// Parses a `task_ack` command body (`bosund.ts:taskAck` + `task-orchestration.ts:parseTaskAckOrchestration`).
    pub fn parse(
        body: &Value,
        orchestration_v1: bool,
        structured: bool,
    ) -> Result<Self, ThreadOpError> {
        let map = as_obj(body)?;
        ensure_allowed_keys(
            map,
            &[
                "op",
                "task",
                "attempt",
                "state",
                "reason",
                "run",
                "result",
                "failure",
                "pending",
                "limit",
                "resultFormat",
                "resultOverflow",
                "startFailure",
                "destroyed",
                "followupsClosed",
                "ckpt",
            ],
        )?;
        if map.get("op").and_then(Value::as_str) != Some("task_ack") {
            return Err(ThreadOpError::invalid("op must be task_ack"));
        }
        let task = read_id(map, "task")?;
        let attempt = read_id(map, "attempt")?;
        if !is_task_attempt_pair(&task, &attempt) {
            return Err(ThreadOpError::invalid("attempt must belong to task"));
        }
        let state = map
            .get("state")
            .and_then(Value::as_str)
            .ok_or_else(|| ThreadOpError::invalid("state must be a string"))?;
        const ALLOWED_ACK_STATES: &[&str] = &[
            "accepted",
            "pending_policy",
            "not_started",
            "running",
            "waiting_approval",
            "waiting_input",
            "paused",
            "done",
            "failed",
            "cancelled",
            "declined",
        ];
        if !ALLOWED_ACK_STATES.contains(&state) {
            return Err(ThreadOpError::invalid("invalid task_ack state"));
        }

        let has_orch_ext = map.contains_key("resultFormat")
            || map.contains_key("resultOverflow")
            || map.contains_key("startFailure")
            || map.contains_key("followupsClosed")
            || map.contains_key("destroyed");
        if !orchestration_v1 && has_orch_ext {
            return Err(ThreadOpError::invalid(
                "orchestration v1 ack extensions not allowed on v0 attempt",
            ));
        }

        let run = match map.get("run") {
            None => None,
            Some(_) => {
                if !matches!(state, "running" | "waiting_input" | "waiting_approval") {
                    return Err(ThreadOpError::invalid(
                        "run only allowed for active task_ack states",
                    ));
                }
                Some(read_id(map, "run")?)
            }
        };

        let reason = match map.get("reason") {
            None => None,
            Some(Value::String(s)) if s.len() <= 128 => Some(s.clone()),
            Some(_) => return Err(ThreadOpError::invalid("invalid task_ack reason")),
        };

        let mut result_text = None;
        let mut result_json = None;
        let mut result_overflow = None;

        if orchestration_v1 && state == "done" && structured {
            if map.get("resultFormat").and_then(Value::as_str) != Some("json") {
                return Err(ThreadOpError::invalid(
                    "structured done task_ack requires resultFormat=json",
                ));
            }
            let has_inline = map.contains_key("result");
            let has_overflow = map.contains_key("resultOverflow");
            if has_inline == has_overflow {
                return Err(ThreadOpError::invalid(
                    "structured done task_ack requires exactly one of result or resultOverflow",
                ));
            }
            if has_inline {
                let val = &map["result"];
                let bytes = canonicalize_value(val)?;
                if bytes.len() > TASK_RESULT_INLINE_BYTES {
                    return Err(ThreadOpError::new(
                        "too_large",
                        "inline task JSON result exceeds 16 KiB",
                    ));
                }
                result_json = Some(val.clone());
            } else {
                let ov = as_obj(&map["resultOverflow"])?;
                ensure_exact_keys(ov, &["item", "bytes", "digest"], &[])?;
                let ov_item = read_id(ov, "item")?;
                let ov_bytes = read_safe_u64(ov, "bytes", 0)?;
                if ov_bytes <= TASK_RESULT_INLINE_BYTES as u64
                    || ov_bytes > TASK_OUTPUT_VALUE_BYTES as u64
                {
                    return Err(ThreadOpError::invalid("invalid resultOverflow bytes"));
                }
                let ov_digest = ov
                    .get("digest")
                    .and_then(Value::as_str)
                    .filter(|s| is_sha256_digest(s))
                    .ok_or_else(|| ThreadOpError::invalid("invalid resultOverflow digest"))?
                    .to_owned();
                result_overflow = Some(TaskResultOverflow {
                    item: ov_item,
                    bytes: ov_bytes,
                    digest: ov_digest,
                });
            }
        } else {
            if map.contains_key("resultFormat") || map.contains_key("resultOverflow") {
                return Err(ThreadOpError::invalid(
                    "resultFormat/resultOverflow only allowed for structured done task_ack",
                ));
            }
            if let Some(res) = map.get("result") {
                if state != "done" {
                    return Err(ThreadOpError::invalid(
                        "result only allowed when state=done",
                    ));
                }
                let s = res
                    .as_str()
                    .ok_or_else(|| ThreadOpError::invalid("result must be a string"))?;
                result_text = Some(s.to_owned());
            }
        }

        let failure = match map.get("failure") {
            None => None,
            Some(v) => {
                if state != "failed" {
                    return Err(ThreadOpError::invalid(
                        "failure only allowed when state=failed",
                    ));
                }
                Some(RunFailure::parse(v)?)
            }
        };

        let pending = match map.get("pending") {
            None => None,
            Some(v) => {
                let expected_key = match state {
                    "waiting_input" => "question",
                    "waiting_approval" => "approval",
                    _ => {
                        return Err(ThreadOpError::invalid(
                            "pending only allowed for waiting_input or waiting_approval",
                        ));
                    }
                };
                let p = as_obj(v)?;
                ensure_exact_keys(p, &[expected_key], &[])?;
                let pid = p
                    .get(expected_key)
                    .and_then(Value::as_str)
                    .ok_or_else(|| ThreadOpError::invalid("pending target must be a string"))?
                    .to_owned();
                Some(if expected_key == "question" {
                    TaskAckPending::Question(pid)
                } else {
                    TaskAckPending::Approval(pid)
                })
            }
        };

        let limit = match map.get("limit") {
            None => None,
            Some(v) => Some(LimitState::parse(v)?),
        };

        let start_failure = match map.get("startFailure") {
            None => None,
            Some(Value::String(s)) if state == "not_started" => Some(match s.as_str() {
                "runtime_missing" => TaskStartFailure::RuntimeMissing,
                "runtime_logged_out" => TaskStartFailure::RuntimeLoggedOut,
                "native_start_refused" => TaskStartFailure::NativeStartRefused,
                _ => return Err(ThreadOpError::invalid("invalid startFailure")),
            }),
            Some(_) => {
                return Err(ThreadOpError::invalid(
                    "startFailure only allowed when state=not_started",
                ));
            }
        };

        let followups_closed = match map.get("followupsClosed") {
            None => false,
            Some(Value::Bool(true)) if state == "done" => true,
            Some(_) => {
                return Err(ThreadOpError::invalid(
                    "followupsClosed must be true and state=done",
                ));
            }
        };

        let is_terminal = matches!(
            state,
            "done" | "failed" | "cancelled" | "declined" | "not_started"
        );
        let destroyed = match map.get("destroyed") {
            None => false,
            Some(Value::Bool(true)) if is_terminal => true,
            Some(_) => {
                return Err(ThreadOpError::invalid(
                    "destroyed must be true on terminal state",
                ));
            }
        };

        Ok(Self {
            task,
            attempt,
            state: state.to_owned(),
            reason,
            run,
            result_text,
            result_json,
            result_overflow,
            failure,
            pending,
            limit,
            start_failure,
            followups_closed,
            destroyed,
        })
    }
}

// ---------------------------------------------------------------------------
// 2. Exact Closed Command Result Builders (`apps/client/src/commands/result.ts`)
// ---------------------------------------------------------------------------

fn validate_reply_common(reply_to: &str, at: i64) -> Result<(), ThreadOpError> {
    if !is_command_id(reply_to) || at < 0 || (at as u64) > MAX_SAFE_INTEGER {
        return Err(ThreadOpError::invalid(
            "invalid command_result replyTo or at",
        ));
    }
    Ok(())
}

fn insert_opt_ckpt(
    map: &mut Map<String, Value>,
    ckpt: Option<&ListCheckpoint>,
) -> Result<(), ThreadOpError> {
    if let Some(c) = ckpt {
        map.insert("ckpt".to_owned(), serde_json::to_value(c)?);
    }
    Ok(())
}

/// Exact closed `thread_delete` `accepted/applied` reply (`parseThreadDeleteReply`).
/// Allowed fields: `["op", "replyTo", "outcome", "disposition", "thread", "at", "ckpt"]`.
pub fn build_thread_delete_accepted_reply(
    reply_to: &str,
    thread: &str,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    if !is_thread_id(thread) {
        return Err(ThreadOpError::invalid("invalid thread id"));
    }
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("accepted"));
    map.insert("disposition".to_owned(), json!("applied"));
    map.insert("thread".to_owned(), json!(thread));
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact closed `thread_delete` `rejected` reply (`parseThreadDeleteReply`).
/// Allowed fields: `["op", "replyTo", "outcome", "reason", "at", "ckpt"]` (NO `thread`!).
pub fn build_thread_delete_rejected_reply(
    reply_to: &str,
    reason: &str,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    let bounded_reason = if THREAD_DELETE_REJECTIONS.contains(&reason) {
        reason
    } else {
        "internal_error"
    };
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("rejected"));
    map.insert("reason".to_owned(), json!(bounded_reason));
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact closed `thread_delete` `indeterminate` (`delivery_unknown`) reply (`parseThreadDeleteReply`).
pub fn build_thread_delete_indeterminate_reply(
    reply_to: &str,
    thread: Option<&str>,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("indeterminate"));
    map.insert("reason".to_owned(), json!("delivery_unknown"));
    if let Some(t) = thread {
        if !is_thread_id(t) {
            return Err(ThreadOpError::invalid("invalid thread id"));
        }
        map.insert("thread".to_owned(), json!(t));
    }
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact closed `task_cancel` / `task_reopen` / `task_retry` `accepted/applied` reply (`parseTaskCommandReply`).
/// Allowed fields: `["op", "replyTo", "outcome", "disposition", "thread", "at", "ckpt"]`.
pub fn build_task_command_accepted_reply(
    reply_to: &str,
    parent_thread: &str,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    if !is_command_id(parent_thread) {
        return Err(ThreadOpError::invalid("invalid parent thread id"));
    }
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("accepted"));
    map.insert("disposition".to_owned(), json!("applied"));
    map.insert("thread".to_owned(), json!(parent_thread));
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact closed `task_cancel` / `task_reopen` / `task_retry` `rejected` reply (`parseTaskCommandReply`).
/// Allowed fields: `["op", "replyTo", "outcome", "reason", "at", "ckpt"]` (NO `thread`!).
pub fn build_task_command_rejected_reply(
    reply_to: &str,
    reason: &str,
    is_retry: bool,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    let allowed = if is_retry {
        TASK_RETRY_REJECTIONS
    } else {
        TASK_COMMAND_REJECTIONS
    };
    let bounded_reason = if allowed.contains(&reason) {
        reason
    } else {
        "internal_error"
    };
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("rejected"));
    map.insert("reason".to_owned(), json!(bounded_reason));
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact closed `task_cancel` / `task_reopen` / `task_retry` `indeterminate` reply (`parseTaskCommandReply`).
pub fn build_task_command_indeterminate_reply(
    reply_to: &str,
    parent_thread: Option<&str>,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("indeterminate"));
    map.insert("reason".to_owned(), json!("delivery_unknown"));
    if let Some(t) = parent_thread {
        if !is_command_id(t) {
            return Err(ThreadOpError::invalid("invalid parent thread id"));
        }
        map.insert("thread".to_owned(), json!(t));
    }
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact `task_handoff_preview` `accepted/applied` reply (`apps/client/src/commands/result.ts` lines 76-84).
pub fn build_handoff_preview_accepted_reply(
    reply_to: &str,
    handoff: &HandoffPreview,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    handoff.validate()?;
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("accepted"));
    map.insert("disposition".to_owned(), json!("applied"));
    map.insert("handoff".to_owned(), serde_json::to_value(handoff)?);
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// Exact `task_handoff_preview` `rejected` reply (never includes `handoff`).
pub fn build_handoff_preview_rejected_reply(
    reply_to: &str,
    reason: &str,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    if !is_command_id(reason) {
        return Err(ThreadOpError::invalid("invalid rejection reason"));
    }
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("rejected"));
    map.insert("reason".to_owned(), json!(reason));
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// General accepted `command_result` builder (`applied` | `queued` | `dispatched`).
pub fn build_command_result_accepted(
    reply_to: &str,
    disposition: &str,
    thread: Option<&str>,
    item: Option<&str>,
    run: Option<&str>,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    if !matches!(disposition, "applied" | "queued" | "dispatched") {
        return Err(ThreadOpError::invalid("invalid command_result disposition"));
    }
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("accepted"));
    map.insert("disposition".to_owned(), json!(disposition));
    if let Some(t) = thread {
        if !is_command_id(t) {
            return Err(ThreadOpError::invalid("invalid thread id"));
        }
        map.insert("thread".to_owned(), json!(t));
    }
    if let Some(i) = item {
        if !is_command_id(i) {
            return Err(ThreadOpError::invalid("invalid item id"));
        }
        map.insert("item".to_owned(), json!(i));
    }
    if let Some(r) = run {
        if !is_command_id(r) {
            return Err(ThreadOpError::invalid("invalid run id"));
        }
        map.insert("run".to_owned(), json!(r));
    }
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

/// General rejected `command_result` builder.
pub fn build_command_result_rejected(
    reply_to: &str,
    reason: &str,
    at: i64,
    ckpt: Option<&ListCheckpoint>,
) -> Result<Value, ThreadOpError> {
    validate_reply_common(reply_to, at)?;
    if !is_command_id(reason) {
        return Err(ThreadOpError::invalid("invalid reason"));
    }
    let mut map = Map::new();
    map.insert("op".to_owned(), json!("command_result"));
    map.insert("replyTo".to_owned(), json!(reply_to));
    map.insert("outcome".to_owned(), json!("rejected"));
    map.insert("reason".to_owned(), json!(reason));
    map.insert("at".to_owned(), json!(at));
    insert_opt_ckpt(&mut map, ckpt)?;
    Ok(Value::Object(map))
}

// ---------------------------------------------------------------------------
// 3. Exact Client-Compatible `RecordBody` Builders
// ---------------------------------------------------------------------------

// --- Usage Limit & Failure Protocol Types (`packages/protocol/src/types.ts` & `validate.ts`) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitWindowKindWire {
    FiveHour,
    Weekly,
    Other,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitSlot {
    Primary,
    Secondary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitWindow {
    pub kind: LimitWindowKindWire,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bucket: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot: Option<LimitSlot>,
}

impl LimitWindow {
    pub fn validate(&self) -> Result<(), ThreadOpError> {
        match self.kind {
            LimitWindowKindWire::FiveHour => {
                if let Some(m) = self.minutes {
                    if m != 300 {
                        return Err(ThreadOpError::invalid(
                            "five_hour window must be 300 minutes",
                        ));
                    }
                }
            }
            LimitWindowKindWire::Weekly => {
                if let Some(m) = self.minutes {
                    if m != 10_080 {
                        return Err(ThreadOpError::invalid(
                            "weekly window must be 10080 minutes",
                        ));
                    }
                }
            }
            LimitWindowKindWire::Other => {
                let Some(m) = self.minutes else {
                    return Err(ThreadOpError::invalid(
                        "window of kind other needs minutes",
                    ));
                };
                if m == 0 || m == 300 || m == 10_080 || m > MAX_SAFE_INTEGER {
                    return Err(ThreadOpError::invalid("invalid other window minutes"));
                }
            }
            LimitWindowKindWire::Unknown => {
                if self.minutes.is_some() {
                    return Err(ThreadOpError::invalid(
                        "window of kind unknown has no minutes",
                    ));
                }
            }
        }
        if let Some(ref b) = self.bucket {
            if b.is_empty() || b.len() > 128 {
                return Err(ThreadOpError::invalid("invalid limit window bucket"));
            }
        }
        Ok(())
    }

    pub fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(value)?;
        ensure_allowed_keys(map, &["kind", "minutes", "bucket", "slot"])?;
        let window: Self = serde_json::from_value(value.clone())?;
        window.validate()?;
        Ok(window)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitDispatch {
    pub state: String,
    pub run: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitState {
    pub pause_id: String,
    pub account: String,
    pub window: LimitWindow,
    pub reset_at: Option<i64>,
    pub auto_resume: bool,
    pub resume_at: Option<i64>,
    pub postponed: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<LimitDispatch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_carry: Option<String>,
}

impl LimitState {
    pub fn validate(&self) -> Result<(), ThreadOpError> {
        if !is_command_id(&self.pause_id) || !is_command_id(&self.account) {
            return Err(ThreadOpError::invalid(
                "limit pauseId and account must be valid ids",
            ));
        }
        self.window.validate()?;
        if let Some(r) = self.reset_at {
            if r < 0 || (r as u64) > MAX_SAFE_INTEGER {
                return Err(ThreadOpError::invalid("invalid resetAt"));
            }
        }
        if let Some(r) = self.resume_at {
            if r < 0 || (r as u64) > MAX_SAFE_INTEGER {
                return Err(ThreadOpError::invalid("invalid resumeAt"));
            }
        }
        if self.postponed > LIMIT_MAX_POSTPONEMENTS {
            return Err(ThreadOpError::invalid("postponed exceeds max"));
        }
        if self.resume_at.is_some() != self.auto_resume {
            return Err(ThreadOpError::invalid(
                "resumeAt must be set exactly when autoResume is true",
            ));
        }
        if self.auto_resume && self.reset_at.is_none() {
            return Err(ThreadOpError::invalid("autoResume needs a resetAt"));
        }
        if self.auto_resume && self.dispatch.is_some() {
            return Err(ThreadOpError::invalid(
                "autoResume is off while dispatch is unknown",
            ));
        }
        if let (Some(resume_at), Some(reset_at)) = (self.resume_at, self.reset_at) {
            if resume_at < reset_at {
                return Err(ThreadOpError::invalid("resumeAt is before resetAt"));
            }
        }
        if let Some(ref attempt) = self.attempt {
            if !is_command_id(attempt) {
                return Err(ThreadOpError::invalid("invalid limit attempt id"));
            }
        }
        if let Some(ref d) = self.dispatch {
            if d.state != "unknown" || !is_command_id(&d.run) {
                return Err(ThreadOpError::invalid("invalid limit dispatch"));
            }
        }
        if let Some(ref nc) = self.no_carry {
            if nc != "secret_request" {
                return Err(ThreadOpError::invalid("noCarry must be secret_request"));
            }
        }
        Ok(())
    }

    pub fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(value)?;
        if !map.contains_key("resetAt") || !map.contains_key("resumeAt") {
            return Err(ThreadOpError::invalid("limit needs resetAt and resumeAt"));
        }
        let state: Self = serde_json::from_value(value.clone())?;
        state.validate()?;
        Ok(state)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitStatus {
    Waiting,
    Completed,
    Cancelled,
}

impl LimitStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            LimitStatus::Waiting => "waiting",
            LimitStatus::Completed => "completed",
            LimitStatus::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    UsageLimit,
    ProviderError,
    TransportError,
    PermissionError,
    ValidationError,
    RuntimeUnavailable,
    Unknown,
}

impl FailureClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            FailureClass::UsageLimit => "usage_limit",
            FailureClass::ProviderError => "provider_error",
            FailureClass::TransportError => "transport_error",
            FailureClass::PermissionError => "permission_error",
            FailureClass::ValidationError => "validation_error",
            FailureClass::RuntimeUnavailable => "runtime_unavailable",
            FailureClass::Unknown => "unknown",
        }
    }
}

/// Wire `run.data.failure` (`packages/protocol/src/types.ts:Failure`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunFailure {
    pub class: FailureClass,
    pub retryable: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<LimitWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<Option<i64>>,
    /// Names this failure in the `error` record, for a client that translates it.
    #[serde(skip)]
    pub code: Option<&'static str>,
}

impl RunFailure {
    pub fn with_code(self, code: &'static str) -> Self {
        Self { code: Some(code), ..self }
    }

    /// The data of the `error` record that shows this failure in the thread.
    pub fn error_data(&self) -> Value {
        let mut data = json!({ "class": self.class.as_str(), "retryable": self.retryable, "message": self.message });
        if let Some(code) = self.code {
            data["code"] = json!(code);
        }
        data
    }

    pub fn generic(class: FailureClass, retryable: bool, message: impl Into<String>) -> Self {
        Self {
            class,
            retryable,
            message: message.into(),
            window: None,
            account: None,
            reset_at: None,
            code: None,
        }
    }

    pub fn usage_limit(
        retryable: bool,
        message: impl Into<String>,
        window: LimitWindow,
        account: impl Into<String>,
        reset_at: Option<i64>,
    ) -> Self {
        Self {
            class: FailureClass::UsageLimit,
            retryable,
            message: message.into(),
            window: Some(window),
            account: Some(account.into()),
            reset_at: Some(reset_at),
            code: None,
        }
    }

    pub fn validate(&self) -> Result<(), ThreadOpError> {
        if self.message.is_empty() {
            return Err(ThreadOpError::invalid("failure message must be non-empty"));
        }
        if self.class == FailureClass::UsageLimit {
            let Some(ref w) = self.window else {
                return Err(ThreadOpError::invalid("usage_limit failure needs window"));
            };
            w.validate()?;
            let Some(ref a) = self.account else {
                return Err(ThreadOpError::invalid("usage_limit failure needs account"));
            };
            if !is_command_id(a) {
                return Err(ThreadOpError::invalid("invalid failure account id"));
            }
            let Some(reset_at) = self.reset_at else {
                return Err(ThreadOpError::invalid("usage_limit failure needs resetAt"));
            };
            if let Some(ts) = reset_at {
                if ts < 0 || (ts as u64) > MAX_SAFE_INTEGER {
                    return Err(ThreadOpError::invalid("invalid failure resetAt"));
                }
            }
        } else if self.window.is_some() || self.account.is_some() || self.reset_at.is_some() {
            return Err(ThreadOpError::invalid(
                "window/account/resetAt are only allowed for usage_limit",
            ));
        }
        Ok(())
    }

    pub fn to_wire_value(&self) -> Result<Value, ThreadOpError> {
        self.validate()?;
        let mut obj = Map::new();
        obj.insert("class".to_owned(), serde_json::to_value(self.class)?);
        obj.insert("retryable".to_owned(), Value::Bool(self.retryable));
        obj.insert("message".to_owned(), Value::String(self.message.clone()));
        if self.class == FailureClass::UsageLimit {
            obj.insert(
                "window".to_owned(),
                serde_json::to_value(self.window.as_ref().unwrap())?,
            );
            obj.insert(
                "account".to_owned(),
                Value::String(self.account.clone().unwrap()),
            );
            obj.insert(
                "resetAt".to_owned(),
                match self.reset_at.flatten() {
                    Some(ts) => json!(ts),
                    None => Value::Null,
                },
            );
        }
        Ok(Value::Object(obj))
    }

    pub fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let map = as_obj(value)?;
        let class: FailureClass = serde_json::from_value(
            map.get("class")
                .cloned()
                .ok_or_else(|| ThreadOpError::invalid("failure missing class"))?,
        )?;
        let retryable = map
            .get("retryable")
            .and_then(Value::as_bool)
            .ok_or_else(|| ThreadOpError::invalid("failure retryable must be bool"))?;
        let message = map
            .get("message")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ThreadOpError::invalid("failure message must be non-empty"))?
            .to_owned();
        if class != FailureClass::UsageLimit {
            if map.contains_key("window")
                || map.contains_key("account")
                || map.contains_key("resetAt")
            {
                return Err(ThreadOpError::invalid(
                    "window/account/resetAt are only allowed for usage_limit",
                ));
            }
            return Ok(Self::generic(class, retryable, message));
        }
        let window = LimitWindow::parse(
            map.get("window")
                .ok_or_else(|| ThreadOpError::invalid("usage_limit failure missing window"))?,
        )?;
        let account = read_id(map, "account")?;
        let reset_at = match map.get("resetAt") {
            None => return Err(ThreadOpError::invalid("usage_limit missing resetAt")),
            Some(Value::Null) => None,
            Some(v) => Some(read_safe_non_neg_i64(v, "resetAt")?),
        };
        let out = Self::usage_limit(retryable, message, window, account, reset_at);
        out.validate()?;
        Ok(out)
    }
}

// --- `build_thread_genesis_record` (`apps/bosund/src/bosund.ts:header`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkedFrom {
    pub source_thread: String,
    pub anchor: String,
    pub through: Option<String>,
    pub method: String,
    pub seed: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadParent {
    pub thread: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadGenesisInput {
    pub writer: String,
    pub machine: String,
    pub runtime: RuntimeId,
    pub mode: PermissionMode,
    /// `None` for scratch (`project: null`), `Some((project_id, optional_path))` for project threads.
    pub project: Option<(String, Option<String>)>,
    pub profile: Option<String>,
    pub model: Option<String>,
    pub effort: Option<ModelEffort>,
    pub fast: Option<bool>,
    pub workspace: Option<WorkspaceSelection>,
    pub title: Option<String>,
    pub forked_from: Option<ForkedFrom>,
    pub parent: Option<ThreadParent>,
    pub created_at: i64,
}

/// Builds the epoch-0 thread genesis record (`item: "itm_thread"`, `kind: "thread"`),
/// including `runtimeEpoch: 0` and `profile: { id, runtimeEpoch: 0 }` for profile runtimes (`agy`).
pub fn build_thread_genesis_record(input: &ThreadGenesisInput) -> RecordBody {
    let mut data = Map::new();
    data.insert("writer".to_owned(), json!(input.writer));
    data.insert("machine".to_owned(), json!(input.machine));
    data.insert("runtime".to_owned(), json!(input.runtime.as_str()));
    data.insert("runtimeEpoch".to_owned(), json!(0u64));
    data.insert(
        "mode".to_owned(),
        json!(permission_mode_wire_str(input.mode)),
    );
    let project_val = match &input.project {
        None => Value::Null,
        Some((pid, Some(path))) => json!({ "id": pid, "path": path }),
        Some((pid, None)) => json!({ "id": pid }),
    };
    data.insert("project".to_owned(), project_val);

    let effective_profile = input
        .profile
        .as_deref()
        .or_else(|| profile_for_runtime(input.runtime));
    if let Some(pid) = effective_profile {
        data.insert(
            "profile".to_owned(),
            json!({ "id": pid, "runtimeEpoch": 0u64 }),
        );
    }

    if let Some(ref model) = input.model {
        data.insert("model".to_owned(), json!(model));
    }
    if let Some(effort) = input.effort {
        data.insert("effort".to_owned(), json!(model_effort_wire_str(effort)));
    }
    if let Some(fast) = input.fast {
        data.insert("fast".to_owned(), json!(fast));
    }
    if let Some(ref ws) = input.workspace {
        let ws_val = match ws {
            WorkspaceSelection::Shared => json!("shared"),
            WorkspaceSelection::Worktree { base } => match base {
                Some(b) => json!({ "kind": "worktree", "base": b }),
                None => json!({ "kind": "worktree" }),
            },
            WorkspaceSelection::Attach { worktree } => {
                json!({ "kind": "attach", "worktree": worktree })
            }
        };
        data.insert("workspace".to_owned(), ws_val);
    }
    if let Some(ref title) = input.title {
        data.insert("title".to_owned(), json!(title));
    }
    if let Some(ref forked) = input.forked_from {
        if let Ok(v) = serde_json::to_value(forked) {
            data.insert("forkedFrom".to_owned(), v);
        }
    }
    if let Some(ref parent) = input.parent {
        if let Ok(v) = serde_json::to_value(parent) {
            data.insert("parent".to_owned(), v);
        }
    }
    data.insert("createdAt".to_owned(), json!(input.created_at));

    RecordBody {
        item: THREAD_HEADER_ITEM.to_owned(),
        kind: "thread".to_owned(),
        run: None,
        ts: input.created_at,
        status: "completed".to_owned(),
        data: Value::Object(data),
        native: None,
    }
}

// --- `build_run_record` ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRecordInput {
    pub run_id: String,
    pub status: String,
    pub ts: i64,
    pub trigger: Option<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub failure: Option<RunFailure>,
}

/// Builds a `kind: "run"` `RecordBody` matching `apps/client/src/data/limits.ts:usageLimitNotice`
/// and `apps/bosund/src/thread.ts`.
pub fn build_run_record(input: &RunRecordInput) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(&input.run_id) {
        return Err(ThreadOpError::invalid("invalid run_id"));
    }
    if !matches!(
        input.status.as_str(),
        "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted"
    ) {
        return Err(ThreadOpError::invalid("invalid run status"));
    }
    let mut data = Map::new();
    if let Some(ref trigger) = input.trigger {
        data.insert("trigger".to_owned(), json!(trigger));
    }
    if let Some(started) = input.started_at {
        data.insert("startedAt".to_owned(), json!(started));
    }
    if let Some(ended) = input.ended_at {
        data.insert("endedAt".to_owned(), json!(ended));
    }
    if let Some(ref failure) = input.failure {
        data.insert("failure".to_owned(), failure.to_wire_value()?);
    }
    Ok(RecordBody {
        item: input.run_id.clone(),
        kind: "run".to_owned(),
        run: Some(input.run_id.clone()),
        ts: input.ts,
        status: input.status.clone(),
        data: Value::Object(data),
        native: None,
    })
}

// --- `build_user_message_record` & `build_assistant_message_record` ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactMessageVia {
    pub kind: String,
    pub artifact: String,
    pub version: u64,
}

impl ArtifactMessageVia {
    pub fn new(artifact: impl Into<String>, version: u64) -> Result<Self, ThreadOpError> {
        let artifact = artifact.into();
        if !is_artifact_id(&artifact) || version == 0 {
            return Err(ThreadOpError::invalid("invalid artifact via provenance"));
        }
        Ok(Self {
            kind: "artifact".to_owned(),
            artifact,
            version,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserMessageRecordInput {
    pub item: String,
    pub run: Option<String>,
    pub ts: i64,
    pub status: String,
    pub text: String,
    pub from: String,
    pub delivery: SendDelivery,
    pub origin: Option<String>,
    pub attachments: Vec<AttachmentMeta>,
    pub refs: Vec<SendRef>,
    pub not_after: Option<i64>,
    pub via: Option<ArtifactMessageVia>,
    pub queue_position: Option<u64>,
}

pub fn build_user_message_record(
    input: &UserMessageRecordInput,
) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(&input.item) {
        return Err(ThreadOpError::invalid("invalid user_message item id"));
    }
    let mut data = Map::new();
    data.insert("text".to_owned(), json!(input.text));
    data.insert("from".to_owned(), json!(input.from));
    data.insert("delivery".to_owned(), json!(input.delivery.as_str()));
    if let Some(ref origin) = input.origin {
        data.insert("origin".to_owned(), json!(origin));
    }
    if !input.attachments.is_empty() {
        data.insert(
            "attachments".to_owned(),
            serde_json::to_value(&input.attachments)?,
        );
    }
    if !input.refs.is_empty() {
        data.insert("refs".to_owned(), serde_json::to_value(&input.refs)?);
    }
    if let Some(na) = input.not_after {
        data.insert("notAfter".to_owned(), json!(na));
    }
    if let Some(ref via) = input.via {
        data.insert("via".to_owned(), serde_json::to_value(via)?);
    }
    if let Some(pos) = input.queue_position {
        data.insert("queue".to_owned(), json!({ "position": pos }));
    }
    Ok(RecordBody {
        item: input.item.clone(),
        kind: "user_message".to_owned(),
        run: input.run.clone(),
        ts: input.ts,
        status: input.status.clone(),
        data: Value::Object(data),
        native: None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssistantMessageRecordInput {
    pub item: String,
    pub run: Option<String>,
    pub ts: i64,
    pub status: String,
    pub text: String,
    pub phase: Option<String>,
    pub attachments: Vec<AttachmentMeta>,
    pub refs: Vec<SendRef>,
}

/// Builds a `kind: "assistant_message"` `RecordBody` matching `apps/client/src/data/record-view.ts`.
pub fn build_assistant_message_record(
    input: &AssistantMessageRecordInput,
) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(&input.item) {
        return Err(ThreadOpError::invalid("invalid assistant_message item id"));
    }
    if !matches!(
        input.status.as_str(),
        "running" | "completed" | "interrupted" | "failed" | "cancelled"
    ) {
        return Err(ThreadOpError::invalid("invalid assistant_message status"));
    }
    let mut data = Map::new();
    data.insert("text".to_owned(), json!(input.text));
    if let Some(ref phase) = input.phase {
        data.insert("phase".to_owned(), json!(phase));
    }
    if !input.attachments.is_empty() {
        data.insert(
            "attachments".to_owned(),
            serde_json::to_value(&input.attachments)?,
        );
    }
    if !input.refs.is_empty() {
        data.insert("refs".to_owned(), serde_json::to_value(&input.refs)?);
    }
    Ok(RecordBody {
        item: input.item.clone(),
        kind: "assistant_message".to_owned(),
        run: input.run.clone(),
        ts: input.ts,
        status: input.status.clone(),
        data: Value::Object(data),
        native: None,
    })
}

// --- `build_tool_call_record` & `build_tool_result_record` ---

#[derive(Debug, Clone, PartialEq)]
pub struct ToolCallRecordInput {
    pub item: String,
    pub run: Option<String>,
    pub ts: i64,
    pub status: String,
    pub server: String,
    pub name: String,
    pub input: Value,
    pub summary: Option<String>,
}

/// Builds a `kind: "tool_call"` `RecordBody` (initial / running tool call) matching `record-rows.ts:toolCallRow`.
pub fn build_tool_call_record(input: &ToolCallRecordInput) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(&input.item) {
        return Err(ThreadOpError::invalid("invalid tool_call item id"));
    }
    let mut data = Map::new();
    data.insert("server".to_owned(), json!(input.server));
    data.insert("name".to_owned(), json!(input.name));
    data.insert("input".to_owned(), input.input.clone());
    if let Some(ref summary) = input.summary {
        data.insert("summary".to_owned(), json!(summary));
    }
    Ok(RecordBody {
        item: input.item.clone(),
        kind: "tool_call".to_owned(),
        run: input.run.clone(),
        ts: input.ts,
        status: input.status.clone(),
        data: Value::Object(data),
        native: None,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolResultRecordInput {
    pub item: String,
    pub run: Option<String>,
    pub ts: i64,
    pub ok: bool,
    pub interrupted: bool,
    pub server: String,
    pub name: String,
    pub input: Option<Value>,
    pub output: Option<Value>,
    pub error: Option<Value>,
    pub duration_ms: Option<u64>,
    pub attachments: Vec<AttachmentMeta>,
}

/// Builds the completed/failed `kind: "tool_call"` update carrying tool output/error/duration.
///
/// In Bosun protocol v0 (`ITEM_KINDS`), tool results update the originating `tool_call` item in place
/// so `record-rows.ts:toolCallRow` and `record-view.ts:workLogActivity` pair call + result cleanly.
pub fn build_tool_result_record(
    input: &ToolResultRecordInput,
) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(&input.item) {
        return Err(ThreadOpError::invalid("invalid tool_call item id"));
    }
    let status = if input.interrupted {
        "interrupted"
    } else if input.ok {
        "completed"
    } else {
        "failed"
    };
    let mut data = Map::new();
    data.insert("server".to_owned(), json!(input.server));
    data.insert("name".to_owned(), json!(input.name));
    if let Some(ref inp) = input.input {
        data.insert("input".to_owned(), inp.clone());
    }
    if let Some(ref out) = input.output {
        data.insert("output".to_owned(), out.clone());
    }
    if let Some(ref err) = input.error {
        data.insert("error".to_owned(), err.clone());
    }
    if let Some(ms) = input.duration_ms {
        data.insert("durationMs".to_owned(), json!(ms));
    }
    if !input.attachments.is_empty() {
        data.insert(
            "attachments".to_owned(),
            serde_json::to_value(&input.attachments)?,
        );
    }
    Ok(RecordBody {
        item: input.item.clone(),
        kind: "tool_call".to_owned(),
        run: input.run.clone(),
        ts: input.ts,
        status: status.to_owned(),
        data: Value::Object(data),
        native: None,
    })
}

// --- `build_runtime_switch_record` & `build_runtime_handoff_notice` ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeSwitchRecordInput {
    pub runtime: RuntimeId,
    pub new_runtime_epoch: u64,
    pub mode: PermissionMode,
    pub profile: Option<String>,
    pub model: Option<String>,
    pub effort: Option<ModelEffort>,
    pub fast: bool,
    pub ts: i64,
}

/// Rewrites `itm_thread` for an accepted `thread_runtime_switch` matching `apps/bosund/src/thread.ts`
/// lines 1532-1542 and `apps/client/src/data/run-labels.ts`.
///
/// Sets `runtime`, increments `runtimeEpoch`, updates `mode`/`model`/`effort`/`fast`, and sets or
/// removes `profile: { id, runtimeEpoch }` strictly bound to the new epoch.
pub fn build_runtime_switch_record(
    previous_header: &RecordBody,
    switch: &RuntimeSwitchRecordInput,
) -> Result<RecordBody, ThreadOpError> {
    if previous_header.item != THREAD_HEADER_ITEM || previous_header.kind != "thread" {
        return Err(ThreadOpError::invalid(
            "previous_header must be itm_thread of kind thread",
        ));
    }
    let mut data = previous_header
        .data
        .as_object()
        .cloned()
        .ok_or_else(|| ThreadOpError::invalid("header data must be an object"))?;

    data.remove("profile");
    data.insert("runtime".to_owned(), json!(switch.runtime.as_str()));
    data.insert("runtimeEpoch".to_owned(), json!(switch.new_runtime_epoch));
    data.insert(
        "mode".to_owned(),
        json!(permission_mode_wire_str(switch.mode)),
    );
    data.insert(
        "model".to_owned(),
        match &switch.model {
            Some(m) => json!(m),
            None => Value::Null,
        },
    );
    data.insert(
        "effort".to_owned(),
        match switch.effort {
            Some(e) => json!(model_effort_wire_str(e)),
            None => Value::Null,
        },
    );
    data.insert("fast".to_owned(), json!(switch.fast));

    let effective_profile = switch
        .profile
        .as_deref()
        .or_else(|| profile_for_runtime(switch.runtime));
    if let Some(pid) = effective_profile {
        if profile_for_runtime(switch.runtime) != Some(pid) {
            return Err(ThreadOpError::invalid(
                "switch profile does not match target runtime",
            ));
        }
        data.insert(
            "profile".to_owned(),
            json!({ "id": pid, "runtimeEpoch": switch.new_runtime_epoch }),
        );
    }

    Ok(RecordBody {
        item: THREAD_HEADER_ITEM.to_owned(),
        kind: "thread".to_owned(),
        run: None,
        ts: switch.ts,
        status: "completed".to_owned(),
        data: Value::Object(data),
        native: None,
    })
}

/// Builds the deterministic `notice` (`code: "runtime_handoff"`) emitted on the first turn
/// after a runtime switch (`apps/bosund/src/thread.ts` lines 2295-2303).
pub fn build_runtime_handoff_notice(
    thread: &str,
    runtime_epoch: u64,
    method: &str,
    workspace: &str,
    ts: i64,
) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(thread) {
        return Err(ThreadOpError::invalid("invalid thread id"));
    }
    let key_bytes = canonical_bytes(&json!(["bosun/runtime-handoff/v0", thread, runtime_epoch]))?;
    let digest = sha256_parts(&[&key_bytes]);
    let item = format!("itm_{}", &base32_encode(&digest)[..26]);
    let level = if workspace == "same" {
        "info"
    } else {
        "warning"
    };
    Ok(RecordBody {
        item,
        kind: "notice".to_owned(),
        run: None,
        ts,
        status: "completed".to_owned(),
        data: json!({
            "code": "runtime_handoff",
            "level": level,
            "runtimeEpoch": runtime_epoch,
            "method": method,
            "workspace": workspace,
        }),
        native: None,
    })
}

// --- `build_limit_record` (`packages/protocol/src/validate.ts:parseLimitRecord`) ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LimitRecordInput {
    pub run: String,
    pub ts: i64,
    pub status: LimitStatus,
    pub state: LimitState,
}

/// Builds the single per-thread `limit` record (`item: "itm_limit"`, `kind: "limit"`),
/// validating every protocol invariant enforced by `parseLimitRecord`.
pub fn build_limit_record(input: &LimitRecordInput) -> Result<RecordBody, ThreadOpError> {
    if !is_command_id(&input.run) {
        return Err(ThreadOpError::invalid("limit record needs a valid run id"));
    }
    input.state.validate()?;
    Ok(RecordBody {
        item: LIMIT_ITEM.to_owned(),
        kind: "limit".to_owned(),
        run: Some(input.run.clone()),
        ts: input.ts,
        status: input.status.as_str().to_owned(),
        data: serde_json::to_value(&input.state)?,
        native: None,
    })
}

// --- `build_task_card_record` (`bosund.ts:writeTaskCard` + `task-orchestration.ts:parseTaskRecord`) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskProjectionState {
    Queued,
    Blocked,
    BlockedFailed,
    Requested,
    NotDelivered,
    Accepted,
    PendingPolicy,
    NotStarted,
    Running,
    WaitingApproval,
    WaitingInput,
    Stalled,
    Paused,
    Cancelling,
    Done,
    Failed,
    Cancelled,
    Declined,
}

impl TaskProjectionState {
    pub const fn as_str(self) -> &'static str {
        match self {
            TaskProjectionState::Queued => "queued",
            TaskProjectionState::Blocked => "blocked",
            TaskProjectionState::BlockedFailed => "blocked_failed",
            TaskProjectionState::Requested => "requested",
            TaskProjectionState::NotDelivered => "not_delivered",
            TaskProjectionState::Accepted => "accepted",
            TaskProjectionState::PendingPolicy => "pending_policy",
            TaskProjectionState::NotStarted => "not_started",
            TaskProjectionState::Running => "running",
            TaskProjectionState::WaitingApproval => "waiting_approval",
            TaskProjectionState::WaitingInput => "waiting_input",
            TaskProjectionState::Stalled => "stalled",
            TaskProjectionState::Paused => "paused",
            TaskProjectionState::Cancelling => "cancelling",
            TaskProjectionState::Done => "done",
            TaskProjectionState::Failed => "failed",
            TaskProjectionState::Cancelled => "cancelled",
            TaskProjectionState::Declined => "declined",
        }
    }

    pub const fn item_status(self) -> &'static str {
        match self {
            TaskProjectionState::Queued => "pending",
            TaskProjectionState::Done => "completed",
            TaskProjectionState::Cancelled => "cancelled",
            TaskProjectionState::Failed
            | TaskProjectionState::Declined
            | TaskProjectionState::NotStarted => "failed",
            _ => "waiting",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskIsolation {
    Shared,
    Worktree,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskQueueInfo {
    pub reason: String,
    pub position: u64,
    pub limit: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskBreakerInfo {
    pub chain: String,
    pub failed_starts: u32,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLifecycleInfo {
    pub attempt_state: TaskProjectionState,
    pub settled: bool,
    pub ended: bool,
    pub destroyed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskContextSent {
    pub text: String,
    pub refs: Vec<String>,
    pub attachments: Vec<String>,
    pub parent_history: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskRetryOffer {
    pub used: u32,
    pub limit: u32,
    pub mode: String,
    pub action: AnyRetryAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskReassignOffer {
    pub used: u32,
    pub limit: u32,
    pub mode: String,
    pub action: AnyRetryAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_carry: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskRetirementInfo {
    pub attempt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub proof: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskGiveUpInfo {
    pub attempt: String,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskAbandonedInfo {
    pub attempt: String,
    pub target: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TaskCardResult {
    Summary(String),
    JsonInline(Value),
    JsonOverflow(TaskResultOverflow),
}

#[derive(Debug, Clone, PartialEq)]
pub struct TaskCardInput {
    pub task: String,
    pub attempt: String,
    pub state: TaskProjectionState,
    pub since: i64,
    pub parent_run: Option<String>,
    pub child_thread: Option<String>,
    pub target_machine: String,
    pub target_runtime: RuntimeId,
    pub target_project: String,
    pub title: String,
    pub isolation: Option<TaskIsolation>,
    pub queue: Option<TaskQueueInfo>,
    pub profile: Option<String>,
    pub breaker: Option<TaskBreakerInfo>,
    pub lifecycle: Option<TaskLifecycleInfo>,
    pub last_heartbeat: Option<i64>,
    pub depends_on: Vec<String>,
    pub blocked_by: Vec<String>,
    pub supersedes: Option<String>,
    pub run: Option<String>,
    pub reason: Option<String>,
    pub pending: Option<TaskAckPending>,
    pub limit: Option<LimitState>,
    pub result: Option<TaskCardResult>,
    pub failure: Option<RunFailure>,
    pub context_sent: Option<TaskContextSent>,
    pub retry: Option<TaskRetryOffer>,
    pub reassign: Option<TaskReassignOffer>,
    pub retirement: Option<TaskRetirementInfo>,
    pub give_up: Option<TaskGiveUpInfo>,
    pub abandoned: Option<TaskAbandonedInfo>,
}

/// Builds a `kind: "task"` card `RecordBody` matching `bosund.ts:writeTaskCard`,
/// `packages/protocol/src/task-orchestration.ts:parseTaskRecord`, `TaskBoard`, and `OrchestrationMap`.
pub fn build_task_card_record(input: &TaskCardInput) -> Result<RecordBody, ThreadOpError> {
    if !is_task_attempt_pair(&input.task, &input.attempt) {
        return Err(ThreadOpError::invalid(
            "task card attempt must belong to task",
        ));
    }
    if !is_command_id(&input.target_machine) || !is_command_id(&input.target_project) {
        return Err(ThreadOpError::invalid("invalid task target identifiers"));
    }
    if input.state == TaskProjectionState::Queued {
        let Some(ref q) = input.queue else {
            return Err(ThreadOpError::invalid(
                "queued task card requires queue info",
            ));
        };
        if q.reason != "fan_out" || q.position == 0 || q.limit == 0 {
            return Err(ThreadOpError::invalid("invalid task queue info"));
        }
    } else if input.queue.is_some() {
        return Err(ThreadOpError::invalid(
            "queue info is only allowed when state=queued",
        ));
    }
    if let Some(ref b) = input.breaker {
        if !is_command_id(&b.chain)
            || b.failed_starts > 3
            || (b.state != "closed" && (b.state != "open" || b.failed_starts != 3))
        {
            return Err(ThreadOpError::invalid("invalid task breaker info"));
        }
    }
    if let Some(ref l) = input.lifecycle {
        if l.destroyed && !l.ended {
            return Err(ThreadOpError::invalid("destroyed lifecycle must be ended"));
        }
    }

    let mut data = Map::new();
    data.insert("task".to_owned(), json!(input.task));
    data.insert("attempt".to_owned(), json!(input.attempt));
    data.insert("state".to_owned(), json!(input.state.as_str()));
    data.insert("since".to_owned(), json!(input.since));

    // Per `parseTaskRecord`: `queued` cards MUST NOT carry `childThread`.
    if input.state != TaskProjectionState::Queued {
        if let Some(ref child) = input.child_thread {
            data.insert("childThread".to_owned(), json!(child));
        }
    }
    if let Some(iso) = input.isolation {
        data.insert("isolation".to_owned(), serde_json::to_value(iso)?);
    }
    if let Some(ref q) = input.queue {
        data.insert("queue".to_owned(), serde_json::to_value(q)?);
    }
    if let Some(ref profile) = input.profile {
        if !is_v1_profile_id(profile) || profile_for_runtime(input.target_runtime) != Some(profile)
        {
            return Err(ThreadOpError::invalid("invalid task card profile"));
        }
        data.insert("profile".to_owned(), json!(profile));
    }
    if let Some(ref b) = input.breaker {
        data.insert("breaker".to_owned(), serde_json::to_value(b)?);
    }
    if let Some(ref l) = input.lifecycle {
        data.insert("lifecycle".to_owned(), serde_json::to_value(l)?);
    }
    if let Some(hb) = input.last_heartbeat {
        data.insert("lastHeartbeat".to_owned(), json!(hb));
    }
    data.insert(
        "target".to_owned(),
        json!({
            "machine": input.target_machine,
            "runtime": input.target_runtime.as_str(),
            "project": input.target_project,
        }),
    );
    data.insert("title".to_owned(), json!(cut_utf8(input.title.trim(), 256)));

    if !input.blocked_by.is_empty() {
        data.insert("blockedBy".to_owned(), json!(input.blocked_by));
    }
    if let Some(ref sup) = input.supersedes {
        data.insert("supersedes".to_owned(), json!(sup));
    }
    if !input.depends_on.is_empty() {
        data.insert("dependsOn".to_owned(), json!(input.depends_on));
    }
    if let Some(ref run) = input.run {
        data.insert("run".to_owned(), json!(run));
    }
    if let Some(ref reason) = input.reason {
        data.insert("reason".to_owned(), json!(reason));
    }
    if let Some(ref pending) = input.pending {
        let pending_val = match pending {
            TaskAckPending::Question(q) => json!({ "question": q }),
            TaskAckPending::Approval(a) => json!({ "approval": a }),
        };
        data.insert("pending".to_owned(), pending_val);
    }
    if let Some(ref limit) = input.limit {
        limit.validate()?;
        data.insert("limit".to_owned(), serde_json::to_value(limit)?);
    }
    if let Some(ref res) = input.result {
        match res {
            TaskCardResult::Summary(s) => {
                data.insert("result".to_owned(), json!({ "summary": s }));
            }
            TaskCardResult::JsonInline(val) => {
                if input.state != TaskProjectionState::Done {
                    return Err(ThreadOpError::invalid(
                        "typed json result requires state=done",
                    ));
                }
                let enc = canonicalize_value(val)?;
                if enc.len() > TASK_RESULT_INLINE_BYTES {
                    return Err(ThreadOpError::new(
                        "too_large",
                        "inline task json result exceeds 16 KiB",
                    ));
                }
                data.insert("resultFormat".to_owned(), json!("json"));
                data.insert("result".to_owned(), val.clone());
            }
            TaskCardResult::JsonOverflow(ov) => {
                if input.state != TaskProjectionState::Done {
                    return Err(ThreadOpError::invalid(
                        "typed json overflow requires state=done",
                    ));
                }
                data.insert("resultFormat".to_owned(), json!("json"));
                data.insert("resultOverflow".to_owned(), serde_json::to_value(ov)?);
            }
        }
    }
    if let Some(ref failure) = input.failure {
        data.insert("failure".to_owned(), failure.to_wire_value()?);
    }
    if let Some(ref ctx) = input.context_sent {
        if ctx.parent_history {
            return Err(ThreadOpError::invalid(
                "task contextSent.parentHistory must be false",
            ));
        }
        data.insert("contextSent".to_owned(), serde_json::to_value(ctx)?);
    }
    if let Some(ref retry) = input.retry {
        if retry.limit != TASK_USER_RETRY_LIMIT || retry.used >= retry.limit {
            return Err(ThreadOpError::invalid("invalid retry offer bounds"));
        }
        data.insert("retry".to_owned(), serde_json::to_value(retry)?);
    }
    if let Some(ref reassign) = input.reassign {
        if reassign.limit != TASK_USER_RETRY_LIMIT || reassign.used >= reassign.limit {
            return Err(ThreadOpError::invalid("invalid reassign offer bounds"));
        }
        data.insert("reassign".to_owned(), serde_json::to_value(reassign)?);
    }
    if let Some(ref ret) = input.retirement {
        data.insert("retirement".to_owned(), serde_json::to_value(ret)?);
    }
    if let Some(ref gu) = input.give_up {
        data.insert("giveUp".to_owned(), serde_json::to_value(gu)?);
    }
    if let Some(ref ab) = input.abandoned {
        data.insert("abandoned".to_owned(), serde_json::to_value(ab)?);
    }

    Ok(RecordBody {
        item: input.task.clone(),
        kind: "task".to_owned(),
        run: input.parent_run.clone(),
        ts: input.since,
        status: input.state.item_status().to_owned(),
        data: Value::Object(data),
        native: None,
    })
}

// --- `build_artifact_record` (`packages/protocol/src/artifact.ts:parseArtifactRecord`) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    Html,
    Markdown,
    Text,
    Site,
}

impl ArtifactKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            ArtifactKind::Html => "html",
            ArtifactKind::Markdown => "markdown",
            ArtifactKind::Text => "text",
            ArtifactKind::Site => "site",
        }
    }

    pub const fn allows_replies(self) -> bool {
        matches!(self, ArtifactKind::Html | ArtifactKind::Site)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactState {
    Active,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveArtifactInput {
    pub artifact: String,
    pub version: u64,
    pub title: String,
    pub artifact_kind: ArtifactKind,
    pub entry: Option<String>,
    pub files: Option<u64>,
    pub bytes: u64,
    pub sha256: String,
    pub blob: String,
    pub file_key: String,
    pub storage_id: Option<String>,
    pub replies: bool,
    /// The public address of this version.
    pub website: Option<String>,
    pub updated_at: i64,
    pub run: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedArtifactInput {
    pub artifact: String,
    pub version: u64,
    pub title: String,
    pub artifact_kind: ArtifactKind,
    pub deleted_by: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArtifactRecordInput {
    Active(ActiveArtifactInput),
    Deleted(DeletedArtifactInput),
}

fn validate_artifact_title(title: &str) -> Result<(), ThreadOpError> {
    if title.is_empty()
        || utf16_len(title) > MAX_ARTIFACT_TITLE_LENGTH
        || has_control_chars(title)
        || title.trim().is_empty()
    {
        return Err(ThreadOpError::invalid(
            "artifact title must be a non-empty string <= 200 UTF-16 units without control chars",
        ));
    }
    Ok(())
}

/// Builds an `artifact` `RecordBody` (active or deleted tombstone) strictly validated
/// against `packages/protocol/src/artifact.ts:parseArtifactRecord`.
pub fn build_artifact_record(input: &ArtifactRecordInput) -> Result<RecordBody, ThreadOpError> {
    match input {
        ArtifactRecordInput::Active(a) => {
            if !is_artifact_id(&a.artifact) || a.version == 0 || a.version > MAX_SAFE_INTEGER {
                return Err(ThreadOpError::invalid("invalid artifact id or version"));
            }
            validate_artifact_title(&a.title)?;
            if a.updated_at < 0 || (a.updated_at as u64) > MAX_SAFE_INTEGER {
                return Err(ThreadOpError::invalid("invalid artifact updatedAt"));
            }
            if !is_blob_id(&a.blob) || !is_blob_id(&a.file_key) || !is_blob_id(&a.sha256) {
                return Err(ThreadOpError::invalid(
                    "active artifact requires canonical 32-byte base64url blob, fileKey, and sha256",
                ));
            }
            if let Some(ref sid) = a.storage_id {
                if !is_storage_id(sid) {
                    return Err(ThreadOpError::invalid("invalid artifact storageId"));
                }
            }
            if a.replies && !a.artifact_kind.allows_replies() {
                return Err(ThreadOpError::invalid(
                    "replies may only be enabled for html or site artifacts",
                ));
            }
            let (min_bytes, max_bytes) = if a.artifact_kind == ArtifactKind::Site {
                (1u64, MAX_ARTIFACT_SITE_ARCHIVE_BYTES)
            } else {
                (0u64, MAX_ARTIFACT_FILE_BYTES)
            };
            if a.bytes < min_bytes || a.bytes > max_bytes {
                return Err(ThreadOpError::invalid("artifact bytes out of range"));
            }

            let mut data = Map::new();
            data.insert("artifact".to_owned(), json!(a.artifact));
            data.insert("version".to_owned(), json!(a.version));
            data.insert("state".to_owned(), json!("active"));
            data.insert("title".to_owned(), json!(a.title));
            data.insert("artifactKind".to_owned(), json!(a.artifact_kind.as_str()));
            if a.artifact_kind == ArtifactKind::Site {
                let entry = a
                    .entry
                    .as_deref()
                    .filter(|e| is_artifact_entry_path(e))
                    .ok_or_else(|| {
                        ThreadOpError::invalid(
                            "site artifact requires a valid relative html entry",
                        )
                    })?;
                let files = a
                    .files
                    .filter(|&f| (1..=MAX_ARTIFACT_SITE_FILES).contains(&f))
                    .ok_or_else(|| {
                        ThreadOpError::invalid("site artifact files out of range")
                    })?;
                data.insert("entry".to_owned(), json!(entry));
                data.insert("files".to_owned(), json!(files));
            } else if a.entry.is_some() || a.files.is_some() {
                return Err(ThreadOpError::invalid(
                    "entry and files are only allowed for site artifacts",
                ));
            }
            data.insert("bytes".to_owned(), json!(a.bytes));
            data.insert("sha256".to_owned(), json!(a.sha256));
            data.insert("blob".to_owned(), json!(a.blob));
            data.insert("fileKey".to_owned(), json!(a.file_key));
            if let Some(ref sid) = a.storage_id {
                data.insert("storageId".to_owned(), json!(sid));
            }
            data.insert("replies".to_owned(), json!(a.replies));
            if let Some(ref url) = a.website {
                data.insert("website".to_owned(), json!(url));
            }
            data.insert("updatedAt".to_owned(), json!(a.updated_at));

            Ok(RecordBody {
                item: a.artifact.clone(),
                kind: "artifact".to_owned(),
                run: a.run.clone(),
                ts: a.updated_at,
                status: "completed".to_owned(),
                data: Value::Object(data),
                native: None,
            })
        }
        ArtifactRecordInput::Deleted(d) => {
            if !is_artifact_id(&d.artifact) || d.version == 0 || d.version > MAX_SAFE_INTEGER {
                return Err(ThreadOpError::invalid("invalid artifact id or version"));
            }
            validate_artifact_title(&d.title)?;
            if d.updated_at < 0 || (d.updated_at as u64) > MAX_SAFE_INTEGER {
                return Err(ThreadOpError::invalid("invalid artifact updatedAt"));
            }
            let mut data = Map::new();
            data.insert("artifact".to_owned(), json!(d.artifact));
            data.insert("version".to_owned(), json!(d.version));
            data.insert("state".to_owned(), json!("deleted"));
            data.insert("title".to_owned(), json!(d.title));
            data.insert("artifactKind".to_owned(), json!(d.artifact_kind.as_str()));
            if let Some(ref by) = d.deleted_by {
                if !is_command_id(by) {
                    return Err(ThreadOpError::invalid("invalid artifact deletedBy"));
                }
                data.insert("deletedBy".to_owned(), json!(by));
            }
            data.insert("updatedAt".to_owned(), json!(d.updated_at));

            Ok(RecordBody {
                item: d.artifact.clone(),
                kind: "artifact".to_owned(),
                run: None,
                ts: d.updated_at,
                status: "cancelled".to_owned(),
                data: Value::Object(data),
                native: None,
            })
        }
    }
}

// ---------------------------------------------------------------------------
// 4. Artifact Store (`ArtifactStore`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReplyEntry {
    pub item_id: String,
    pub thread: String,
    pub artifact: String,
    pub version: u64,
    pub sender: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    pub prompt: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredArtifact {
    pub thread: String,
    pub artifact: String,
    pub version: u64,
    pub state: ArtifactState,
    pub title: String,
    pub artifact_kind: ArtifactKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
    pub replies: bool,
    /// Its site on here.now, also while a later version is not there. A deleted artifact has it until the site is gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<Website>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_by: Option<String>,
    pub updated_at: i64,
    #[serde(default)]
    pub reply_log: Vec<ArtifactReplyEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactPublishInput {
    pub thread: String,
    /// Existing `art_*` ID to bump version in place, or `None` to mint a new ID.
    pub artifact: Option<String>,
    pub title: String,
    pub artifact_kind: ArtifactKind,
    pub entry: Option<String>,
    pub files: Option<u64>,
    pub bytes: u64,
    pub sha256: String,
    pub blob: String,
    pub file_key: String,
    pub storage_id: Option<String>,
    pub replies: bool,
    /// Where this version is on the web.
    pub website: Option<Website>,
    pub run: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ArtifactReplyOutcome {
    pub entry: ArtifactReplyEntry,
    /// Provenance-guarded prompt ready to enqueue as a continuation turn.
    pub prompt: String,
    /// Validated `user_message.data.via` object (`{ kind: "artifact", artifact, version }`).
    pub via: ArtifactMessageVia,
    /// Client-compatible `user_message` record ready to append to the thread log.
    pub user_message_record: RecordBody,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ArtifactDeleteOutcome {
    pub artifact: StoredArtifact,
    pub already_deleted: bool,
    pub tombstone_record: RecordBody,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedArtifacts {
    /// Keyed by `thread -> (artifact_id -> StoredArtifact)`.
    threads: BTreeMap<String, BTreeMap<String, StoredArtifact>>,
}

/// Thread-scoped in-memory + atomic JSON-persisted artifact registry handling
/// publish/versioning, `artifact_reply`, and `artifact_delete`.
pub struct ArtifactStore {
    path: Option<PathBuf>,
    state: Mutex<PersistedArtifacts>,
}

impl ArtifactStore {
    /// Creates a purely in-memory artifact store (for tests or ephemeral sessions).
    pub fn in_memory() -> Self {
        Self {
            path: None,
            state: Mutex::new(PersistedArtifacts::default()),
        }
    }

    /// Opens or creates a JSON-persisted artifact store at `path` (mode `0600`).
    pub fn open(path: impl AsRef<Path>) -> Result<Self, ThreadOpError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
        let persisted = if path.exists() {
            let raw = fs::read_to_string(&path)?;
            if raw.trim().is_empty() {
                PersistedArtifacts::default()
            } else {
                serde_json::from_str(&raw)?
            }
        } else {
            PersistedArtifacts::default()
        };
        Ok(Self {
            path: Some(path),
            state: Mutex::new(persisted),
        })
    }

    fn persist_locked(&self, state: &PersistedArtifacts) -> Result<(), ThreadOpError> {
        let Some(ref target) = self.path else {
            return Ok(());
        };
        let bytes = serde_json::to_vec_pretty(state)?;
        let suffix = b64u(&random_bytes::<8>());
        let tmp = target.with_extension(format!("json.{suffix}.tmp"));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        let write_res = file.write_all(&bytes).and_then(|_| file.sync_all());
        drop(file);
        if let Err(err) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&tmp, target) {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        Ok(())
    }

    fn new_artifact_id() -> String {
        let raw = random_bytes::<16>();
        format!("art_{}", &base32_encode(&raw)[..26])
    }

    /// Publishes a new artifact or bumps an existing active artifact's version in place.
    pub fn publish(
        &self,
        input: ArtifactPublishInput,
        now_ms: i64,
    ) -> Result<(StoredArtifact, RecordBody), ThreadOpError> {
        if !is_command_id(&input.thread) {
            return Err(ThreadOpError::invalid("invalid thread id"));
        }
        let mut state = self.state.lock().unwrap();
        let thread_map = state.threads.entry(input.thread.clone()).or_default();

        let (artifact_id, version, existing_replies, existing_website) = match input.artifact {
            Some(ref id) => {
                if !is_artifact_id(id) {
                    return Err(ThreadOpError::invalid("artifact id must match art_<token>"));
                }
                let Some(existing) = thread_map.get(id) else {
                    return Err(ThreadOpError::new(
                        "not_found",
                        "artifact id does not belong to this thread",
                    ));
                };
                if existing.state == ArtifactState::Deleted {
                    return Err(ThreadOpError::new(
                        "artifact_deleted",
                        "cannot update a deleted artifact",
                    ));
                }
                (id.clone(), existing.version + 1, existing.reply_log.clone(), existing.website.clone())
            }
            None => (Self::new_artifact_id(), 1, Vec::new(), None),
        };

        let title = normalize_artifact_title(&input.title);
        let record = build_artifact_record(&ArtifactRecordInput::Active(ActiveArtifactInput {
            artifact: artifact_id.clone(),
            version,
            title: title.clone(),
            artifact_kind: input.artifact_kind,
            entry: input.entry.clone(),
            files: input.files,
            bytes: input.bytes,
            sha256: input.sha256.clone(),
            blob: input.blob.clone(),
            file_key: input.file_key.clone(),
            storage_id: input.storage_id.clone(),
            replies: input.replies,
            website: input.website.as_ref().map(|website| website.url.clone()),
            updated_at: now_ms,
            run: input.run.clone(),
        }))?;

        let stored = StoredArtifact {
            thread: input.thread.clone(),
            artifact: artifact_id.clone(),
            version,
            state: ArtifactState::Active,
            title,
            artifact_kind: input.artifact_kind,
            entry: input.entry,
            files: input.files,
            bytes: Some(input.bytes),
            sha256: Some(input.sha256),
            blob: Some(input.blob),
            file_key: Some(input.file_key),
            storage_id: input.storage_id,
            replies: input.replies,
            website: input.website.or(existing_website),
            deleted_by: None,
            updated_at: now_ms,
            reply_log: existing_replies,
        };
        thread_map.insert(artifact_id, stored.clone());
        self.persist_locked(&state)?;
        Ok((stored, record))
    }

    pub fn get(&self, thread: &str, artifact: &str) -> Option<StoredArtifact> {
        let state = self.state.lock().unwrap();
        state.threads.get(thread)?.get(artifact).cloned()
    }

    /// Forgets the artifacts of a deleted thread, except for sites that are still on the web.
    pub(crate) fn delete_thread(&self, thread: &str) {
        let mut state = self.state.lock().unwrap();
        let Some(artifacts) = state.threads.get_mut(thread) else { return };
        artifacts.retain(|_, artifact| artifact.website.is_some());
        for artifact in artifacts.values_mut() {
            artifact.state = ArtifactState::Deleted;
            artifact.title = String::new();
            (artifact.blob, artifact.file_key, artifact.sha256, artifact.storage_id) = (None, None, None, None);
            artifact.reply_log.clear();
        }
        if artifacts.is_empty() {
            state.threads.remove(thread);
        }
        if let Err(err) = self.persist_locked(&state) {
            tracing::error!(%thread, error = %err, "failed to forget the artifacts of a deleted thread");
        }
    }

    pub(crate) fn websites_to_delete(&self) -> Vec<(String, String, Website)> {
        let state = self.state.lock().unwrap();
        let deleted = state.threads.values().flat_map(BTreeMap::values).filter(|artifact| artifact.state == ArtifactState::Deleted);
        deleted.filter_map(|a| Some((a.thread.clone(), a.artifact.clone(), a.website.clone()?))).collect()
    }

    pub(crate) fn website_deleted(&self, thread: &str, artifact: &str) {
        let mut state = self.state.lock().unwrap();
        if let Some(artifact) = state.threads.get_mut(thread).and_then(|artifacts| artifacts.get_mut(artifact)) {
            artifact.website = None;
        }
        if let Err(err) = self.persist_locked(&state) {
            tracing::error!(%thread, error = %err, "failed to forget a website that is gone");
        }
    }

    /// Lists artifacts in `thread`, sorted newest `updated_at` first, then `artifact` ascending.
    pub fn list(&self, thread: &str, include_deleted: bool) -> Vec<StoredArtifact> {
        let state = self.state.lock().unwrap();
        let Some(map) = state.threads.get(thread) else {
            return Vec::new();
        };
        let mut out: Vec<StoredArtifact> = map
            .values()
            .filter(|a| include_deleted || a.state == ArtifactState::Active)
            .cloned()
            .collect();
        out.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.artifact.cmp(&b.artifact))
        });
        out
    }

    /// Handles a validated `artifact_reply` command: validates state/version/replies flag,
    /// builds the provenance-fenced continuation prompt, records the reply durably, and constructs
    /// the client-compatible `user_message` record with `via: { kind: "artifact", artifact, version }`.
    pub fn handle_reply(
        &self,
        cmd: &ParsedArtifactReply,
        sender: &str,
        item_id: &str,
        delivery: SendDelivery,
        now_ms: i64,
    ) -> Result<ArtifactReplyOutcome, ThreadOpError> {
        let mut state = self.state.lock().unwrap();
        let stored = state
            .threads
            .get_mut(&cmd.thread)
            .and_then(|m| m.get_mut(&cmd.artifact))
            .ok_or_else(|| ThreadOpError::new("not_found", "artifact not found in thread"))?;

        if stored.state == ArtifactState::Deleted {
            return Err(ThreadOpError::new(
                "artifact_deleted",
                "cannot reply to a deleted artifact",
            ));
        }
        if !stored.replies {
            return Err(ThreadOpError::invalid(
                "artifact does not accept replies",
            ));
        }
        if cmd.version > stored.version {
            return Err(ThreadOpError::invalid(
                "artifact reply version exceeds published version",
            ));
        }

        let prompt = format_artifact_reply_prompt(
            &stored.title,
            &stored.artifact,
            cmd.version,
            cmd.text.as_deref(),
            cmd.data.as_ref(),
        )?;
        let via = ArtifactMessageVia::new(&cmd.artifact, cmd.version)?;
        let user_message_record = build_user_message_record(&UserMessageRecordInput {
            item: item_id.to_owned(),
            run: None,
            ts: now_ms,
            status: if delivery == SendDelivery::Queue {
                "pending".to_owned()
            } else {
                "completed".to_owned()
            },
            text: prompt.clone(),
            from: sender.to_owned(),
            delivery,
            origin: Some("user".to_owned()),
            attachments: Vec::new(),
            refs: Vec::new(),
            not_after: None,
            via: Some(via.clone()),
            queue_position: None,
        })?;

        let entry = ArtifactReplyEntry {
            item_id: item_id.to_owned(),
            thread: cmd.thread.clone(),
            artifact: cmd.artifact.clone(),
            version: cmd.version,
            sender: sender.to_owned(),
            text: cmd.text.clone(),
            data: cmd.data.clone(),
            prompt: prompt.clone(),
            at: now_ms,
        };
        stored.reply_log.push(entry.clone());
        self.persist_locked(&state)?;

        Ok(ArtifactReplyOutcome {
            entry,
            prompt,
            via,
            user_message_record,
        })
    }

    /// Handles a validated `artifact_delete` command (idempotent on already-deleted artifacts).
    pub fn handle_delete(
        &self,
        cmd: &ParsedArtifactDelete,
        deleted_by: Option<&str>,
        now_ms: i64,
    ) -> Result<ArtifactDeleteOutcome, ThreadOpError> {
        let mut state = self.state.lock().unwrap();
        let stored = state
            .threads
            .get_mut(&cmd.thread)
            .and_then(|m| m.get_mut(&cmd.artifact))
            .ok_or_else(|| ThreadOpError::new("not_found", "artifact not found in thread"))?;

        if stored.state == ArtifactState::Deleted {
            let tombstone_record =
                build_artifact_record(&ArtifactRecordInput::Deleted(DeletedArtifactInput {
                    artifact: stored.artifact.clone(),
                    version: stored.version,
                    title: stored.title.clone(),
                    artifact_kind: stored.artifact_kind,
                    deleted_by: stored.deleted_by.clone(),
                    updated_at: stored.updated_at,
                }))?;
            return Ok(ArtifactDeleteOutcome {
                artifact: stored.clone(),
                already_deleted: true,
                tombstone_record,
            });
        }

        let tombstone_record =
            build_artifact_record(&ArtifactRecordInput::Deleted(DeletedArtifactInput {
                artifact: stored.artifact.clone(),
                version: stored.version,
                title: stored.title.clone(),
                artifact_kind: stored.artifact_kind,
                deleted_by: deleted_by.map(str::to_owned),
                updated_at: now_ms,
            }))?;

        stored.state = ArtifactState::Deleted;
        stored.bytes = None;
        stored.sha256 = None;
        stored.blob = None;
        stored.file_key = None;
        stored.storage_id = None;
        stored.entry = None;
        stored.files = None;
        stored.replies = false;
        stored.deleted_by = deleted_by.map(str::to_owned);
        stored.updated_at = now_ms;
        let snapshot = stored.clone();
        self.persist_locked(&state)?;

        Ok(ArtifactDeleteOutcome {
            artifact: snapshot,
            already_deleted: false,
            tombstone_record,
        })
    }

    pub fn replies_for(&self, thread: &str, artifact: &str) -> Vec<ArtifactReplyEntry> {
        self.get(thread, artifact)
            .map(|a| a.reply_log)
            .unwrap_or_default()
    }
}

// ---------------------------------------------------------------------------
// 5. Encrypted Blob Codec & Attachment Spool Helper (`materialize_attachments`)
// ---------------------------------------------------------------------------

/// Wire reference for an encrypted blob attachment (§3.6).
///
/// Supports both:
/// - Standard Bosun `BSB0` chunked XChaCha20-Poly1305 (`nonce: None`, `fileKey` = 32-byte key)
/// - Direct raw XChaCha20-Poly1305 (`nonce: Some(24-byte b64u)`, `key`/`fileKey` = 32-byte key).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobReference {
    pub blob: String,
    #[serde(alias = "key")]
    pub file_key: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
}

impl BlobReference {
    pub fn from_attachment_meta(meta: &AttachmentMeta) -> Self {
        Self {
            blob: meta.blob.clone(),
            file_key: meta.file_key.clone(),
            size: meta.size,
            nonce: None,
            storage_id: meta.storage_id.clone(),
            id: Some(meta.id.clone()),
            name: Some(meta.name.clone()),
            mime: Some(meta.mime.clone()),
        }
    }
}

fn blob_chunk_count(size: usize) -> usize {
    1.max(size.div_ceil(BLOB_CHUNK_BYTES))
}

/// Exact ciphertext byte length of a `BSB0` encrypted blob (`packages/crypto/src/blob.ts`).
pub fn blob_ciphertext_bytes(size: usize) -> Result<usize, ThreadOpError> {
    if size > MAX_BLOB_PLAINTEXT_BYTES {
        return Err(ThreadOpError::new(
            "too_large",
            "blob plaintext exceeds 64 MiB limit",
        ));
    }
    Ok(BLOB_HEADER_BYTES + size + BLOB_TAG_BYTES * blob_chunk_count(size))
}

fn bsb0_chunk_nonce(prefix: &[u8; 16], index: u32, is_last: bool) -> [u8; 24] {
    let mut nonce = [0u8; 24];
    nonce[..16].copy_from_slice(prefix);
    nonce[16..20].copy_from_slice(&index.to_be_bytes());
    nonce[23] = if is_last { 1 } else { 0 };
    nonce
}

/// Encrypts `plaintext` into a canonical Bosun `BSB0` chunked XChaCha20-Poly1305 object
/// (`packages/crypto/src/blob.ts:sealBlob`).
pub fn seal_blob(plaintext: &[u8]) -> Result<(BlobReference, Vec<u8>), ThreadOpError> {
    let size = plaintext.len();
    let expected_len = blob_ciphertext_bytes(size)?;
    let prefix = random_bytes::<16>();
    let key = random_bytes::<32>();
    let mut ciphertext = Vec::with_capacity(expected_len);
    ciphertext.extend_from_slice(BLOB_MAGIC);
    ciphertext.extend_from_slice(&prefix);

    let chunks = blob_chunk_count(size);
    for idx in 0..chunks {
        let start = idx * BLOB_CHUNK_BYTES;
        let end = (start + BLOB_CHUNK_BYTES).min(size);
        let chunk = &plaintext[start..end];
        let nonce = bsb0_chunk_nonce(&prefix, idx as u32, idx + 1 == chunks);
        let sealed = xchacha20poly1305_seal(&key, &nonce, chunk, BLOB_AAD)?;
        ciphertext.extend_from_slice(&sealed);
    }

    let blob = b64u(&sha256_parts(&[&ciphertext]));
    let file_key = b64u(&key);
    Ok((
        BlobReference {
            blob,
            file_key,
            size: size as u64,
            nonce: None,
            storage_id: None,
            id: None,
            name: None,
            mime: None,
        },
        ciphertext,
    ))
}

/// Verifies digest, header, length, and decrypts a canonical Bosun `BSB0` blob
/// (`packages/crypto/src/blob.ts:openBlob`).
pub fn open_blob(reference: &BlobReference, ciphertext: &[u8]) -> Result<Vec<u8>, ThreadOpError> {
    if !is_blob_id(&reference.blob) || !is_blob_id(&reference.file_key) {
        return Err(ThreadOpError::new(
            "attachment_unavailable",
            "invalid blob reference",
        ));
    }
    let key = from_b64u_fixed::<32>(&reference.file_key)?;
    let size = usize::try_from(reference.size)
        .map_err(|_| ThreadOpError::new("attachment_unavailable", "blob size overflow"))?;
    let expected_ct_len = blob_ciphertext_bytes(size)?;
    if ciphertext.len() != expected_ct_len {
        return Err(ThreadOpError::new(
            "attachment_unavailable",
            "invalid blob length",
        ));
    }
    if &ciphertext[..4] != BLOB_MAGIC {
        return Err(ThreadOpError::new(
            "attachment_unavailable",
            "invalid blob header",
        ));
    }
    if b64u(&sha256_parts(&[ciphertext])) != reference.blob {
        return Err(ThreadOpError::new(
            "attachment_unavailable",
            "invalid blob digest",
        ));
    }
    let mut prefix = [0u8; 16];
    prefix.copy_from_slice(&ciphertext[4..BLOB_HEADER_BYTES]);

    let mut plaintext = Vec::with_capacity(size);
    let chunks = blob_chunk_count(size);
    for idx in 0..chunks {
        let start = idx * BLOB_CHUNK_BYTES;
        let chunk_plain_len = BLOB_CHUNK_BYTES.min(size - start);
        let offset = BLOB_HEADER_BYTES + idx * (BLOB_CHUNK_BYTES + BLOB_TAG_BYTES);
        let chunk_ct = &ciphertext[offset..offset + chunk_plain_len + BLOB_TAG_BYTES];
        let nonce = bsb0_chunk_nonce(&prefix, idx as u32, idx + 1 == chunks);
        let chunk = xchacha20poly1305_open(&key, &nonce, chunk_ct, BLOB_AAD)?;
        plaintext.extend_from_slice(&chunk);
    }
    Ok(plaintext)
}

/// Decrypts a `BlobReference` ciphertext: uses direct XChaCha20-Poly1305 when `reference.nonce`
/// is supplied, or canonical Bosun `BSB0` chunked XChaCha20-Poly1305 when `reference.nonce` is `None`.
pub fn decrypt_blob_reference(
    reference: &BlobReference,
    ciphertext: &[u8],
) -> Result<Vec<u8>, ThreadOpError> {
    if let Some(ref nonce_b64) = reference.nonce {
        let key = from_b64u_fixed::<32>(&reference.file_key)
            .map_err(|_| ThreadOpError::new("attachment_unavailable", "invalid blob key"))?;
        let nonce = from_b64u_fixed::<24>(nonce_b64)
            .map_err(|_| ThreadOpError::new("attachment_unavailable", "invalid blob nonce"))?;
        let plaintext = xchacha20poly1305_open(&key, &nonce, ciphertext, b"")
            .or_else(|_| xchacha20poly1305_open(&key, &nonce, ciphertext, BLOB_AAD))
            .map_err(|_| ThreadOpError::new("attachment_unavailable", "blob decrypt failed"))?;
        if plaintext.len() as u64 != reference.size {
            return Err(ThreadOpError::new(
                "attachment_unavailable",
                "decrypted blob size mismatch",
            ));
        }
        return Ok(plaintext);
    }
    open_blob(reference, ciphertext)
}

fn image_extension_for_mime(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

fn sanitize_attachment_filename(index: usize, name: Option<&str>, mime: Option<&str>) -> String {
    if let Some(ext) = mime.and_then(image_extension_for_mime) {
        return format!("attachment-{}.{ext}", index + 1);
    }
    if let Some(raw_name) = name {
        let base = Path::new(raw_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let clean: String = base
            .chars()
            .filter(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')
            })
            .take(80)
            .collect();
        let trimmed = clean.trim_start_matches('.');
        if !trimmed.is_empty() && trimmed != "." && trimmed != ".." {
            return format!("attachment-{}-{trimmed}", index + 1);
        }
    }
    format!("attachment-{}", index + 1)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedAttachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub path: PathBuf,
    pub is_image: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedAttachments {
    pub dir: PathBuf,
    pub entries: Vec<MaterializedAttachment>,
    pub images: Vec<MaterializedAttachment>,
    pub files: Vec<MaterializedAttachment>,
}

impl MaterializedAttachments {
    /// Removes all materialized attachment files written in `self.entries`.
    pub fn cleanup(&self) {
        for entry in &self.entries {
            let _ = fs::remove_file(&entry.path);
        }
    }
}

/// Decrypts encrypted `BlobReference` attachments from `LocalEncryptedBlobStore`
/// into `<bosun_home>/attachments/<thread>/` (dir `0700`, files `0600`) so `claude`/`codex`/`agy`
/// adapters receive real local file paths.
pub fn materialize_attachments(
    bosun_home: &Path,
    thread: &str,
    attachments: &[BlobReference],
    blob_store: &LocalEncryptedBlobStore,
) -> Result<MaterializedAttachments, ThreadOpError> {
    if thread.is_empty()
        || !is_command_id(thread)
        || thread.contains('/')
        || thread.contains('\\')
        || thread.contains("..")
    {
        return Err(ThreadOpError::invalid(
            "invalid thread id for attachment spool",
        ));
    }

    let dir = bosun_home.join("attachments").join(thread);
    if attachments.is_empty() {
        return Ok(MaterializedAttachments {
            dir,
            entries: Vec::new(),
            images: Vec::new(),
            files: Vec::new(),
        });
    }

    fs::create_dir_all(&dir)?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));

    let mut written_paths: Vec<PathBuf> = Vec::with_capacity(attachments.len());
    let mut entries = Vec::with_capacity(attachments.len());
    let mut images = Vec::new();
    let mut files = Vec::new();
    let mut used_names: HashSet<String> = HashSet::new();

    for (idx, att) in attachments.iter().enumerate() {
        let ciphertext = match blob_store.get_ciphertext(&att.blob) {
            Ok(Some(bytes)) => bytes,
            _ => {
                for p in &written_paths {
                    let _ = fs::remove_file(p);
                }
                return Err(ThreadOpError::new(
                    "attachment_unavailable",
                    format!("blob '{}' not found in local encrypted store", att.blob),
                ));
            }
        };

        let plaintext = match decrypt_blob_reference(att, &ciphertext) {
            Ok(pt) => pt,
            Err(err) => {
                for p in &written_paths {
                    let _ = fs::remove_file(p);
                }
                return Err(err);
            }
        };

        let mut filename =
            sanitize_attachment_filename(idx, att.name.as_deref(), att.mime.as_deref());
        // Another message of the running turn can have a file of this name.
        if !used_names.insert(filename.clone()) || dir.join(&filename).exists() {
            filename = format!("{}-{filename}", b64u(&random_bytes::<4>()));
            used_names.insert(filename.clone());
        }
        let target = dir.join(&filename);
        let tmp = dir.join(format!(".{filename}.{}.tmp", b64u(&random_bytes::<6>())));

        let write_result = (|| -> Result<(), std::io::Error> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            file.write_all(&plaintext)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &target)?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp);
            for p in &written_paths {
                let _ = fs::remove_file(p);
            }
            return Err(ThreadOpError::new(
                "attachment_unavailable",
                format!("failed to materialize attachment: {err}"),
            ));
        }

        written_paths.push(target.clone());
        let mime = att
            .mime
            .clone()
            .unwrap_or_else(|| "application/octet-stream".to_owned());
        let is_image = image_extension_for_mime(&mime).is_some();
        let entry = MaterializedAttachment {
            id: att
                .id
                .clone()
                .unwrap_or_else(|| format!("att_{}", idx + 1)),
            name: att.name.clone().unwrap_or(filename),
            mime,
            size: plaintext.len() as u64,
            path: target,
            is_image,
        };
        if is_image {
            images.push(entry.clone());
        } else {
            files.push(entry.clone());
        }
        entries.push(entry);
    }

    Ok(MaterializedAttachments {
        dir,
        entries,
        images,
        files,
    })
}

/// Async multi-device attachment materialization backed by `DaemonBlobBackend`
/// (checks local encrypted store -> User S3 by `storageId` -> server-managed Better Upload S3),
/// writing verified plaintexts into `<bosun_home>/attachments/<thread>/` (`0700` dir, `0600` files).
pub async fn materialize_attachments_async(
    bosun_home: &Path,
    thread: &str,
    attachments: &[BlobReference],
    backend: &crate::s3_storage::DaemonBlobBackend,
) -> Result<MaterializedAttachments, ThreadOpError> {
    materialize_attachments_with_scope(bosun_home, thread, attachments, backend, true).await
}

/// The local spool always belongs to this thread. Only the authenticated relay
/// request omits the thread on an account that negotiated legacy blob storage.
pub(crate) async fn materialize_attachments_with_scope(
    bosun_home: &Path,
    thread: &str,
    attachments: &[BlobReference],
    backend: &crate::s3_storage::DaemonBlobBackend,
    thread_scoped: bool,
) -> Result<MaterializedAttachments, ThreadOpError> {
    if thread.is_empty()
        || !is_command_id(thread)
        || thread.contains('/')
        || thread.contains('\\')
        || thread.contains("..")
    {
        return Err(ThreadOpError::invalid(
            "invalid thread id for attachment spool",
        ));
    }

    let dir = bosun_home.join("attachments").join(thread);
    if attachments.is_empty() {
        return Ok(MaterializedAttachments {
            dir,
            entries: Vec::new(),
            images: Vec::new(),
            files: Vec::new(),
        });
    }

    fs::create_dir_all(&dir)?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));

    let mut written_paths: Vec<PathBuf> = Vec::with_capacity(attachments.len());
    let mut entries = Vec::with_capacity(attachments.len());
    let mut images = Vec::new();
    let mut files = Vec::new();
    let mut used_names: HashSet<String> = HashSet::new();

    for (idx, att) in attachments.iter().enumerate() {
        let plaintext = match backend.download_attachment_blob(thread_scoped.then_some(thread), att).await {
            Ok(pt) => pt,
            Err(err) => {
                tracing::warn!(stage = "read", part = idx + 1, reason = err.code(), scoped = thread_scoped,
                    user_storage = att.storage_id.is_some(), "attachment read failed");
                for p in &written_paths {
                    let _ = fs::remove_file(p);
                }
                return Err(ThreadOpError::new(
                    "attachment_unavailable",
                    format!("failed to download attachment blob '{}': {err}", att.blob),
                ));
            }
        };

        let mut filename =
            sanitize_attachment_filename(idx, att.name.as_deref(), att.mime.as_deref());
        // Another message of the running turn can have a file of this name.
        if !used_names.insert(filename.clone()) || dir.join(&filename).exists() {
            filename = format!("{}-{filename}", b64u(&random_bytes::<4>()));
            used_names.insert(filename.clone());
        }
        let target = dir.join(&filename);
        let tmp = dir.join(format!(".{filename}.{}.tmp", b64u(&random_bytes::<6>())));

        let write_result = (|| -> Result<(), std::io::Error> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            file.write_all(&plaintext)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &target)?;
            Ok(())
        })();

        if let Err(err) = write_result {
            tracing::warn!(stage = "spool", part = idx + 1, reason = ?err.kind(), "attachment write failed");
            let _ = fs::remove_file(&tmp);
            for p in &written_paths {
                let _ = fs::remove_file(p);
            }
            return Err(ThreadOpError::new(
                "attachment_unavailable",
                format!("failed to materialize attachment: {err}"),
            ));
        }

        written_paths.push(target.clone());
        let mime = att
            .mime
            .clone()
            .unwrap_or_else(|| "application/octet-stream".to_owned());
        let is_image = image_extension_for_mime(&mime).is_some();
        let entry = MaterializedAttachment {
            id: att
                .id
                .clone()
                .unwrap_or_else(|| format!("att_{}", idx + 1)),
            name: att.name.clone().unwrap_or(filename),
            mime,
            size: plaintext.len() as u64,
            path: target,
            is_image,
        };
        if is_image {
            images.push(entry.clone());
        } else {
            files.push(entry.clone());
        }
        entries.push(entry);
    }

    Ok(MaterializedAttachments {
        dir,
        entries,
        images,
        files,
    })
}

// ---------------------------------------------------------------------------
// Unused import guard helpers (re-exported utilities for downstream callers)
// ---------------------------------------------------------------------------

/// Validates a closed reply body against `parseThreadDeleteReply` / `parseTaskCommandReply` rules.
pub fn validate_closed_thread_reply(
    body: &Value,
    expected_thread: Option<&str>,
    allowed_rejections: &[&str],
) -> Result<(), ThreadOpError> {
    let map = as_obj(body)?;
    if map.get("op").and_then(Value::as_str) != Some("command_result") {
        return Err(ThreadOpError::invalid("op must be command_result"));
    }
    let _reply_to = read_id(map, "replyTo")?;
    let _at = read_safe_u64(map, "at", 0)?;
    let outcome = map
        .get("outcome")
        .and_then(Value::as_str)
        .ok_or_else(|| ThreadOpError::invalid("missing outcome"))?;
    let allowed_fields = match outcome {
        "accepted" => CLOSED_ACCEPTED_FIELDS,
        "rejected" => CLOSED_REJECTED_FIELDS,
        "indeterminate" => CLOSED_INDETERMINATE_FIELDS,
        _ => return Err(ThreadOpError::invalid("invalid outcome")),
    };
    ensure_allowed_keys(map, allowed_fields)?;
    match outcome {
        "accepted" => {
            if map.get("disposition").and_then(Value::as_str) != Some("applied") {
                return Err(ThreadOpError::invalid("disposition must be applied"));
            }
            let got = map.get("thread").and_then(Value::as_str);
            if expected_thread.is_none() || got != expected_thread {
                return Err(ThreadOpError::invalid("thread mismatch on accepted reply"));
            }
        }
        "rejected" => {
            let reason = read_id(map, "reason")?;
            if !allowed_rejections.contains(&reason.as_str()) {
                return Err(ThreadOpError::invalid("unexpected rejection reason"));
            }
        }
        "indeterminate" => {
            if map.get("reason").and_then(Value::as_str) != Some("delivery_unknown") {
                return Err(ThreadOpError::invalid(
                    "indeterminate reason must be delivery_unknown",
                ));
            }
            if let Some(t) = map.get("thread").and_then(Value::as_str) {
                if Some(t) != expected_thread {
                    return Err(ThreadOpError::invalid("indeterminate thread mismatch"));
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}

/// Helper to build a lookup table of valid `base64url` decoded bytes for verification tests/callers.
pub fn decode_b64u_checked(s: &str) -> Result<Vec<u8>, ThreadOpError> {
    Ok(from_b64u(s)?)
}

/// Convenience helper for mapping `HashMap` / `BTreeMap` task records by ID.
pub fn index_records_by_item(records: &[RecordBody]) -> HashMap<String, RecordBody> {
    let mut map = HashMap::with_capacity(records.len());
    for rec in records {
        map.insert(rec.item.clone(), rec.clone());
    }
    map
}

// ---------------------------------------------------------------------------
// Comprehensive Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{create_device, DeviceRole};
    use crate::identity_ext::{
        create_local_identity_bundle, verify_thread_deleted_envelope, ThreadDescriptor,
    };
    use crate::local_relay::BlobReservation;
    use std::sync::Arc;

    const SAMPLE_THREAD: &str = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const SAMPLE_SOURCE_THREAD: &str = "thr_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const SAMPLE_PROJECT: &str = "prj_alpha_01";
    const SAMPLE_TASK: &str = "tsk_01";
    const SAMPLE_ATTEMPT: &str = "tsk_01.a1";

    fn sample_blob_id(byte: u8) -> String {
        b64u(&[byte; 32])
    }

    fn sample_ckpt(account: &str) -> ListCheckpoint {
        ListCheckpoint {
            account: account.to_owned(),
            seq: 2,
            hash: sample_blob_id(0x42),
        }
    }

    // --- 1. ParsedQueueEdit ---

    #[test]
    fn accepts_an_attachment_as_the_clients_send_it() {
        let case: Value = serde_json::from_str(include_str!(
            "../../../packages/client-core/src/models/message-attachment.case.json"
        ))
        .unwrap();
        let parsed = parse_attachment_metas(std::slice::from_ref(&case)).unwrap();
        assert_eq!((parsed[0].id.as_str(), parsed[0].size), ("att_1", 12));
        for key in ["id", "name", "mime", "size", "blob", "fileKey"] {
            let mut incomplete = case.clone();
            incomplete.as_object_mut().unwrap().remove(key);
            assert!(parse_attachment_metas(&[incomplete]).is_err(), "{key}");
        }
    }

    #[test]
    fn queue_edit_parses_real_client_wire_format_and_legacy_format() {
        // Real client wire format: cancel
        let cancel = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "queuedItem": "msg_01",
            "cancel": true,
        }))
        .unwrap();
        assert_eq!(cancel.queued_item, "msg_01");
        assert_eq!(cancel.action, QueueEditAction::Cancel);

        // Real client wire format: retry
        let retry = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "queuedItem": "msg_02",
            "retry": true,
        }))
        .unwrap();
        assert_eq!(retry.action, QueueEditAction::Retry);

        // Real client wire format: promote requires expectedRun
        let promote = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "queuedItem": "msg_03",
            "promote": true,
            "expectedRun": "run_09",
        }))
        .unwrap();
        assert_eq!(
            promote.action,
            QueueEditAction::Promote {
                expected_run: Some("run_09".to_owned())
            }
        );
        assert_eq!(
            ParsedQueueEdit::parse(&json!({
                "op": "queue_edit",
                "thread": SAMPLE_THREAD,
                "queuedItem": "msg_03",
                "promote": true,
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        // Real client wire format: text edit
        let text = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "queuedItem": "msg_04",
            "text": "updated prompt",
        }))
        .unwrap();
        assert_eq!(
            text.action,
            QueueEditAction::Text {
                text: "updated prompt".to_owned()
            }
        );
        // Empty text rejected
        assert_eq!(
            ParsedQueueEdit::parse(&json!({
                "op": "queue_edit",
                "thread": SAMPLE_THREAD,
                "queuedItem": "msg_04",
                "text": "",
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        // Legacy `{ action, item }` format
        let legacy_cancel = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "action": "cancel",
            "item": "q_1",
        }))
        .unwrap();
        assert_eq!(legacy_cancel.queued_item, "q_1");
        assert_eq!(legacy_cancel.action, QueueEditAction::Cancel);

        let legacy_clear = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "action": "cancel",
        }))
        .unwrap();
        assert_eq!(legacy_clear.action, QueueEditAction::ClearAll);

        let legacy_text = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "action": "text",
            "itemId": "q_2",
            "text": "edited",
        }))
        .unwrap();
        assert_eq!(legacy_text.queued_item, "q_2");
        assert_eq!(
            legacy_text.action,
            QueueEditAction::Text {
                text: "edited".to_owned()
            }
        );

        let legacy_promote = ParsedQueueEdit::parse(&json!({
            "op": "queue_edit",
            "thread": SAMPLE_THREAD,
            "action": "promote",
            "id": "q_3",
        }))
        .unwrap();
        assert_eq!(legacy_promote.queued_item, "q_3");
        assert_eq!(
            legacy_promote.action,
            QueueEditAction::Promote { expected_run: None }
        );
    }

    // --- 2. ParsedThreadCreate ---

    #[test]
    fn thread_create_parses_scratch_project_workspaces_and_profiles() {
        // Scratch thread (`project: null`)
        let scratch = ParsedThreadCreate::parse(&json!({
            "op": "thread_create",
            "thread": SAMPLE_THREAD,
            "nonce": "abc123_-XYZ",
            "project": null,
            "runtime": "claude",
            "mode": "approval_required",
            "model": "claude-sonnet-4-6",
            "effort": "high",
            "fast": true,
        }))
        .unwrap();
        assert_eq!(scratch.project, None);
        assert_eq!(scratch.runtime, RuntimeId::Claude);
        assert_eq!(scratch.effort, Some(ModelEffort::High));
        assert_eq!(scratch.fast, Some(true));
        assert_eq!(scratch.workspace, WorkspaceSelection::Shared);
        assert_eq!(scratch.validate_profile().unwrap(), None);

        // A project's main chat may be a scratch thread, and then has a title too.
        let create = |extra: Value| {
            let mut body = json!({
                "op": "thread_create", "thread": SAMPLE_THREAD, "nonce": "abc123",
                "project": null, "runtime": "claude",
            });
            body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            ParsedThreadCreate::parse(&body)
        };
        let main_chat = create(json!({ "role": "project", "title": "Bosun" })).unwrap();
        assert!(main_chat.project_chat);
        assert_eq!(main_chat.title.as_deref(), Some("Bosun"));
        assert!(create(json!({ "role": "project", "project": "prj_1" })).unwrap().project_chat);
        assert!(!scratch.project_chat);
        for refused in [json!({ "title": "Bosun" }), json!({ "role": "lead" }), json!({ "role": true })] {
            assert_eq!(create(refused).unwrap_err().code(), "invalid");
        }

        // A Thread names its main chat, and takes a copy of the context when that is elsewhere.
        let home = SAMPLE_THREAD.replacen('a', "b", 1);
        let context = json!({ "goal": "G", "rules": "", "decisions": [] });
        let opened = create(json!({ "home": home, "title": "加缓存", "context": context })).unwrap();
        assert_eq!((opened.home.as_deref(), opened.title.as_deref()), (Some(home.as_str()), Some("加缓存")));
        assert!(opened.context.is_some());
        for (refused, code) in [
            (json!({ "home": SAMPLE_THREAD }), "invalid"),
            (json!({ "home": "prj_1" }), "invalid"),
            (json!({ "home": home, "role": "project" }), "invalid"),
            (json!({ "context": context }), "invalid"),
            (json!({ "home": home, "context": { "goal": "G" } }), "invalid"),
            (json!({ "home": home, "context": { "goal": "G".repeat(70_000), "rules": "", "decisions": [] } }), "too_large"),
        ] {
            assert_eq!(create(refused).unwrap_err().code(), code);
        }

        // Scratch thread forbids workspace/base/extra keys
        assert_eq!(
            ParsedThreadCreate::parse(&json!({
                "op": "thread_create",
                "thread": SAMPLE_THREAD,
                "nonce": "abc123",
                "project": null,
                "runtime": "claude",
                "workspace": "worktree",
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        // Project + new worktree + base
        let wt = ParsedThreadCreate::parse(&json!({
            "op": "thread_create",
            "thread": SAMPLE_THREAD,
            "nonce": "abc123",
            "project": SAMPLE_PROJECT,
            "runtime": "codex",
            "workspace": "worktree",
            "base": "main",
        }))
        .unwrap();
        assert_eq!(wt.project.as_deref(), Some(SAMPLE_PROJECT));
        assert_eq!(
            wt.workspace,
            WorkspaceSelection::Worktree {
                base: Some("main".to_owned())
            }
        );

        // `base` without `workspace: "worktree"` returns `invalid_base`
        assert_eq!(
            ParsedThreadCreate::parse(&json!({
                "op": "thread_create",
                "thread": SAMPLE_THREAD,
                "nonce": "abc123",
                "project": SAMPLE_PROJECT,
                "runtime": "codex",
                "base": "main",
            }))
            .unwrap_err()
            .code(),
            "invalid_base"
        );

        // Project + attach existing worktree (`wtl_*`)
        let linked = format!("wtl_{}", "b".repeat(26));
        let att = ParsedThreadCreate::parse(&json!({
            "op": "thread_create",
            "thread": SAMPLE_THREAD,
            "nonce": "abc123",
            "project": SAMPLE_PROJECT,
            "runtime": "agy",
            "profile": AGY_NATIVE_PROFILE_ID,
            "mode": "approval_required",
            "workspace": "attach",
            "worktree": linked,
        }))
        .unwrap();
        assert_eq!(
            att.workspace,
            WorkspaceSelection::Attach {
                worktree: linked.clone()
            }
        );
        assert_eq!(att.validate_profile().unwrap(), Some(AGY_NATIVE_PROFILE_ID));

        // Agy starts in `auto_edit` like the others, also when no mode is named.
        for (mode, runs) in [(json!(null), true), (json!("auto_edit"), true), (json!("read_only"), false)] {
            let created = ParsedThreadCreate::parse(&json!({
                "op": "thread_create",
                "thread": SAMPLE_THREAD,
                "nonce": "abc123",
                "project": SAMPLE_PROJECT,
                "runtime": "agy",
                "profile": AGY_NATIVE_PROFILE_ID,
                "mode": mode,
            }))
            .unwrap();
            assert_eq!(created.validate_profile().is_ok(), runs, "{mode}");
            assert!(!runs || created.mode == PermissionMode::AutoEdit);
        }

        // A mode Agy does not offer fails profile admission with `unsupported_setting`
        let bad_agy = ParsedThreadCreate::parse(&json!({
            "op": "thread_create",
            "thread": SAMPLE_THREAD,
            "nonce": "abc123",
            "project": SAMPLE_PROJECT,
            "runtime": "agy",
            "profile": AGY_NATIVE_PROFILE_ID,
            "mode": "read_only",
        }))
        .unwrap();
        assert_eq!(
            bad_agy.validate_profile().unwrap_err().code(),
            "unsupported_setting"
        );

        // Non-V1 runtime rejected with `runtime_unavailable`
        assert_eq!(
            ParsedThreadCreate::parse(&json!({
                "op": "thread_create",
                "thread": SAMPLE_THREAD,
                "nonce": "abc123",
                "project": null,
                "runtime": "other_rt",
            }))
            .unwrap_err()
            .code(),
            "runtime_unavailable"
        );

        // Invalid effort returns `unsupported_setting`
        assert_eq!(
            ParsedThreadCreate::parse(&json!({
                "op": "thread_create",
                "thread": SAMPLE_THREAD,
                "nonce": "abc123",
                "project": null,
                "runtime": "claude",
                "effort": "ultra",
            }))
            .unwrap_err()
            .code(),
            "unsupported_setting"
        );
    }

    // --- 3. ParsedSend ---

    #[test]
    fn send_parses_empty_text_with_attachments_or_refs_and_enforces_not_after() {
        let now = 1_700_000_000_000i64;
        // Empty text allowed with attachment
        let with_att = ParsedSend::parse_at(
            &json!({
                "op": "send",
                "thread": SAMPLE_THREAD,
                "text": "",
                "delivery": "new",
                "attachments": [{
                    "id": "att_1",
                    "name": "shot.png",
                    "mime": "image/png",
                    "size": 1024,
                    "blob": sample_blob_id(0x11),
                    "fileKey": sample_blob_id(0x22),
                }],
                "notAfter": now + 60_000,
            }),
            now,
        )
        .unwrap();
        assert_eq!(with_att.text, "");
        assert_eq!(with_att.attachments.len(), 1);
        assert!(!with_att.is_expired(now));
        assert!(with_att.is_expired(now + 60_000));

        // Empty text allowed with ref
        let with_ref = ParsedSend::parse(&json!({
            "op": "send",
            "thread": SAMPLE_THREAD,
            "text": "",
            "delivery": "queue",
            "refs": [{ "ref": "ref_abc" }],
        }))
        .unwrap();
        assert_eq!(with_ref.refs.len(), 1);

        // Empty text without attachments or refs rejected
        assert_eq!(
            ParsedSend::parse(&json!({
                "op": "send",
                "thread": SAMPLE_THREAD,
                "text": "",
                "delivery": "new",
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        // Steer requires expectedRun
        assert_eq!(
            ParsedSend::parse(&json!({
                "op": "send",
                "thread": SAMPLE_THREAD,
                "text": "focus",
                "delivery": "steer",
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        // Expired `notAfter` -> `expired`
        assert_eq!(
            ParsedSend::parse_at(
                &json!({
                    "op": "send",
                    "thread": SAMPLE_THREAD,
                    "text": "late",
                    "delivery": "new",
                    "notAfter": now,
                }),
                now,
            )
            .unwrap_err()
            .code(),
            "expired"
        );

        // Too far ahead `notAfter` -> `invalid`
        assert_eq!(
            ParsedSend::parse_at(
                &json!({
                    "op": "send",
                    "thread": SAMPLE_THREAD,
                    "text": "far future",
                    "delivery": "new",
                    "notAfter": now + SEND_NOT_AFTER_MAX_TTL_MS + SEND_CLOCK_SKEW_MS + 1,
                }),
                now,
            )
            .unwrap_err()
            .code(),
            "invalid"
        );

        // Oversized image attachment -> `too_large`
        assert_eq!(
            ParsedSend::parse(&json!({
                "op": "send",
                "thread": SAMPLE_THREAD,
                "text": "",
                "delivery": "new",
                "attachments": [{
                    "id": "att_big",
                    "name": "huge.png",
                    "mime": "image/png",
                    "size": MAX_IMAGE_ATTACHMENT_BYTES + 1,
                    "blob": sample_blob_id(0x11),
                    "fileKey": sample_blob_id(0x22),
                }],
            }))
            .unwrap_err()
            .code(),
            "too_large"
        );

        // Malformed blob ID -> `attachment_unavailable`
        assert_eq!(
            ParsedSend::parse(&json!({
                "op": "send",
                "thread": SAMPLE_THREAD,
                "text": "",
                "delivery": "new",
                "attachments": [{
                    "id": "att_bad",
                    "name": "x.txt",
                    "mime": "text/plain",
                    "size": 10,
                    "blob": "not_a_blob",
                    "fileKey": sample_blob_id(0x22),
                }],
            }))
            .unwrap_err()
            .code(),
            "attachment_unavailable"
        );
    }

    // --- 4. Runtime Switch, Fork, Fork Seed Settle, Settings, Interrupt, LimitResume, SessionRestart ---

    #[test]
    fn thread_lifecycle_parsers_validate_exact_schemas() {
        let sw = ParsedThreadRuntimeSwitch::parse(&json!({
            "op": "thread_runtime_switch",
            "thread": SAMPLE_THREAD,
            "expectedRuntimeEpoch": 0,
            "runtime": "agy",
            "profile": AGY_NATIVE_PROFILE_ID,
            "pauseId": "pau_1",
            "model": "gemini-3-pro",
            "effort": "high",
            "fast": false,
        }))
        .unwrap();
        assert_eq!(sw.runtime, RuntimeId::Agy);
        assert_eq!(sw.pause_id.as_deref(), Some("pau_1"));
        assert_eq!(
            sw.validate_profile_and_effort(PermissionMode::ApprovalRequired)
                .unwrap(),
            Some(AGY_NATIVE_PROFILE_ID)
        );
        assert_eq!(
            sw.validate_profile_and_effort(PermissionMode::ReadOnly)
                .unwrap_err()
                .code(),
            "unsupported_target"
        );

        let fork = ParsedThreadFork::parse(&json!({
            "op": "thread_fork",
            "thread": SAMPLE_THREAD,
            "nonce": "nonce_1",
            "sourceThread": SAMPLE_SOURCE_THREAD,
            "item": "msg_1",
            "expectedRuntimeEpoch": 2,
            "method": "context",
            "mode": "approval_required",
            "profile": AGY_NATIVE_PROFILE_ID,
            "workspace": "worktree",
            "base": "HEAD",
        }))
        .unwrap();
        assert_eq!(fork.method, ForkMethod::Context);
        assert_eq!(
            fork.workspace,
            WorkspaceSelection::Worktree {
                base: Some("HEAD".to_owned())
            }
        );
        // `thread_fork` forbids `attach`
        assert_eq!(
            ParsedThreadFork::parse(&json!({
                "op": "thread_fork",
                "thread": SAMPLE_THREAD,
                "nonce": "nonce_1",
                "sourceThread": SAMPLE_SOURCE_THREAD,
                "item": "msg_1",
                "expectedRuntimeEpoch": 0,
                "method": "context",
                "mode": "approval_required",
                "workspace": "attach",
                "worktree": SAMPLE_SOURCE_THREAD,
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        let attempt = format!("fsa_{}", "a".repeat(26));
        let settle = ParsedThreadForkSeedSettle::parse(&json!({
            "op": "thread_fork_seed_settle",
            "thread": SAMPLE_THREAD,
            "item": "msg_1",
            "attempt": attempt,
            "choice": "resend",
        }))
        .unwrap();
        assert_eq!(settle.choice, ForkSeedChoice::Resend);

        let lr_run = ParsedLimitResume::parse(&json!({
            "op": "limit_resume",
            "thread": SAMPLE_THREAD,
            "pauseId": "pau_1",
            "run": "run_1",
            "enabled": true,
            "now": true,
            "origin": "user",
        }))
        .unwrap();
        assert_eq!(lr_run.target, LimitResumeTarget::Run("run_1".to_owned()));
        // `now: true` without `enabled: true` rejected
        assert_eq!(
            ParsedLimitResume::parse(&json!({
                "op": "limit_resume",
                "thread": SAMPLE_THREAD,
                "pauseId": "pau_1",
                "run": "run_1",
                "enabled": false,
                "now": true,
                "origin": "user",
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );
        // `end: true` with `attempt` rejected
        assert_eq!(
            ParsedLimitResume::parse(&json!({
                "op": "limit_resume",
                "thread": SAMPLE_THREAD,
                "pauseId": "pau_1",
                "attempt": SAMPLE_ATTEMPT,
                "enabled": false,
                "end": true,
                "origin": "user",
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        let sr = ParsedSessionRestart::parse(&json!({
            "op": "session_restart",
            "thread": SAMPLE_THREAD,
        }))
        .unwrap();
        assert_eq!(sr.thread, SAMPLE_THREAD);
        assert_eq!(
            ParsedSessionRestart::parse(&json!({
                "op": "session_restart",
                "thread": SAMPLE_THREAD,
                "extra": 1,
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        let intr = ParsedInterrupt::parse(&json!({
            "op": "interrupt",
            "thread": SAMPLE_THREAD,
            "run": "run_1",
            "force": true,
        }))
        .unwrap();
        assert!(intr.force);

        let ts = ParsedThreadSettings::parse(&json!({
            "op": "thread_settings",
            "thread": SAMPLE_THREAD,
            "model": null,
            "effort": "medium",
            "fast": false,
            "expectedRuntime": "claude",
            "expectedRuntimeEpoch": 1,
        }))
        .unwrap();
        assert_eq!(ts.model, Some(None));
        assert_eq!(ts.effort, Some(Some(ModelEffort::Medium)));
        assert_eq!(ts.fast, Some(Some(false)));
    }

    // --- 5. ParsedThreadDelete + Signed Marker + Closed Reply ---

    #[test]
    fn thread_delete_roundtrip_signs_marker_and_builds_closed_replies() {
        let daemon = create_device(DeviceRole::Machine);
        let now = 1_700_000_000_000i64;
        let bundle = create_local_identity_bundle(&daemon, None, now as u64).unwrap();
        let mut list = DeviceList::new(&bundle.account).unwrap();
        for e in &bundle.entries {
            list.append(e).unwrap();
        }
        let desc = ThreadDescriptor::new(&bundle.account, &daemon.device).unwrap();
        let ckpt = list.checkpoint().unwrap();

        let body = json!({
            "op": "thread_delete",
            "thread": desc.thread,
            "expiresAt": now + THREAD_DELETE_DEADLINE_MS,
            "ckpt": ckpt,
        });
        let parsed = ParsedThreadDelete::parse_strict(&body).unwrap();
        parsed.check_deadline(now).unwrap();
        assert_eq!(
            parsed
                .check_deadline(now + THREAD_DELETE_DEADLINE_MS)
                .unwrap_err()
                .code(),
            "expired"
        );

        // Signed relay marker verifies against identity_ext
        let marker = parsed
            .build_signed_marker(
                &list,
                &daemon,
                &desc.nonce,
                ThreadDeletionHead {
                    epoch: 0,
                    seq: 4,
                    hash: sample_blob_id(0x33),
                },
            )
            .unwrap();
        let (verified, digest) = verify_thread_deleted_envelope(&list, &marker).unwrap();
        assert_eq!(verified.thread, desc.thread);
        assert!(is_blob_id(&digest));

        // Exact closed `parseThreadDeleteReply` fields
        let accepted = parsed
            .build_accepted_reply("cmd_del_1", now + 10, Some(&ckpt))
            .unwrap();
        validate_closed_thread_reply(&accepted, Some(&desc.thread), THREAD_DELETE_REJECTIONS)
            .unwrap();
        let keys: HashSet<&str> = accepted
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let expected_keys: HashSet<&str> = CLOSED_ACCEPTED_FIELDS.iter().copied().collect();
        assert_eq!(keys, expected_keys);

        let rejected =
            build_thread_delete_rejected_reply("cmd_del_1", "busy", now + 10, Some(&ckpt)).unwrap();
        validate_closed_thread_reply(&rejected, Some(&desc.thread), THREAD_DELETE_REJECTIONS)
            .unwrap();
        assert!(!rejected.as_object().unwrap().contains_key("thread"));

        // Unknown reason clamps to `internal_error`
        let clamped =
            build_thread_delete_rejected_reply("cmd_del_1", "weird_code", now + 10, None).unwrap();
        assert_eq!(clamped["reason"], "internal_error");

        let indet = build_thread_delete_indeterminate_reply(
            "cmd_del_1",
            Some(&desc.thread),
            now + 10,
            Some(&ckpt),
        )
        .unwrap();
        validate_closed_thread_reply(&indet, Some(&desc.thread), THREAD_DELETE_REJECTIONS).unwrap();
    }

    // --- 6. Subtask Orchestration Parsers & Closed Replies ---

    #[test]
    fn subtask_commands_and_closed_replies_match_protocol_and_result_ts() {
        let cancel = ParsedTaskCancel::parse(&json!({
            "op": "task_cancel",
            "thread": SAMPLE_THREAD,
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "origin": "user",
        }))
        .unwrap();
        assert_eq!(cancel.abandon_target, None);

        // Machine-form task_cancel
        let m_cancel = ParsedTaskCancel::parse_machine(&json!({
            "op": "task_cancel",
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "reason": "user_cancelled",
        }))
        .unwrap();
        assert_eq!(m_cancel.reason.as_deref(), Some("user_cancelled"));
        assert!(!is_client_task_cancellation(&json!({
            "op": "task_cancel",
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
        })));

        // Abandon via canonical wire `task_cancel` + `abandon: { target }`
        let abandon_wire = json!({
            "op": "task_cancel",
            "thread": SAMPLE_THREAD,
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "origin": "user",
            "abandon": { "target": "dev_dead" },
        });
        assert!(is_client_task_cancellation(&abandon_wire));
        let abandon = ParsedTaskAbandon::parse(&abandon_wire).unwrap();
        assert_eq!(abandon.target, "dev_dead");

        // Reopen
        let reopen = ParsedTaskReopen::parse(&json!({
            "op": "task_reopen",
            "thread": SAMPLE_THREAD,
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "chain": "chn_1",
            "origin": "user",
        }))
        .unwrap();
        assert_eq!(reopen.chain, "chn_1");

        // Retry + Reassign with carry
        let action_digest = sample_blob_id(0x55);
        let retry = ParsedTaskRetry::parse(&json!({
            "op": "task_retry",
            "thread": SAMPLE_THREAD,
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "action": action_digest,
            "mode": "auto_edit",
            "origin": "user",
        }))
        .unwrap();
        assert!(!retry.is_reassign());
        assert_eq!(retry.mode, PermissionMode::AutoEdit);

        // `carry` without `to` is rejected
        assert_eq!(
            ParsedTaskRetry::parse(&json!({
                "op": "task_retry",
                "thread": SAMPLE_THREAD,
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "action": action_digest,
                "mode": "approval_required",
                "origin": "user",
                "carry": {
                    "pauseId": "pau_1",
                    "boundary": { "epoch": 0, "seq": 3, "hash": sample_blob_id(0x66) }
                },
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );

        let reassign_wire = json!({
            "op": "task_retry",
            "thread": SAMPLE_THREAD,
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "action": action_digest,
            "mode": "approval_required",
            "origin": "user",
            "to": { "target": "dev_2", "project": SAMPLE_PROJECT, "runtime": "codex" },
            "carry": {
                "pauseId": "pau_1",
                "boundary": { "epoch": 0, "seq": 5, "hash": sample_blob_id(0x77) },
                "excerpt": sample_blob_id(0x88),
            },
        });
        let reassign = ParsedTaskReassign::parse(&reassign_wire).unwrap();
        assert_eq!(reassign.to.runtime, RuntimeId::Codex);
        assert_eq!(reassign.carry.as_ref().unwrap().pause_id, "pau_1");

        // Handoff preview + reply
        let preview_cmd = ParsedTaskHandoffPreview::parse(&json!({
            "op": "task_handoff_preview",
            "thread": SAMPLE_THREAD,
            "task": SAMPLE_TASK,
            "attempt": SAMPLE_ATTEMPT,
            "origin": "user",
        }))
        .unwrap();
        assert_eq!(preview_cmd.task, SAMPLE_TASK);

        let preview = HandoffPreview::build(
            SAMPLE_ATTEMPT,
            "pau_1",
            HandoffBoundary {
                epoch: 0,
                seq: 5,
                hash: sample_blob_id(0x77),
            },
            &[
                HandoffEntry {
                    kind: HandoffEntryKind::Header,
                    content: "summary header".to_owned(),
                },
                HandoffEntry {
                    kind: HandoffEntryKind::Assistant,
                    content: "implemented step 1".to_owned(),
                },
            ],
        )
        .unwrap();
        let ckpt = sample_ckpt("act_aaaaaaaaaaaaaaaaaaaaaaaaaa");
        let preview_reply =
            build_handoff_preview_accepted_reply("cmd_hp_1", &preview, 1000, Some(&ckpt)).unwrap();
        assert_eq!(preview_reply["outcome"], "accepted");
        assert_eq!(preview_reply["disposition"], "applied");
        assert_eq!(preview_reply["handoff"]["entries"], 2);
        assert_eq!(preview_reply["handoff"]["excerpt"], preview.excerpt);

        // Task ack (structured JSON inline + terminal destroyed)
        let ack = ParsedTaskAck::parse(
            &json!({
                "op": "task_ack",
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "state": "done",
                "resultFormat": "json",
                "result": { "ok": true, "files": 2 },
                "followupsClosed": true,
                "destroyed": true,
            }),
            true,
            true,
        )
        .unwrap();
        assert!(ack.followups_closed);
        assert!(ack.destroyed);
        assert_eq!(ack.result_json.unwrap()["ok"], true);

        // Closed task replies match `parseTaskCommandReply` + `TASK_RETRY_REJECTIONS`
        let ok_reply =
            build_task_command_accepted_reply("cmd_t1", SAMPLE_THREAD, 1234, Some(&ckpt)).unwrap();
        validate_closed_thread_reply(&ok_reply, Some(SAMPLE_THREAD), TASK_COMMAND_REJECTIONS)
            .unwrap();

        let retry_rej = build_task_command_rejected_reply(
            "cmd_t2",
            "bind_mismatch",
            true,
            1235,
            Some(&ckpt),
        )
        .unwrap();
        validate_closed_thread_reply(&retry_rej, Some(SAMPLE_THREAD), TASK_RETRY_REJECTIONS)
            .unwrap();
        assert_eq!(retry_rej["reason"], "bind_mismatch");
        // Non-retry task command clamps `bind_mismatch` to `internal_error`
        let cancel_clamped =
            build_task_command_rejected_reply("cmd_t3", "bind_mismatch", false, 1236, None)
                .unwrap();
        assert_eq!(cancel_clamped["reason"], "internal_error");
    }

    // --- 7. RecordBody Builders ---

    #[test]
    fn record_builders_match_client_record_projection_schemas() {
        let now = 1_700_000_100_000i64;

        // 1) Thread genesis record for `agy` includes `profile: { id: "agy_native_default", runtimeEpoch: 0 }`
        let genesis = build_thread_genesis_record(&ThreadGenesisInput {
            writer: "dev_writer".to_owned(),
            machine: "dev_writer".to_owned(),
            runtime: RuntimeId::Agy,
            mode: PermissionMode::ApprovalRequired,
            project: Some((SAMPLE_PROJECT.to_owned(), Some("/work/repo".to_owned()))),
            profile: Some(AGY_NATIVE_PROFILE_ID.to_owned()),
            model: Some("gemini-3-pro".to_owned()),
            effort: Some(ModelEffort::High),
            fast: Some(false),
            workspace: Some(WorkspaceSelection::Worktree {
                base: Some("main".to_owned()),
            }),
            title: Some("Agy session".to_owned()),
            forked_from: None,
            parent: None,
            created_at: now,
        });
        assert_eq!(genesis.item, "itm_thread");
        assert_eq!(genesis.kind, "thread");
        assert_eq!(genesis.status, "completed");
        assert_eq!(genesis.data["runtime"], "agy");
        assert_eq!(genesis.data["runtimeEpoch"], 0);
        assert_eq!(
            genesis.data["profile"],
            json!({ "id": "agy_native_default", "runtimeEpoch": 0 })
        );
        assert_eq!(genesis.data["project"]["id"], SAMPLE_PROJECT);
        assert_eq!(genesis.data["writer"], "dev_writer");
        assert_eq!(genesis.data["machine"], "dev_writer");
        assert_eq!(genesis.data["createdAt"], now);

        // 2) Runtime switch from `agy` -> `claude` bumps `runtimeEpoch` and removes `profile`
        let switched = build_runtime_switch_record(
            &genesis,
            &RuntimeSwitchRecordInput {
                runtime: RuntimeId::Claude,
                new_runtime_epoch: 1,
                mode: PermissionMode::ApprovalRequired,
                profile: None,
                model: Some("claude-sonnet-4-6".to_owned()),
                effort: Some(ModelEffort::Medium),
                fast: true,
                ts: now + 500,
            },
        )
        .unwrap();
        assert_eq!(switched.data["runtime"], "claude");
        assert_eq!(switched.data["runtimeEpoch"], 1);
        assert!(switched.data.get("profile").is_none());
        let handoff_notice =
            build_runtime_handoff_notice(SAMPLE_THREAD, 1, "context", "same", now + 600).unwrap();
        assert_eq!(handoff_notice.kind, "notice");
        assert_eq!(handoff_notice.data["code"], "runtime_handoff");
        assert_eq!(handoff_notice.data["level"], "info");

        // 3) Run record with usage_limit failure
        let limit_win = LimitWindow {
            kind: LimitWindowKindWire::FiveHour,
            minutes: Some(300),
            bucket: Some("five_hour".to_owned()),
            slot: None,
        };
        let run_rec = build_run_record(&RunRecordInput {
            run_id: "run_1".to_owned(),
            status: "failed".to_owned(),
            ts: now + 1000,
            trigger: Some("user".to_owned()),
            started_at: Some(now + 900),
            ended_at: Some(now + 1000),
            failure: Some(RunFailure::usage_limit(
                true,
                "Rate limited",
                limit_win.clone(),
                "acct_1",
                Some(now + 3_600_000),
            )),
        })
        .unwrap();
        assert_eq!(run_rec.kind, "run");
        assert_eq!(run_rec.data["failure"]["class"], "usage_limit");
        assert_eq!(run_rec.data["failure"]["window"]["kind"], "five_hour");

        // 4) Limit record + invariant check
        let limit_rec = build_limit_record(&LimitRecordInput {
            run: "run_1".to_owned(),
            ts: now + 1000,
            status: LimitStatus::Waiting,
            state: LimitState {
                pause_id: "pau_1".to_owned(),
                account: "acct_1".to_owned(),
                window: limit_win.clone(),
                reset_at: Some(now + 3_600_000),
                auto_resume: true,
                resume_at: Some(now + 3_600_000 + 15_000),
                postponed: 0,
                attempt: None,
                dispatch: None,
                no_carry: None,
            },
        })
        .unwrap();
        assert_eq!(limit_rec.item, LIMIT_ITEM);
        assert_eq!(limit_rec.kind, "limit");
        assert_eq!(limit_rec.status, "waiting");

        // Invalid limit (`autoResume: true` with `resumeAt: null`) rejected
        assert!(build_limit_record(&LimitRecordInput {
            run: "run_1".to_owned(),
            ts: now + 1000,
            status: LimitStatus::Waiting,
            state: LimitState {
                pause_id: "pau_1".to_owned(),
                account: "acct_1".to_owned(),
                window: limit_win,
                reset_at: Some(now + 3_600_000),
                auto_resume: true,
                resume_at: None,
                postponed: 0,
                attempt: None,
                dispatch: None,
                no_carry: None,
            },
        })
        .is_err());

        // 5) Assistant message, tool call, tool result
        let asst = build_assistant_message_record(&AssistantMessageRecordInput {
            item: "asst_1".to_owned(),
            run: Some("run_1".to_owned()),
            ts: now + 200,
            status: "completed".to_owned(),
            text: "Done!".to_owned(),
            phase: Some("final".to_owned()),
            attachments: Vec::new(),
            refs: Vec::new(),
        })
        .unwrap();
        assert_eq!(asst.kind, "assistant_message");
        assert_eq!(asst.data["text"], "Done!");

        let tc = build_tool_call_record(&ToolCallRecordInput {
            item: "tc_1".to_owned(),
            run: Some("run_1".to_owned()),
            ts: now + 100,
            status: "running".to_owned(),
            server: "builtin".to_owned(),
            name: "Read".to_owned(),
            input: json!({ "file_path": "README.md" }),
            summary: None,
        })
        .unwrap();
        assert_eq!(tc.kind, "tool_call");
        assert_eq!(tc.status, "running");

        let tr = build_tool_result_record(&ToolResultRecordInput {
            item: "tc_1".to_owned(),
            run: Some("run_1".to_owned()),
            ts: now + 150,
            ok: true,
            interrupted: false,
            server: "builtin".to_owned(),
            name: "Read".to_owned(),
            input: Some(json!({ "file_path": "README.md" })),
            output: Some(json!("hello world")),
            error: None,
            duration_ms: Some(50),
            attachments: Vec::new(),
        })
        .unwrap();
        assert_eq!(tr.kind, "tool_call");
        assert_eq!(tr.item, "tc_1");
        assert_eq!(tr.status, "completed");
        assert_eq!(tr.data["durationMs"], 50);

        // 6) Task card record for TaskBoard & OrchestrationMap
        let task_card = build_task_card_record(&TaskCardInput {
            task: SAMPLE_TASK.to_owned(),
            attempt: SAMPLE_ATTEMPT.to_owned(),
            state: TaskProjectionState::Running,
            since: now + 300,
            parent_run: Some("run_1".to_owned()),
            child_thread: Some(SAMPLE_SOURCE_THREAD.to_owned()),
            target_machine: "dev_worker".to_owned(),
            target_runtime: RuntimeId::Codex,
            target_project: SAMPLE_PROJECT.to_owned(),
            title: "Run unit test suite".to_owned(),
            isolation: Some(TaskIsolation::Worktree),
            queue: None,
            profile: None,
            breaker: Some(TaskBreakerInfo {
                chain: "chn_1".to_owned(),
                failed_starts: 0,
                state: "closed".to_owned(),
            }),
            lifecycle: Some(TaskLifecycleInfo {
                attempt_state: TaskProjectionState::Running,
                settled: false,
                ended: false,
                destroyed: false,
            }),
            last_heartbeat: Some(now + 350),
            depends_on: vec!["tsk_00".to_owned()],
            blocked_by: Vec::new(),
            supersedes: None,
            run: Some("run_child_1".to_owned()),
            reason: None,
            pending: None,
            limit: None,
            result: None,
            failure: None,
            context_sent: Some(TaskContextSent {
                text: "Run unit test suite".to_owned(),
                refs: Vec::new(),
                attachments: Vec::new(),
                parent_history: false,
                unsent: None,
            }),
            retry: None,
            reassign: None,
            retirement: None,
            give_up: None,
            abandoned: None,
        })
        .unwrap();
        assert_eq!(task_card.kind, "task");
        assert_eq!(task_card.item, SAMPLE_TASK);
        assert_eq!(task_card.status, "waiting");
        assert_eq!(task_card.data["state"], "running");
        assert_eq!(task_card.data["target"]["runtime"], "codex");
        assert_eq!(task_card.data["dependsOn"], json!(["tsk_00"]));
        assert_eq!(task_card.data["contextSent"]["parentHistory"], false);

        // 7) Artifact record (active site + deleted tombstone)
        let site_art = build_artifact_record(&ArtifactRecordInput::Active(ActiveArtifactInput {
            artifact: "art_site01".to_owned(),
            version: 1,
            title: "Preview App".to_owned(),
            artifact_kind: ArtifactKind::Site,
            entry: Some("index.html".to_owned()),
            files: Some(12),
            bytes: 4096,
            sha256: sample_blob_id(0x01),
            blob: sample_blob_id(0x02),
            file_key: sample_blob_id(0x03),
            storage_id: None,
            replies: true,
            website: None,
            updated_at: now + 400,
            run: Some("run_1".to_owned()),
        }))
        .unwrap();
        assert_eq!(site_art.kind, "artifact");
        assert_eq!(site_art.status, "completed");
        assert_eq!(site_art.data["entry"], "index.html");
        assert_eq!(site_art.data["files"], 12);
    }

    // --- 8. ArtifactStore + artifact_reply / artifact_delete ---

    #[test]
    fn artifact_store_persists_handles_replies_and_deletes() {
        let tmp = tempfile::tempdir().unwrap();
        let store_path = tmp.path().join("artifacts.json");
        let now = 1_700_000_200_000i64;

        let store = ArtifactStore::open(&store_path).unwrap();
        let (published, pub_rec) = store
            .publish(
                ArtifactPublishInput {
                    thread: SAMPLE_THREAD.to_owned(),
                    artifact: None,
                    title: "Interactive \"Chart\"".to_owned(),
                    artifact_kind: ArtifactKind::Html,
                    entry: None,
                    files: None,
                    bytes: 512,
                    sha256: sample_blob_id(0xa1),
                    blob: sample_blob_id(0xa2),
                    file_key: sample_blob_id(0xa3),
                    storage_id: None,
                    replies: true,
                    website: None,
                    run: Some("run_1".to_owned()),
                },
                now,
            )
            .unwrap();
        assert_eq!(published.version, 1);
        assert_eq!(pub_rec.data["state"], "active");

        // Parse and handle `artifact_reply` with backticks inside text
        let reply_cmd = ParsedArtifactReply::parse(&json!({
            "op": "artifact_reply",
            "thread": SAMPLE_THREAD,
            "artifact": published.artifact,
            "version": 1,
            "text": "User picked ```option A```",
            "data": { "selected": "A" },
            "origin": "user",
        }))
        .unwrap();
        let outcome = store
            .handle_reply(&reply_cmd, "dev_client", "msg_art_1", SendDelivery::New, now + 10)
            .unwrap();
        // Provenance banner + dynamic 4-backtick fence escaping ```
        assert!(outcome.prompt.starts_with("[artifact reply] Sent from your published artifact"));
        assert!(outcome.prompt.contains("````text\nUser picked ```option A```\n````"));
        assert!(outcome.prompt.contains("```json\n"));
        assert_eq!(outcome.via.artifact, published.artifact);
        assert_eq!(
            outcome.user_message_record.data["via"],
            json!({ "kind": "artifact", "artifact": published.artifact, "version": 1 })
        );

        // Reload from disk and verify persistence
        let reloaded = ArtifactStore::open(&store_path).unwrap();
        assert_eq!(
            reloaded
                .replies_for(SAMPLE_THREAD, &published.artifact)
                .len(),
            1
        );

        // Delete artifact -> tombstone & idempotent second delete
        let del_cmd = ParsedArtifactDelete::parse(&json!({
            "op": "artifact_delete",
            "thread": SAMPLE_THREAD,
            "artifact": published.artifact,
            "origin": "user",
        }))
        .unwrap();
        let del1 = reloaded
            .handle_delete(&del_cmd, Some("dev_client"), now + 20)
            .unwrap();
        assert!(!del1.already_deleted);
        assert_eq!(del1.tombstone_record.status, "cancelled");
        assert_eq!(del1.tombstone_record.data["state"], "deleted");
        assert!(del1.tombstone_record.data.get("blob").is_none());

        let del2 = reloaded
            .handle_delete(&del_cmd, Some("dev_client"), now + 30)
            .unwrap();
        assert!(del2.already_deleted);

        // Replying after delete returns `artifact_deleted`
        assert_eq!(
            reloaded
                .handle_reply(&reply_cmd, "dev_client", "msg_art_2", SendDelivery::New, now + 40)
                .unwrap_err()
                .code(),
            "artifact_deleted"
        );
    }

    // --- 9. materialize_attachments (BSB0 multi-chunk + direct XChaCha20-Poly1305) ---

    #[test]
    fn materialize_attachments_decrypts_bsb0_and_direct_xchacha_blobs() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let now_fn: Arc<dyn Fn() -> i64 + Send + Sync> = Arc::new(|| 1_700_000_000_000);
        let blob_store = LocalEncryptedBlobStore::new(home, now_fn).unwrap();

        // 1) Multi-chunk BSB0 blob (> 64 KiB)
        let large_plain: Vec<u8> = (0..(BLOB_CHUNK_BYTES + 1234))
            .map(|i| (i % 251) as u8)
            .collect();
        let (mut bsb_ref, bsb_ct) = seal_blob(&large_plain).unwrap();
        bsb_ref.id = Some("att_large".to_owned());
        bsb_ref.name = Some("report.txt".to_owned());
        bsb_ref.mime = Some("text/plain".to_owned());
        match blob_store.reserve(&bsb_ref.blob, bsb_ct.len()).unwrap() {
            BlobReservation::Ticket { ticket, .. } => {
                blob_store.put_ciphertext(&bsb_ref.blob, &ticket, &bsb_ct).unwrap();
            }
            BlobReservation::Exists => {}
        }

        // 2) Direct XChaCha20-Poly1305 blob (explicit 32-byte key + 24-byte nonce)
        let img_plain = b"\x89PNG\r\n\x1a\nfake-png-bytes";
        let direct_key = random_bytes::<32>();
        let direct_nonce = random_bytes::<24>();
        let direct_ct = xchacha20poly1305_seal(&direct_key, &direct_nonce, img_plain, b"").unwrap();
        let direct_blob_id = b64u(&sha256_parts(&[&direct_ct]));
        match blob_store.reserve(&direct_blob_id, direct_ct.len()).unwrap() {
            BlobReservation::Ticket { ticket, .. } => {
                blob_store
                    .put_ciphertext(&direct_blob_id, &ticket, &direct_ct)
                    .unwrap();
            }
            BlobReservation::Exists => {}
        }
        let direct_ref = BlobReference {
            blob: direct_blob_id,
            file_key: b64u(&direct_key),
            size: img_plain.len() as u64,
            nonce: Some(b64u(&direct_nonce)),
            storage_id: None,
            id: Some("att_img".to_owned()),
            name: Some("../../evil.png".to_owned()),
            mime: Some("image/png".to_owned()),
        };

        let spooled =
            materialize_attachments(home, SAMPLE_THREAD, &[bsb_ref, direct_ref], &blob_store)
                .unwrap();
        assert_eq!(spooled.dir, home.join("attachments").join(SAMPLE_THREAD));
        assert_eq!(spooled.entries.len(), 2);
        assert_eq!(spooled.files.len(), 1);
        assert_eq!(spooled.images.len(), 1);
        assert_eq!(fs::read(&spooled.files[0].path).unwrap(), large_plain);
        assert_eq!(fs::read(&spooled.images[0].path).unwrap(), img_plain);
        assert!(spooled.images[0].path.ends_with("attachment-2.png"));

        // Verify file permissions are 0o600
        let mode = fs::metadata(&spooled.images[0].path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);

        // Cleanup deletes materialized files
        spooled.cleanup();
        assert!(!spooled.files[0].path.exists());
        assert!(!spooled.images[0].path.exists());

        // Missing blob returns `attachment_unavailable`
        let missing_ref = BlobReference {
            blob: sample_blob_id(0xee),
            file_key: sample_blob_id(0xff),
            size: 10,
            nonce: None,
            storage_id: None,
            id: None,
            name: None,
            mime: None,
        };
        assert_eq!(
            materialize_attachments(home, SAMPLE_THREAD, &[missing_ref], &blob_store)
                .unwrap_err()
                .code(),
            "attachment_unavailable"
        );

        // Path traversal thread id rejected
        assert_eq!(
            materialize_attachments(home, "../escape", &[], &blob_store)
                .unwrap_err()
                .code(),
            "invalid"
        );
    }

    // --- 10. Artifact Reply Limits, RetryAction Digests, Handoff Framing, Edge Cases ---

    #[test]
    fn artifact_reply_enforces_depth_pretty_and_wire_size_limits() {
        // Nesting depth 32 passes, depth 33 fails with `invalid`
        let mut ok_nested = json!(1);
        for _ in 0..32 {
            ok_nested = json!([ok_nested]);
        }
        assert!(check_artifact_reply_payload(None, Some(&ok_nested)).is_ok());

        let too_deep = json!([ok_nested]);
        assert_eq!(
            check_artifact_reply_payload(None, Some(&too_deep))
                .unwrap_err()
                .code(),
            "invalid"
        );

        // Blank text + null data fails with `invalid`
        assert_eq!(
            check_artifact_reply_payload(Some("   "), Some(&Value::Null))
                .unwrap_err()
                .code(),
            "invalid"
        );

        // Wire payload > 64 KiB fails with `too_large`
        let big_text = "x".repeat(MAX_ARTIFACT_REPLY_BYTES + 1);
        assert_eq!(
            check_artifact_reply_payload(Some(&big_text), None)
                .unwrap_err()
                .code(),
            "too_large"
        );

        // Compact < 64 KiB but pretty-printed > 256 KiB (deep array of many 1-digit ints) fails `too_large`
        let mut inner: Vec<Value> = (0..5_000).map(|_| json!(1)).collect();
        let mut deep = Value::Array(std::mem::take(&mut inner));
        for _ in 0..29 {
            deep = json!([deep]);
        }
        assert!(canonicalize_value(&deep).unwrap().len() < MAX_ARTIFACT_REPLY_BYTES);
        assert_eq!(
            check_artifact_reply_payload(None, Some(&deep))
                .unwrap_err()
                .code(),
            "too_large"
        );

        // Invalid artifact record shapes rejected
        assert_eq!(
            build_artifact_record(&ArtifactRecordInput::Active(ActiveArtifactInput {
                artifact: "art_md1".to_owned(),
                version: 1,
                title: "Notes".to_owned(),
                artifact_kind: ArtifactKind::Markdown,
                entry: None,
                files: None,
                bytes: 100,
                sha256: sample_blob_id(1),
                blob: sample_blob_id(2),
                file_key: sample_blob_id(3),
                storage_id: None,
                replies: true, // forbidden for markdown!
                website: None,
                updated_at: 100,
                run: None,
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );
        assert_eq!(
            build_artifact_record(&ArtifactRecordInput::Active(ActiveArtifactInput {
                artifact: "art_site_bad".to_owned(),
                version: 1,
                title: "Bad Site".to_owned(),
                artifact_kind: ArtifactKind::Site,
                entry: Some("../escape.html".to_owned()),
                files: Some(1),
                bytes: 100,
                sha256: sample_blob_id(1),
                blob: sample_blob_id(2),
                file_key: sample_blob_id(3),
                storage_id: None,
                replies: false,
                website: None,
                updated_at: 100,
                run: None,
            }))
            .unwrap_err()
            .code(),
            "invalid"
        );
    }

    #[test]
    fn retry_action_digests_handoff_framing_and_task_card_variants() {
        let v1 = AnyRetryAction::V1(RetryAction {
            v: 1,
            orchestration_version: 1,
            thread: SAMPLE_THREAD.to_owned(),
            task: SAMPLE_TASK.to_owned(),
            from: SAMPLE_ATTEMPT.to_owned(),
            target: "dev_worker".to_owned(),
            project: SAMPLE_PROJECT.to_owned(),
            runtime: "codex".to_owned(),
            model: "gpt-5".to_owned(),
            model_source: "sent".to_owned(),
            workspace: "shared".to_owned(),
            base: None,
            returns: None,
            text: sample_blob_id(0x99),
            attachments: Vec::new(),
            refs: Vec::new(),
            dependencies: Vec::new(),
            peers: Vec::new(),
            include_results: false,
        });
        let d1 = v1.digest().unwrap();
        assert!(is_sha256_digest(&d1));

        let v2 = AnyRetryAction::V2(RetryActionV2 {
            v: 2,
            orchestration_version: 2,
            thread: SAMPLE_THREAD.to_owned(),
            task: SAMPLE_TASK.to_owned(),
            from: SAMPLE_ATTEMPT.to_owned(),
            target: "dev_worker".to_owned(),
            project: SAMPLE_PROJECT.to_owned(),
            runtime: "agy".to_owned(),
            model: "gemini-3-pro".to_owned(),
            model_source: "default".to_owned(),
            workspace: "shared".to_owned(),
            base: None,
            returns: None,
            text: sample_blob_id(0x99),
            attachments: Vec::new(),
            refs: Vec::new(),
            dependencies: Vec::new(),
            peers: Vec::new(),
            include_results: false,
            profile: AGY_NATIVE_PROFILE_ID.to_owned(),
        });
        let d2 = v2.digest().unwrap();
        assert!(is_sha256_digest(&d2));
        assert_ne!(d1, d2);

        // Handoff framing rejects malformed header/count
        assert!(parse_handoff_text("").is_err());
        assert!(
            parse_handoff_text("[[bosun-handoff v1 entry=0 kind=user bytes=2]]\nhi\n").is_err()
        );
        assert!(
            parse_handoff_text("[[bosun-handoff v1 entry=0 kind=header bytes=5]]\nhi\n").is_err()
        );

        // Unified `parse_task_client_command` dispatches all 4 ops
        assert!(matches!(
            parse_task_client_command(&json!({
                "op": "task_cancel",
                "thread": SAMPLE_THREAD,
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "origin": "user",
            }))
            .unwrap(),
            ParsedTaskClientCommand::Cancel(_)
        ));
        assert!(matches!(
            parse_task_client_command(&json!({
                "op": "task_reopen",
                "thread": SAMPLE_THREAD,
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "chain": "chn_1",
                "origin": "user",
            }))
            .unwrap(),
            ParsedTaskClientCommand::Reopen(_)
        ));
        assert!(matches!(
            parse_task_client_command(&json!({
                "op": "task_retry",
                "thread": SAMPLE_THREAD,
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "action": d1,
                "mode": "approval_required",
                "origin": "user",
            }))
            .unwrap(),
            ParsedTaskClientCommand::Retry(_)
        ));
        assert!(matches!(
            parse_task_client_command(&json!({
                "op": "task_handoff_preview",
                "thread": SAMPLE_THREAD,
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "origin": "user",
            }))
            .unwrap(),
            ParsedTaskClientCommand::HandoffPreview(_)
        ));

        // Queued task card omits childThread and uses status "pending"
        let queued_card = build_task_card_record(&TaskCardInput {
            task: SAMPLE_TASK.to_owned(),
            attempt: SAMPLE_ATTEMPT.to_owned(),
            state: TaskProjectionState::Queued,
            since: 1000,
            parent_run: None,
            child_thread: Some(SAMPLE_SOURCE_THREAD.to_owned()),
            target_machine: "dev_worker".to_owned(),
            target_runtime: RuntimeId::Agy,
            target_project: SAMPLE_PROJECT.to_owned(),
            title: "Queued agy task".to_owned(),
            isolation: Some(TaskIsolation::Shared),
            queue: Some(TaskQueueInfo {
                reason: "fan_out".to_owned(),
                position: 1,
                limit: 4,
            }),
            profile: Some(AGY_NATIVE_PROFILE_ID.to_owned()),
            breaker: None,
            lifecycle: None,
            last_heartbeat: None,
            depends_on: Vec::new(),
            blocked_by: Vec::new(),
            supersedes: None,
            run: None,
            reason: None,
            pending: None,
            limit: None,
            result: None,
            failure: None,
            context_sent: None,
            retry: None,
            reassign: None,
            retirement: None,
            give_up: None,
            abandoned: None,
        })
        .unwrap();
        assert_eq!(queued_card.status, "pending");
        assert!(queued_card.data.get("childThread").is_none());
        assert_eq!(queued_card.data["profile"], AGY_NATIVE_PROFILE_ID);

        // Task ack edge cases
        let waiting_ack = ParsedTaskAck::parse(
            &json!({
                "op": "task_ack",
                "task": SAMPLE_TASK,
                "attempt": SAMPLE_ATTEMPT,
                "state": "waiting_approval",
                "run": "run_child",
                "pending": { "approval": "req_1" },
            }),
            true,
            false,
        )
        .unwrap();
        assert_eq!(
            waiting_ack.pending,
            Some(TaskAckPending::Approval("req_1".to_owned()))
        );
        // Mismatched pending key rejected
        assert_eq!(
            ParsedTaskAck::parse(
                &json!({
                    "op": "task_ack",
                    "task": SAMPLE_TASK,
                    "attempt": SAMPLE_ATTEMPT,
                    "state": "waiting_approval",
                    "pending": { "question": "q_1" },
                }),
                true,
                false,
            )
            .unwrap_err()
            .code(),
            "invalid"
        );

        // General command_result helpers
        let ckpt = sample_ckpt("act_aaaaaaaaaaaaaaaaaaaaaaaaaa");
        let acc = build_command_result_accepted(
            "cmd_1",
            "dispatched",
            Some(SAMPLE_THREAD),
            Some("msg_1"),
            Some("run_1"),
            100,
            Some(&ckpt),
        )
        .unwrap();
        assert_eq!(acc["disposition"], "dispatched");
        assert_eq!(acc["item"], "msg_1");
        let rej = build_command_result_rejected("cmd_1", "busy", 101, Some(&ckpt)).unwrap();
        assert_eq!(rej["outcome"], "rejected");
        assert_eq!(rej["reason"], "busy");
        let hp_rej =
            build_handoff_preview_rejected_reply("cmd_hp", "not_limited", 102, Some(&ckpt))
                .unwrap();
        assert!(hp_rej.get("handoff").is_none());
        let task_indet = build_task_command_indeterminate_reply(
            "cmd_ti",
            Some(SAMPLE_THREAD),
            103,
            Some(&ckpt),
        )
        .unwrap();
        validate_closed_thread_reply(&task_indet, Some(SAMPLE_THREAD), TASK_COMMAND_REJECTIONS)
            .unwrap();
    }
}
