//! Explicit, scoped, revocable browser sharing & operation enforcement (P1 #8).
//!
//! Security invariants:
//! - User explicitly creates a share session naming target thread/machine, exact allowed origin,
//!   allowed tab ID, `read_only` vs `operate` scope, and bounded TTL expiry.
//! - Operations are strictly confined to a user-attached, tab-bound `BrowserTabAdapter` (never raw
//!   HTTP requests to page URLs and never a direct network fallback). If no authenticated tab bridge
//!   is attached, execution fails closed with `BrowserShareError::BridgeUnavailable`.
//! - Authenticated owner (`account_id`, `owner_device_id`), session validity, tab ID, live tab
//!   origin/path, scope, and revocation are enforced at action time (both before and after adapter
//!   execution).
//! - Credential, cookie, storage, personal browser profile, password, and payment actions are
//!   categorically blocked, and sensitive headers/tokens are scrubbed from any returned payload.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex};
use thiserror::Error;

use crate::crypto::{base32_encode, random_bytes};

/// Maximum single browser share session TTL (4 hours).
pub const MAX_BROWSER_SHARE_TTL_MS: i64 = 4 * 3_600 * 1_000;
/// Bounded maximum text output bytes returned from an attached tab adapter (64 KiB).
const MAX_TAB_OUTPUT_BYTES: usize = 64 * 1024;

#[derive(Debug, Error)]
pub enum BrowserShareError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid browser share request: {0}")]
    InvalidInput(String),
    #[error("browser share session not found: {0}")]
    NotFound(String),
    #[error("browser tab bridge unavailable: {0}")]
    BridgeUnavailable(String),
    #[error("browser tab execution failed: {0}")]
    ExecutionFailed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserShareScope {
    ReadOnly,
    Operate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserActionKind {
    // Read-only actions
    InspectDom,
    ReadText,
    Screenshot,
    ReadConsole,
    // Interactive actions (require `Operate` scope within allowed tab + origin)
    Click,
    TypeText,
    SubmitForm,
    Navigate,
    // Categorically forbidden sensitive / credential / profile actions
    ReadCookies,
    ReadStorage,
    AccessProfile,
    PasswordInput,
    PaymentSubmit,
}

impl BrowserActionKind {
    pub const fn is_read_only(self) -> bool {
        matches!(
            self,
            Self::InspectDom | Self::ReadText | Self::Screenshot | Self::ReadConsole
        )
    }

    pub const fn is_forbidden_sensitive(self) -> bool {
        matches!(
            self,
            Self::ReadCookies
                | Self::ReadStorage
                | Self::AccessProfile
                | Self::PasswordInput
                | Self::PaymentSubmit
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAuditEntry {
    pub at_ms: i64,
    pub action: BrowserActionKind,
    pub tab_id: String,
    pub url: String,
    pub allowed: bool,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserShareSession {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub owner_device_id: String,
    pub target_machine_id: String,
    pub label: String,
    pub scope: BrowserShareScope,
    pub allowed_origin: String,
    pub allowed_tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_path_prefix: Option<String>,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke_reason: Option<String>,
    pub created_at_ms: i64,
    #[serde(default)]
    pub audit_log: Vec<BrowserAuditEntry>,
}

impl BrowserShareSession {
    pub fn is_active(&self, now_ms: i64) -> bool {
        self.revoked_at_ms.is_none() && now_ms < self.expires_at_ms
    }
}

#[derive(Debug, Clone)]
pub struct CreateBrowserShareRequest {
    pub account_id: String,
    pub thread_id: String,
    pub owner_device_id: String,
    pub target_machine_id: String,
    pub label: String,
    pub scope: BrowserShareScope,
    pub allowed_origin: String,
    pub allowed_tab_id: String,
    pub allowed_path_prefix: Option<String>,
    pub ttl_ms: i64,
    pub now_ms: i64,
}

#[derive(Debug, Clone)]
pub struct BrowserActionRequest<'a> {
    pub session_id: &'a str,
    pub tab_id: &'a str,
    pub target_url: &'a str,
    pub action: BrowserActionKind,
    pub selector_hint: Option<&'a str>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum BrowserActionDecision {
    Allowed {
        session_id: String,
        scope: BrowserShareScope,
    },
    Denied {
        code: String,
        reason: String,
        requires_reapproval: bool,
    },
}

#[derive(Debug, Clone)]
pub struct BrowserExecuteRequest<'a> {
    pub account_id: &'a str,
    pub actor_device_id: &'a str,
    pub session_id: &'a str,
    pub tab_id: &'a str,
    pub target_url: &'a str,
    pub action: BrowserActionKind,
    pub selector_hint: Option<&'a str>,
    pub input_text: Option<&'a str>,
    pub now_ms: i64,
}

/// Live authenticated attachment metadata for a user-selected browser tab bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabAttachment {
    pub bridge_id: String,
    pub owner_account_id: String,
    pub owner_device_id: String,
    pub tab_id: String,
    pub current_url: String,
    pub current_origin: String,
}

/// Pre-verified action context handed to an attached `BrowserTabAdapter` ONLY AFTER
/// owner, session, tab, live origin/path, scope, and revocation checks succeed.
#[derive(Debug, Clone)]
pub struct VerifiedTabActionContext {
    pub session_id: String,
    pub account_id: String,
    pub owner_device_id: String,
    pub target_machine_id: String,
    pub tab_id: String,
    pub scope: BrowserShareScope,
    pub target_url: String,
    pub action: BrowserActionKind,
    pub selector_hint: Option<String>,
    pub input_text: Option<String>,
}

/// Output produced by an attached tab-bound browser bridge adapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabAdapterOutput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_title: Option<String>,
    pub current_url: String,
    pub output_text: String,
    pub mutated: bool,
}

/// User-attached, tab-bound browser bridge adapter.
///
/// Production `bosund` ships with NO direct HTTP fallback and NO test adapter attached.
/// Until an authenticated local browser tab bridge attaches a specific user-selected tab,
/// `BrowserShareStore::execute_authorized_action` fails closed with `BridgeUnavailable`.
pub trait BrowserTabAdapter: Send + Sync {
    /// Inspects live authenticated binding metadata for `tab_id` if currently attached.
    fn inspect_attached_tab(
        &self,
        account_id: &str,
        tab_id: &str,
    ) -> Option<BrowserTabAttachment>;

    /// The tabs of this account that are attached now.
    fn attached_tabs(&self, account_id: &str) -> Vec<BrowserTabAttachment>;

    /// Executes a verified tab action against the attached browser tab bridge.
    /// Implementations MUST NOT issue raw HTTP requests to target page URLs.
    fn execute_tab_action(
        &self,
        ctx: &VerifiedTabActionContext,
    ) -> Result<TabAdapterOutput, BrowserShareError>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum BrowserExecuteResult {
    Executed {
        session_id: String,
        bridge_id: String,
        scope: BrowserShareScope,
        action: BrowserActionKind,
        tab_id: String,
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_title: Option<String>,
        mutated: bool,
        redacted_output: String,
        redacted_secrets: bool,
    },
    Denied {
        code: String,
        reason: String,
        requires_reapproval: bool,
    },
}

fn truncate_utf8_cap(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_owned()
}

/// Extracts canonical `scheme://host[:port]` origin from an HTTP(S) URL.
pub fn parse_http_origin(raw_url: &str) -> Result<(String, String), BrowserShareError> {
    let trimmed = raw_url.trim();
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else {
        return Err(BrowserShareError::InvalidInput(format!(
            "only http/https origins are allowed, got '{raw_url}'"
        )));
    };
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let authority = authority.split('?').next().unwrap_or(authority);
    let authority = authority.split('#').next().unwrap_or(authority);
    if authority.is_empty() || authority.contains('@') {
        return Err(BrowserShareError::InvalidInput(format!(
            "invalid or credential-bearing authority in '{raw_url}'"
        )));
    }
    let clean_path = path.split(['?', '#']).next().unwrap_or("/");
    Ok((format!("{scheme}://{}", authority.to_ascii_lowercase()), clean_path.to_owned()))
}

/// Scrubs credentials, cookies, authorization headers, and bearer/session tokens from returned text.
pub fn redact_sensitive_browser_output(raw: &str) -> String {
    let mut lines = Vec::new();
    for line in raw.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("authorization:")
            || lower.contains("cookie:")
            || lower.contains("set-cookie:")
            || lower.contains("x-api-key:")
            || lower.contains("bearer ")
            || lower.contains("session_token")
            || lower.contains("access_token")
            || lower.contains("refresh_token")
            || lower.contains("password=")
            || lower.contains("api_key=")
            || lower.contains("secret_key=")
            || lower.contains("private_key")
        {
            lines.push("[redacted sensitive credential/session material]".to_owned());
        } else {
            lines.push(line.to_owned());
        }
    }
    lines.join("\n")
}

fn selector_is_sensitive(hint: Option<&str>) -> bool {
    let Some(raw) = hint else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("credit-card")
        || lower.contains("card-number")
        || lower.contains("cvv")
        || lower.contains("payment")
        || lower.contains("checkout-pay")
        || lower.contains("otp")
}

pub struct BrowserShareStore {
    conn: Mutex<Connection>,
    adapter: Mutex<Option<Arc<dyn BrowserTabAdapter>>>,
}

impl BrowserShareStore {
    pub fn open(path: &Path) -> Result<Self, BrowserShareError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, BrowserShareError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    /// Attaches a user-authenticated, tab-bound browser bridge adapter.
    /// Production binaries start with NO adapter attached (`None`) and fail closed until attached.
    pub fn attach_tab_adapter(&self, adapter: Arc<dyn BrowserTabAdapter>) {
        *self.adapter.lock().unwrap() = Some(adapter);
    }

    /// Detaches any currently connected browser tab bridge adapter.
    pub fn detach_tab_adapter(&self) {
        *self.adapter.lock().unwrap() = None;
    }

    pub fn has_tab_adapter(&self) -> bool {
        self.adapter.lock().unwrap().is_some()
    }

    /// The tabs that can be shared now. Empty while no browser is attached.
    pub fn attached_tabs(&self, account_id: &str) -> Vec<BrowserTabAttachment> {
        let adapter = self.adapter.lock().unwrap().clone();
        adapter.map(|adapter| adapter.attached_tabs(account_id)).unwrap_or_default()
    }

    fn init(conn: Connection) -> Result<Self, BrowserShareError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;

             CREATE TABLE IF NOT EXISTS browser_shares (
               id             TEXT PRIMARY KEY,
               account_id     TEXT NOT NULL,
               thread_id      TEXT NOT NULL,
               expires_at_ms  INTEGER NOT NULL,
               revoked_at_ms  INTEGER,
               record_json    TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_browser_shares_thread
               ON browser_shares(thread_id, expires_at_ms DESC);",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
            adapter: Mutex::new(None),
        })
    }

    pub fn checkpoint_truncate(&self) -> Result<(), BrowserShareError> {
        let conn = self.conn.lock().unwrap();
        let _: (i64, i64, i64) = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
        Ok(())
    }

    pub fn list_sessions_for_account(
        &self,
        account_id: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<BrowserShareSession>, BrowserShareError> {
        Ok(self
            .list_sessions(thread_id)?
            .into_iter()
            .filter(|s| s.account_id == account_id)
            .collect())
    }

    pub fn create_session(
        &self,
        req: CreateBrowserShareRequest,
    ) -> Result<BrowserShareSession, BrowserShareError> {
        let (origin, _) = parse_http_origin(&req.allowed_origin)?;
        if req.allowed_tab_id.trim().is_empty() {
            return Err(BrowserShareError::InvalidInput(
                "allowed_tab_id is required".into(),
            ));
        }
        if req.ttl_ms <= 0 || req.ttl_ms > MAX_BROWSER_SHARE_TTL_MS {
            return Err(BrowserShareError::InvalidInput(format!(
                "ttl_ms must be between 1 and {MAX_BROWSER_SHARE_TTL_MS}"
            )));
        }

        let rnd = random_bytes::<10>();
        let id = format!("bsh_{}", base32_encode(&rnd));
        let session = BrowserShareSession {
            id: id.clone(),
            account_id: req.account_id,
            thread_id: req.thread_id,
            owner_device_id: req.owner_device_id,
            target_machine_id: req.target_machine_id,
            label: req.label,
            scope: req.scope,
            allowed_origin: origin,
            allowed_tab_id: req.allowed_tab_id,
            allowed_path_prefix: req.allowed_path_prefix,
            expires_at_ms: req.now_ms.saturating_add(req.ttl_ms),
            revoked_at_ms: None,
            revoke_reason: None,
            created_at_ms: req.now_ms,
            audit_log: Vec::new(),
        };

        let conn = self.conn.lock().unwrap();
        save_share_row(&conn, &session)?;
        Ok(session)
    }

    pub fn get_session(&self, session_id: &str) -> Result<Option<BrowserShareSession>, BrowserShareError> {
        let conn = self.conn.lock().unwrap();
        load_share_row(&conn, session_id)
    }

    pub fn list_sessions(
        &self,
        thread_id: Option<&str>,
    ) -> Result<Vec<BrowserShareSession>, BrowserShareError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(tid) = thread_id {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM browser_shares WHERE thread_id = ?1 ORDER BY expires_at_ms DESC",
            )?;
            let rows = stmt.query_map(params![tid], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM browser_shares ORDER BY expires_at_ms DESC",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        }
        Ok(out)
    }

    pub fn revoke_session(
        &self,
        session_id: &str,
        reason: &str,
        now_ms: i64,
    ) -> Result<BrowserShareSession, BrowserShareError> {
        let conn = self.conn.lock().unwrap();
        let mut session = load_share_row(&conn, session_id)?
            .ok_or_else(|| BrowserShareError::NotFound(session_id.into()))?;
        if session.revoked_at_ms.is_none() {
            session.revoked_at_ms = Some(now_ms);
            session.revoke_reason = Some(reason.to_owned());
            save_share_row(&conn, &session)?;
        }
        Ok(session)
    }

    /// Evaluates whether an agent browser action is permitted under an active share session
    /// and records an immutable audit entry.
    pub fn authorize_action(
        &self,
        req: BrowserActionRequest<'_>,
    ) -> Result<BrowserActionDecision, BrowserShareError> {
        let conn = self.conn.lock().unwrap();
        let mut session = load_share_row(&conn, req.session_id)?
            .ok_or_else(|| BrowserShareError::NotFound(req.session_id.into()))?;

        let decision = if session.revoked_at_ms.is_some() {
            BrowserActionDecision::Denied {
                code: "session_revoked".into(),
                reason: "浏览器共享已停止撤销".into(),
                requires_reapproval: true,
            }
        } else if req.now_ms >= session.expires_at_ms {
            BrowserActionDecision::Denied {
                code: "session_expired".into(),
                reason: "浏览器共享授权已到期".into(),
                requires_reapproval: true,
            }
        } else if req.action.is_forbidden_sensitive() || selector_is_sensitive(req.selector_hint) {
            BrowserActionDecision::Denied {
                code: "sensitive_action_blocked".into(),
                reason: "禁止读取凭证/Cookie/个人浏览器资料或执行密码/支付操作".into(),
                requires_reapproval: false,
            }
        } else if req.tab_id != session.allowed_tab_id {
            BrowserActionDecision::Denied {
                code: "tab_out_of_scope".into(),
                reason: format!("仅限在已授权标签页 {} 内操作", session.allowed_tab_id),
                requires_reapproval: true,
            }
        } else {
            match parse_http_origin(req.target_url) {
                Err(err) => BrowserActionDecision::Denied {
                    code: "invalid_target_url".into(),
                    reason: err.to_string(),
                    requires_reapproval: false,
                },
                Ok((origin, _path)) if origin != session.allowed_origin => {
                    BrowserActionDecision::Denied {
                        code: "cross_origin_blocked".into(),
                        reason: format!(
                            "目标站点 {} 超出已授权源 {}，需重新授权",
                            origin, session.allowed_origin
                        ),
                        requires_reapproval: true,
                    }
                }
                Ok((_, path))
                    if session
                        .allowed_path_prefix
                        .as_deref()
                        .is_some_and(|prefix| !path.starts_with(prefix)) =>
                {
                    BrowserActionDecision::Denied {
                        code: "path_out_of_scope".into(),
                        reason: "目标路径超出共享路径范围".into(),
                        requires_reapproval: true,
                    }
                }
                Ok(_) if session.scope == BrowserShareScope::ReadOnly && !req.action.is_read_only() => {
                    BrowserActionDecision::Denied {
                        code: "read_only_scope".into(),
                        reason: "当前浏览器共享为只读权限，交互操作需要显式升级为操作授权".into(),
                        requires_reapproval: true,
                    }
                }
                Ok(_) => BrowserActionDecision::Allowed {
                    session_id: session.id.clone(),
                    scope: session.scope,
                },
            }
        };

        let (allowed, reason) = match &decision {
            BrowserActionDecision::Allowed { .. } => (true, "allowed".to_owned()),
            BrowserActionDecision::Denied { code, reason, .. } => (false, format!("{code}: {reason}")),
        };
        session.audit_log.push(BrowserAuditEntry {
            at_ms: req.now_ms,
            action: req.action,
            tab_id: req.tab_id.to_owned(),
            url: req.target_url.to_owned(),
            allowed,
            reason,
        });
        if session.audit_log.len() > 64 {
            let overflow = session.audit_log.len() - 64;
            session.audit_log.drain(..overflow);
        }
        save_share_row(&conn, &session)?;

        Ok(decision)
    }

    fn append_audit_entry(
        &self,
        session_id: &str,
        entry: BrowserAuditEntry,
    ) -> Result<(), BrowserShareError> {
        let conn = self.conn.lock().unwrap();
        if let Some(mut session) = load_share_row(&conn, session_id)? {
            session.audit_log.push(entry);
            if session.audit_log.len() > 64 {
                let overflow = session.audit_log.len() - 64;
                session.audit_log.drain(..overflow);
            }
            save_share_row(&conn, &session)?;
        }
        Ok(())
    }

    /// Production scoped browser tab operation executor:
    /// 1. Verifies authenticated owner (`account_id`, `owner_device_id`), session, scope, tab,
    ///    origin, path prefix, expiry, revocation, and sensitive-action policy FIRST.
    ///    Denied requests return immediately with ZERO adapter invocations.
    /// 2. Requires a user-attached, tab-bound `BrowserTabAdapter` (NEVER sends raw HTTP requests
    ///    to page URLs and NEVER falls back to direct networking). If no bridge is attached,
    ///    fails closed with `BrowserShareError::BridgeUnavailable`.
    /// 3. Verifies live attached tab ownership (`owner_account_id`, `owner_device_id`), exact
    ///    `tab_id`, and live `current_origin` / path before invoking the adapter, re-checks
    ///    revocation before and after execution, blocks post-action cross-origin escape, and
    ///    scrubs any credential/session material before returning.
    pub fn execute_authorized_action(
        &self,
        req: BrowserExecuteRequest<'_>,
    ) -> Result<BrowserExecuteResult, BrowserShareError> {
        // 1. Verify session existence and authenticated owner/device match BEFORE anything else.
        let session = self
            .get_session(req.session_id)?
            .ok_or_else(|| BrowserShareError::NotFound(req.session_id.into()))?;
        if session.account_id != req.account_id || session.owner_device_id != req.actor_device_id {
            let _ = self.append_audit_entry(
                &session.id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: req.target_url.to_owned(),
                    allowed: false,
                    reason: "owner_mismatch: 调用设备或账号与共享授权主体不一致".into(),
                },
            );
            return Ok(BrowserExecuteResult::Denied {
                code: "owner_mismatch".into(),
                reason: "仅授权发起该浏览器共享的已认证账号与设备可执行操作".into(),
                requires_reapproval: true,
            });
        }

        // 2. Policy + scope + expiry + revocation + sensitive-action gate before touching any bridge.
        let decision = self.authorize_action(BrowserActionRequest {
            session_id: req.session_id,
            tab_id: req.tab_id,
            target_url: req.target_url,
            action: req.action,
            selector_hint: req.selector_hint,
            now_ms: req.now_ms,
        })?;
        let (session_id, scope) = match decision {
            BrowserActionDecision::Allowed { session_id, scope } => (session_id, scope),
            BrowserActionDecision::Denied {
                code,
                reason,
                requires_reapproval,
            } => {
                return Ok(BrowserExecuteResult::Denied {
                    code,
                    reason,
                    requires_reapproval,
                });
            }
        };

        // 3. Require an explicitly attached tab-bound adapter; fail closed if unavailable.
        let Some(adapter) = self.adapter.lock().unwrap().clone() else {
            let msg = "未连接受控浏览器标签页桥接，浏览器共享操作当前不可用；请先连接并附着目标标签页。";
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: req.target_url.to_owned(),
                    allowed: false,
                    reason: format!("bridge_unavailable: {msg}"),
                },
            );
            return Err(BrowserShareError::BridgeUnavailable(msg.into()));
        };

        // 4. Verify live attached tab identity, owner binding, and current origin/path at action time.
        let Some(attachment) = adapter.inspect_attached_tab(&session.account_id, &session.allowed_tab_id)
        else {
            let msg = format!(
                "已授权标签页 {} 未附着到受控浏览器桥接，无法执行操作。",
                session.allowed_tab_id
            );
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: req.target_url.to_owned(),
                    allowed: false,
                    reason: format!("bridge_tab_not_attached: {msg}"),
                },
            );
            return Err(BrowserShareError::BridgeUnavailable(msg));
        };

        if attachment.owner_account_id != session.account_id
            || attachment.owner_device_id != session.owner_device_id
        {
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: attachment.current_url.clone(),
                    allowed: false,
                    reason: "bridge_owner_mismatch: 标签页桥接归属与共享会话不一致".into(),
                },
            );
            return Ok(BrowserExecuteResult::Denied {
                code: "bridge_owner_mismatch".into(),
                reason: "标签页桥接的认证归属与当前浏览器共享会话不匹配".into(),
                requires_reapproval: true,
            });
        }
        if attachment.tab_id != session.allowed_tab_id {
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: attachment.tab_id.clone(),
                    url: attachment.current_url.clone(),
                    allowed: false,
                    reason: "tab_out_of_scope: 桥接返回的标签页 ID 与授权不符".into(),
                },
            );
            return Ok(BrowserExecuteResult::Denied {
                code: "tab_out_of_scope".into(),
                reason: format!("仅限在已授权标签页 {} 内操作", session.allowed_tab_id),
                requires_reapproval: true,
            });
        }

        let (live_origin, live_path) = parse_http_origin(&attachment.current_url)?;
        if live_origin != session.allowed_origin || attachment.current_origin != session.allowed_origin {
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: attachment.current_url.clone(),
                    allowed: false,
                    reason: format!(
                        "tab_origin_drifted: 标签页当前源 {} 已偏离授权源 {}",
                        live_origin, session.allowed_origin
                    ),
                },
            );
            return Ok(BrowserExecuteResult::Denied {
                code: "tab_origin_drifted".into(),
                reason: format!(
                    "已授权标签页当前位于 {}，超出共享源 {}，已拦截操作",
                    live_origin, session.allowed_origin
                ),
                requires_reapproval: true,
            });
        }
        if session
            .allowed_path_prefix
            .as_deref()
            .is_some_and(|prefix| !live_path.starts_with(prefix))
        {
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: attachment.current_url.clone(),
                    allowed: false,
                    reason: "path_out_of_scope: 标签页当前路径已偏离共享路径前缀".into(),
                },
            );
            return Ok(BrowserExecuteResult::Denied {
                code: "path_out_of_scope".into(),
                reason: "标签页当前路径已超出共享路径范围".into(),
                requires_reapproval: true,
            });
        }

        // 5. Re-check session active immediately before invoking the attached tab adapter.
        let still_active = self
            .get_session(&session_id)?
            .is_some_and(|s| s.is_active(req.now_ms));
        if !still_active {
            return Ok(BrowserExecuteResult::Denied {
                code: "session_revoked".into(),
                reason: "浏览器共享已停止撤销".into(),
                requires_reapproval: true,
            });
        }

        // 6. Execute via the attached tab-bound adapter (never raw HTTP).
        let ctx = VerifiedTabActionContext {
            session_id: session_id.clone(),
            account_id: session.account_id.clone(),
            owner_device_id: session.owner_device_id.clone(),
            target_machine_id: session.target_machine_id.clone(),
            tab_id: session.allowed_tab_id.clone(),
            scope,
            target_url: req.target_url.to_owned(),
            action: req.action,
            selector_hint: req.selector_hint.map(str::to_owned),
            input_text: req.input_text.map(str::to_owned),
        };
        let output = adapter.execute_tab_action(&ctx)?;

        // 7. Re-verify session was not revoked during execution before returning any tab output.
        let post_active = self
            .get_session(&session_id)?
            .is_some_and(|s| s.is_active(req.now_ms));
        if !post_active {
            return Ok(BrowserExecuteResult::Denied {
                code: "session_revoked".into(),
                reason: "浏览器共享在执行期间已停止撤销".into(),
                requires_reapproval: true,
            });
        }

        // Block any post-action cross-origin navigation escape.
        let (post_origin, post_path) = parse_http_origin(&output.current_url)?;
        if post_origin != session.allowed_origin
            || session
                .allowed_path_prefix
                .as_deref()
                .is_some_and(|prefix| !post_path.starts_with(prefix))
        {
            let _ = self.append_audit_entry(
                &session_id,
                BrowserAuditEntry {
                    at_ms: req.now_ms,
                    action: req.action,
                    tab_id: req.tab_id.to_owned(),
                    url: output.current_url.clone(),
                    allowed: false,
                    reason: format!("cross_origin_navigation_blocked: 跳转至 {}", output.current_url),
                },
            );
            return Ok(BrowserExecuteResult::Denied {
                code: "cross_origin_navigation_blocked".into(),
                reason: "操作导致标签页跳出已授权范围，结果已丢弃并需重新授权".into(),
                requires_reapproval: true,
            });
        }

        // Bound output size and scrub any credential/cookie/token lines before returning.
        let bounded = truncate_utf8_cap(&output.output_text, MAX_TAB_OUTPUT_BYTES);
        let redacted_output = redact_sensitive_browser_output(&bounded);
        let redacted_secrets = redacted_output != bounded;

        Ok(BrowserExecuteResult::Executed {
            session_id,
            bridge_id: attachment.bridge_id,
            scope,
            action: req.action,
            tab_id: session.allowed_tab_id,
            url: output.current_url,
            tab_title: output.tab_title,
            mutated: output.mutated,
            redacted_output,
            redacted_secrets,
        })
    }
}

fn save_share_row(
    conn: &Connection,
    session: &BrowserShareSession,
) -> Result<(), BrowserShareError> {
    let json = serde_json::to_string(session)?;
    conn.execute(
        "INSERT INTO browser_shares (id, account_id, thread_id, expires_at_ms, revoked_at_ms, record_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
           expires_at_ms = excluded.expires_at_ms,
           revoked_at_ms = excluded.revoked_at_ms,
           record_json = excluded.record_json",
        params![
            session.id,
            session.account_id,
            session.thread_id,
            session.expires_at_ms,
            session.revoked_at_ms,
            json,
        ],
    )?;
    Ok(())
}

fn load_share_row(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<BrowserShareSession>, BrowserShareError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record_json FROM browser_shares WHERE id = ?1",
            params![session_id],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        Some(s) => Ok(Some(serde_json::from_str(&s)?)),
        None => Ok(None),
    }
}
