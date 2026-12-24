//! Durable Plan full lifecycle (P0 #2), Parent Agent child-decision resolver (P0 #3),
//! and automatic CI / PR / Deployment status tracker (P0 #4).
//!
//! All state persists in SQLite WAL so closing the client UI and restarting `bosund`
//! retains every plan item, wait state, decision provenance, and commit-bound delivery watch.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;
use thiserror::Error;

use crate::crypto::{base32_encode, random_bytes};
use crate::protocol::PermissionMode;

#[derive(Debug, Error)]
pub enum AutomationError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("plan not found: {0}")]
    PlanNotFound(String),
    #[error("plan item not found: {0}")]
    PlanItemNotFound(String),
    #[error("plan revision conflict: expected {expected}, actual {actual}")]
    RevisionConflict { expected: u64, actual: u64 },
    #[error("invalid lifecycle state: {0}")]
    InvalidState(String),
    #[error("decision not found: {0}")]
    DecisionNotFound(String),
    #[error("decision already resolved: {0}")]
    DecisionAlreadyResolved(String),
    #[error("watch not found: {0}")]
    WatchNotFound(String),
    #[error("policy rejected: {0}")]
    PolicyRejected(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

pub const MAX_WATCH_TIMEOUT_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

fn short_commit_sha(sha: &str) -> String {
    sha.chars().take(7).collect()
}

fn validate_commit_sha(raw: &str) -> Result<String, AutomationError> {
    let trimmed = raw.trim();
    if trimmed.len() < 4
        || trimmed.len() > 64
        || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(AutomationError::InvalidInput(
            "commit_sha must be 4..=64 ASCII hex characters".into(),
        ));
    }
    Ok(trimmed.to_owned())
}

fn gen_id(prefix: &str) -> String {
    let rnd = random_bytes::<10>();
    format!("{prefix}_{}", base32_encode(&rnd))
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let bytes = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes.iter() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

// ---------------------------------------------------------------------------
// P0 (2): Complete Plan Lifecycle Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Draft,
    WaitingUser,
    RevisionRequested,
    Approved,
    Running,
    /// Explicitly separated from `WaitingUser`: waiting on CI, PR checks, deployment, or wake timer.
    WaitingExternal,
    Paused,
    Completed,
    Cancelled,
}

impl PlanStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::WaitingUser => "waiting_user",
            Self::RevisionRequested => "revision_requested",
            Self::Approved => "approved",
            Self::Running => "running",
            Self::WaitingExternal => "waiting_external",
            Self::Paused => "paused",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanItemStage {
    Backlog,
    Planning,
    InProgress,
    WaitingCi,
    WaitingUser,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalWaitRef {
    pub kind: String, // "ci" | "pr" | "deploy" | "wake"
    pub watch_id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrLink {
    pub repo: String,
    pub number: u64,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub state: String, // "open" | "merged" | "closed"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanWorkItem {
    pub id: String,
    pub title: String,
    pub owner: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_machine: Option<String>,
    pub stage: PlanItemStage,
    #[serde(default)]
    pub progress: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_wait: Option<ExternalWaitRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_decision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtask_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRecord {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub revision: u64,
    pub title: String,
    pub goal: String,
    pub status: PlanStatus,
    pub permission_mode: PermissionMode,
    pub items: Vec<PlanWorkItem>,
    #[serde(default)]
    pub pr_links: Vec<PrLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation_digest: Option<String>,
    #[serde(default)]
    pub confirmed_executions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_feedback: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanConfirmOutcome {
    pub plan: PlanRecord,
    /// True only on the first confirmation for this revision; false on duplicate replay.
    pub executed: bool,
    pub confirmation_digest: String,
}

// ---------------------------------------------------------------------------
// P0 (3): Parent Agent Child Decision Resolver Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionRisk {
    #[default]
    Unknown,
    Routine,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildDecisionDelivery {
    pub path: String,
    pub delivered_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChildDecisionPolicyVerdict {
    AutoAllowed {
        answer: String,
        rationale: String,
        policy_basis: String,
    },
    EscalateToUser {
        reason: String,
        suggested_answer: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionSource {
    ParentAgent,
    HumanUser,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildDecisionState {
    ResolvedByParent,
    PendingUser,
    ResolvedByUser,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildDecisionRecord {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub parent_thread_id: String,
    pub subtask_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_thread_id: Option<String>,
    pub child_machine_id: String,
    pub remote: bool,
    pub trusted_machine: bool,
    pub question: String,
    #[serde(default)]
    pub options: Vec<String>,
    pub risk: DecisionRisk,
    pub requires_secret: bool,
    pub out_of_scope: bool,
    pub explicit_ask: bool,
    pub needs_human_choice: bool,
    pub parent_mode: PermissionMode,
    pub requested_mode: PermissionMode,
    pub machine_cap: PermissionMode,
    pub state: ChildDecisionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_answer: Option<String>,
    #[serde(default)]
    pub delivered: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<DecisionSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_basis: Option<String>,
    pub idempotency_key: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ChildDecisionInput {
    pub account_id: Option<String>,
    pub parent_thread_id: String,
    pub subtask_id: String,
    pub request_id: Option<String>,
    pub child_thread_id: Option<String>,
    pub child_machine_id: String,
    pub remote: bool,
    pub trusted_machine: bool,
    pub question: String,
    pub options: Vec<String>,
    pub recommended_answer: Option<String>,
    pub parent_context_rationale: Option<String>,
    pub risk: DecisionRisk,
    pub requires_secret: bool,
    pub out_of_scope: bool,
    pub explicit_ask: bool,
    pub needs_human_choice: bool,
    pub parent_mode: PermissionMode,
    pub requested_mode: PermissionMode,
    pub machine_cap: PermissionMode,
    pub executed_delivery: Option<ChildDecisionDelivery>,
    pub idempotency_key: String,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscalatedDecisionSummary {
    pub parent_thread_id: String,
    pub pending_count: usize,
    pub decisions: Vec<ChildDecisionRecord>,
}

// ---------------------------------------------------------------------------
// P0 (4): Automatic CI / PR / Deployment Status Tracking Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WatchKind {
    Ci,
    Pr,
    Deployment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WatchState {
    Watching,
    RateLimited,
    Passed,
    Failed,
    TimedOut,
    Cancelled,
}

impl WatchState {
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Passed | Self::Failed | Self::TimedOut | Self::Cancelled)
    }
}

/// Strictly read-only observation authority: observing status NEVER grants merge, release, or prod-write rights.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationAuthority {
    pub observe_status: bool,
    pub can_merge: bool,
    pub can_release: bool,
    pub can_write_prod: bool,
}

impl Default for ObservationAuthority {
    fn default() -> Self {
        Self {
            observe_status: true,
            can_merge: false,
            can_release: false,
            can_write_prod: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryWatch {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtask_id: Option<String>,
    pub kind: WatchKind,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    pub commit_sha: String,
    pub workflow: String,
    pub environment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_version: Option<String>,
    pub state: WatchState,
    pub authority: ObservationAuthority,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,
    pub timeout_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<i64>,
    pub rate_limit_hits: u32,
    pub continuation_count: u32,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct RegisterWatchRequest {
    pub account_id: String,
    pub thread_id: String,
    pub plan_id: Option<String>,
    pub plan_item_id: Option<String>,
    pub subtask_id: Option<String>,
    pub kind: WatchKind,
    pub repo: String,
    pub pr_number: Option<u64>,
    pub pr_url: Option<String>,
    pub commit_sha: String,
    pub workflow: String,
    pub environment: String,
    pub deployment_version: Option<String>,
    pub timeout_ms: i64,
    pub now_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalEventStatus {
    Pending,
    Passed,
    Failed,
    RateLimited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalStatusEvent {
    pub event_id: String,
    pub watch_id: String,
    pub repo: String,
    pub commit_sha: String,
    pub workflow: String,
    pub environment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_version: Option<String>,
    pub status: ExternalEventStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<i64>,
    pub observed_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum WatchEventOutcome {
    /// Status observed; watch still pending or backing off from rate limit.
    StillWaiting {
        watch: DeliveryWatch,
        retry_after_ms: Option<i64>,
    },
    /// First terminal transition for matching commit — caller should resume parent workflow ONCE.
    ContinueOnce {
        watch: DeliveryWatch,
        passed: bool,
        authority: ObservationAuthority,
    },
    /// Ignored because commit SHA did not match the watch's bound commit (stale old commit).
    IgnoredStaleCommit {
        expected_commit: String,
        received_commit: String,
    },
    /// Ignored because repo/environment/workflow did not match watch binding.
    IgnoredMismatch { reason: String },
    /// Duplicate / replayed event or watch already triggered its single continuation.
    IgnoredDuplicate { watch: DeliveryWatch },
    /// Watch was cancelled (e.g. parent plan/task cancelled); no further execution allowed.
    IgnoredCancelled { watch: DeliveryWatch },
}

// ---------------------------------------------------------------------------
// Unified SQLite WAL Persistence Store
// ---------------------------------------------------------------------------

pub struct AutomationStore {
    conn: Mutex<Connection>,
}

impl AutomationStore {
    pub fn open(path: &Path) -> Result<Self, AutomationError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, AutomationError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self, AutomationError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -8000;
             PRAGMA journal_size_limit = 33554432;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;

             CREATE TABLE IF NOT EXISTS plans (
               id                   TEXT PRIMARY KEY,
               account_id           TEXT NOT NULL,
               thread_id            TEXT NOT NULL,
               revision             INTEGER NOT NULL,
               status               TEXT NOT NULL,
               record_json          TEXT NOT NULL,
               created_at_ms        INTEGER NOT NULL,
               updated_at_ms        INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_plans_thread ON plans(thread_id, updated_at_ms DESC);

             CREATE TABLE IF NOT EXISTS plan_confirmations (
               confirmation_digest  TEXT PRIMARY KEY,
               plan_id              TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
               revision             INTEGER NOT NULL,
               confirmed_at_ms      INTEGER NOT NULL
             );

             CREATE TABLE IF NOT EXISTS child_decisions (
               id                   TEXT PRIMARY KEY,
               parent_thread_id     TEXT NOT NULL,
               subtask_id           TEXT NOT NULL,
               idempotency_key      TEXT NOT NULL UNIQUE,
               state                TEXT NOT NULL,
               record_json          TEXT NOT NULL,
               created_at_ms        INTEGER NOT NULL,
               updated_at_ms        INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_decisions_parent
               ON child_decisions(parent_thread_id, state, updated_at_ms DESC);

             CREATE TABLE IF NOT EXISTS delivery_watches (
               id                   TEXT PRIMARY KEY,
               account_id           TEXT NOT NULL,
               thread_id            TEXT NOT NULL,
               plan_id              TEXT,
               commit_sha           TEXT NOT NULL,
               state                TEXT NOT NULL,
               record_json          TEXT NOT NULL,
               timeout_at_ms        INTEGER NOT NULL,
               updated_at_ms        INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_watches_state
               ON delivery_watches(state, timeout_at_ms);
             CREATE INDEX IF NOT EXISTS idx_watches_plan
               ON delivery_watches(plan_id);

             CREATE TABLE IF NOT EXISTS delivery_events (
               event_id             TEXT PRIMARY KEY,
               watch_id             TEXT NOT NULL REFERENCES delivery_watches(id) ON DELETE CASCADE,
               commit_sha           TEXT NOT NULL,
               status               TEXT NOT NULL,
               observed_at_ms       INTEGER NOT NULL
             );",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn checkpoint_truncate(&self) -> Result<(), AutomationError> {
        let conn = self.conn.lock().unwrap();
        let _: (i64, i64, i64) = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // P0 (2): Plan Lifecycle Methods
    // -----------------------------------------------------------------------

    pub fn create_plan(
        &self,
        account_id: &str,
        thread_id: &str,
        title: &str,
        goal: &str,
        permission_mode: PermissionMode,
        items: Vec<PlanWorkItem>,
        pr_links: Vec<PrLink>,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        if title.trim().is_empty() || items.is_empty() {
            return Err(AutomationError::InvalidInput(
                "plan title and at least one work item are required".into(),
            ));
        }
        let id = gen_id("pln");
        let plan = PlanRecord {
            id: id.clone(),
            account_id: account_id.to_owned(),
            thread_id: thread_id.to_owned(),
            revision: 1,
            title: title.to_owned(),
            goal: goal.to_owned(),
            status: PlanStatus::WaitingUser,
            permission_mode,
            items,
            pr_links,
            confirmation_digest: None,
            confirmed_executions: 0,
            revision_feedback: None,
            result_summary: None,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        };
        let conn = self.conn.lock().unwrap();
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    pub fn get_plan(&self, plan_id: &str) -> Result<Option<PlanRecord>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        load_plan_row(&conn, plan_id)
    }

    pub fn list_plans(&self, thread_id: Option<&str>) -> Result<Vec<PlanRecord>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(tid) = thread_id {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM plans WHERE thread_id = ?1 ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map(params![tid], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM plans ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        }
        Ok(out)
    }

    pub fn list_plans_for_account(
        &self,
        account_id: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<PlanRecord>, AutomationError> {
        Ok(self
            .list_plans(thread_id)?
            .into_iter()
            .filter(|p| p.account_id == account_id)
            .collect())
    }

    /// Edits plan steps/title/PR links with optimistic revision concurrency.
    pub fn update_plan(
        &self,
        plan_id: &str,
        expected_revision: u64,
        title: Option<String>,
        items: Option<Vec<PlanWorkItem>>,
        pr_links: Option<Vec<PrLink>>,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut plan = load_plan_row(&conn, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status.is_terminal() {
            return Err(AutomationError::InvalidState(format!(
                "cannot modify terminal plan in status {:?}",
                plan.status
            )));
        }
        if plan.revision != expected_revision {
            return Err(AutomationError::RevisionConflict {
                expected: expected_revision,
                actual: plan.revision,
            });
        }
        if let Some(t) = title {
            plan.title = t;
        }
        if let Some(it) = items {
            plan.items = it;
        }
        if let Some(prs) = pr_links {
            plan.pr_links = prs;
        }
        if plan.status == PlanStatus::RevisionRequested {
            plan.status = PlanStatus::WaitingUser;
            plan.revision_feedback = None;
        }
        plan.revision += 1;
        plan.updated_at_ms = now_ms;
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    /// Confirms and starts a Plan. Strictly idempotent per `(plan_id, revision)`:
    /// replaying confirmation returns `executed: false` and never increments `confirmed_executions`.
    pub fn confirm_plan(
        &self,
        plan_id: &str,
        expected_revision: u64,
        mode: PermissionMode,
        machine_cap: PermissionMode,
        now_ms: i64,
    ) -> Result<PlanConfirmOutcome, AutomationError> {
        if !mode.within_cap(machine_cap) {
            return Err(AutomationError::PolicyRejected(format!(
                "plan mode {:?} exceeds machine cap {:?}",
                mode, machine_cap
            )));
        }

        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut plan = load_plan_row(&tx, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;

        let digest = sha256_hex(&format!("{}:{}:{:?}", plan.id, expected_revision, mode));
        let already_confirmed: Option<String> = tx
            .query_row(
                "SELECT confirmation_digest FROM plan_confirmations WHERE confirmation_digest = ?1",
                params![digest],
                |r| r.get(0),
            )
            .optional()?;
        if already_confirmed.is_some() {
            tx.commit()?;
            return Ok(PlanConfirmOutcome {
                plan,
                executed: false,
                confirmation_digest: digest,
            });
        }

        if plan.status.is_terminal() {
            return Err(AutomationError::InvalidState(format!(
                "cannot confirm terminal plan {:?}",
                plan.status
            )));
        }
        if plan.revision != expected_revision {
            return Err(AutomationError::RevisionConflict {
                expected: expected_revision,
                actual: plan.revision,
            });
        }

        tx.execute(
            "INSERT INTO plan_confirmations (confirmation_digest, plan_id, revision, confirmed_at_ms)
             VALUES (?1, ?2, ?3, ?4)",
            params![digest, plan.id, expected_revision as i64, now_ms],
        )?;

        plan.permission_mode = mode;
        plan.status = PlanStatus::Running;
        plan.confirmation_digest = Some(digest.clone());
        plan.confirmed_executions += 1;
        plan.revision_feedback = None;
        plan.updated_at_ms = now_ms;
        save_plan_row(&tx, &plan)?;
        tx.commit()?;

        Ok(PlanConfirmOutcome {
            plan,
            executed: true,
            confirmation_digest: digest,
        })
    }

    /// Sends a plan back for revision (`退回重拟`) without changing mode or executing.
    pub fn request_plan_revision(
        &self,
        plan_id: &str,
        feedback: &str,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut plan = load_plan_row(&conn, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status.is_terminal() {
            return Err(AutomationError::InvalidState(
                "cannot request revision on terminal plan".into(),
            ));
        }
        plan.status = PlanStatus::RevisionRequested;
        plan.revision_feedback = Some(feedback.trim().to_owned());
        plan.updated_at_ms = now_ms;
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    /// Hands off a plan item to a subtask on a target machine.
    pub fn assign_plan_item_to_subtask(
        &self,
        plan_id: &str,
        item_id: &str,
        subtask_id: &str,
        owner_machine: &str,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut plan = load_plan_row(&conn, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status.is_terminal() {
            return Err(AutomationError::InvalidState(
                "cannot assign item on terminal plan".into(),
            ));
        }
        let item = plan
            .items
            .iter_mut()
            .find(|i| i.id == item_id)
            .ok_or_else(|| AutomationError::PlanItemNotFound(item_id.into()))?;
        item.subtask_id = Some(subtask_id.to_owned());
        item.owner = format!("subtask:{subtask_id}");
        item.owner_machine = Some(owner_machine.to_owned());
        item.stage = PlanItemStage::InProgress;
        item.progress = format!("已委派给 {owner_machine} ({subtask_id})");
        recompute_plan_status(&mut plan);
        plan.updated_at_ms = now_ms;
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    pub fn update_plan_item(
        &self,
        plan_id: &str,
        item_id: &str,
        stage: PlanItemStage,
        progress: Option<String>,
        external_wait: Option<Option<ExternalWaitRef>>,
        pr_url: Option<String>,
        outcome: Option<String>,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut plan = load_plan_row(&conn, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status.is_terminal() {
            return Err(AutomationError::InvalidState(
                "cannot update item on terminal plan".into(),
            ));
        }
        let item = plan
            .items
            .iter_mut()
            .find(|i| i.id == item_id)
            .ok_or_else(|| AutomationError::PlanItemNotFound(item_id.into()))?;
        item.stage = stage;
        if let Some(p) = progress {
            item.progress = p;
        }
        if let Some(ew) = external_wait {
            item.external_wait = ew;
        }
        if let Some(url) = pr_url {
            item.pr_url = Some(url);
        }
        if let Some(o) = outcome {
            item.outcome = Some(o);
        }
        recompute_plan_status(&mut plan);
        plan.updated_at_ms = now_ms;
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    pub fn pause_plan(&self, plan_id: &str, now_ms: i64) -> Result<PlanRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut plan = load_plan_row(&conn, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status.is_terminal() {
            return Err(AutomationError::InvalidState("plan already terminal".into()));
        }
        if plan.confirmed_executions == 0
            || matches!(plan.status, PlanStatus::Draft | PlanStatus::RevisionRequested)
        {
            return Err(AutomationError::InvalidState(format!(
                "cannot pause unconfirmed plan in status {:?}",
                plan.status
            )));
        }
        plan.status = PlanStatus::Paused;
        plan.updated_at_ms = now_ms;
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    pub fn resume_plan(&self, plan_id: &str, now_ms: i64) -> Result<PlanRecord, AutomationError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut plan = load_plan_row(&tx, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status != PlanStatus::Paused {
            return Err(AutomationError::InvalidState(format!(
                "cannot resume plan in status {:?}",
                plan.status
            )));
        }
        // Never allow resuming an unconfirmed plan directly into Running.
        plan.status = if plan.confirmed_executions > 0 {
            PlanStatus::Running
        } else if plan.revision_feedback.is_some() {
            PlanStatus::RevisionRequested
        } else {
            PlanStatus::WaitingUser
        };

        // Reconcile any currently attached watch that reached a terminal state (Cancelled,
        // TimedOut, Passed, Failed) while the plan was paused, strictly matching the item's
        // current `external_wait.watch_id` and owning account/thread.
        let attached_watch_ids: Vec<(String, String)> = plan
            .items
            .iter()
            .filter_map(|item| {
                item.external_wait
                    .as_ref()
                    .map(|ew| (item.id.clone(), ew.watch_id.clone()))
            })
            .collect();
        for (item_id, watch_id) in attached_watch_ids {
            if let Some(watch) = load_watch_row(&tx, &watch_id)? {
                if watch.state.is_terminal() {
                    let _ = apply_terminal_watch_to_plan(&mut plan, &watch);
                }
            } else if let Some(item) = plan.items.iter_mut().find(|i| i.id == item_id) {
                if item
                    .external_wait
                    .as_ref()
                    .is_some_and(|w| w.watch_id == watch_id)
                {
                    item.external_wait = None;
                    if item.stage == PlanItemStage::WaitingCi {
                        item.stage = if plan.confirmed_executions > 0 || item.subtask_id.is_some() {
                            PlanItemStage::InProgress
                        } else {
                            PlanItemStage::Planning
                        };
                    }
                }
            }
        }

        recompute_plan_status(&mut plan);
        plan.updated_at_ms = now_ms;
        save_plan_row(&tx, &plan)?;
        tx.commit()?;
        Ok(plan)
    }

    pub fn complete_plan(
        &self,
        plan_id: &str,
        result_summary: &str,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut plan = load_plan_row(&conn, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status == PlanStatus::Cancelled {
            return Err(AutomationError::InvalidState(
                "cannot complete a cancelled plan".into(),
            ));
        }
        plan.status = PlanStatus::Completed;
        plan.result_summary = Some(result_summary.to_owned());
        plan.updated_at_ms = now_ms;
        save_plan_row(&conn, &plan)?;
        Ok(plan)
    }

    /// Cancels a plan and cascades cancellation to all active work items and linked delivery watches.
    pub fn cancel_plan(
        &self,
        plan_id: &str,
        reason: Option<&str>,
        now_ms: i64,
    ) -> Result<PlanRecord, AutomationError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut plan = load_plan_row(&tx, plan_id)?
            .ok_or_else(|| AutomationError::PlanNotFound(plan_id.into()))?;
        if plan.status == PlanStatus::Cancelled {
            tx.commit()?;
            return Ok(plan);
        }
        if plan.status == PlanStatus::Completed {
            return Err(AutomationError::InvalidState(
                "cannot cancel a completed plan".into(),
            ));
        }

        plan.status = PlanStatus::Cancelled;
        if let Some(r) = reason {
            plan.result_summary = Some(r.to_owned());
        }
        for item in &mut plan.items {
            if !matches!(item.stage, PlanItemStage::Done | PlanItemStage::Failed) {
                item.stage = PlanItemStage::Cancelled;
                item.external_wait = None;
            }
        }
        plan.updated_at_ms = now_ms;
        save_plan_row(&tx, &plan)?;

        // Cascade cancellation to all watches linked to this plan so late CI/Deploy events cannot resume it!
        let watch_jsons: Vec<String> = {
            let mut stmt = tx.prepare("SELECT record_json FROM delivery_watches WHERE plan_id = ?1")?;
            let rows = stmt.query_map(params![plan_id], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for raw in watch_jsons {
            if let Ok(mut w) = serde_json::from_str::<DeliveryWatch>(&raw) {
                if !w.state.is_terminal() {
                    w.state = WatchState::Cancelled;
                    w.updated_at_ms = now_ms;
                    save_watch_row(&tx, &w)?;
                }
            }
        }

        tx.commit()?;
        Ok(plan)
    }

    // -----------------------------------------------------------------------
    // P0 (3): Parent Agent Child Decision Resolution
    // -----------------------------------------------------------------------

    /// Pure policy evaluator for a child task's pending request.
    /// Fails closed on unknown risk, unbound request ID, missing parent/subtask/question,
    /// missing answer candidate, out-of-scope, untrusted peer, or cap violations.
    pub fn evaluate_child_decision_policy(
        input: &ChildDecisionInput,
    ) -> Result<ChildDecisionPolicyVerdict, AutomationError> {
        if input.parent_thread_id.trim().is_empty()
            || input.subtask_id.trim().is_empty()
            || input.question.trim().is_empty()
        {
            return Err(AutomationError::InvalidInput(
                "parent_thread_id, subtask_id, and question are required".into(),
            ));
        }

        let suggested_answer = input
            .recommended_answer
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                input
                    .options
                    .iter()
                    .map(|s| s.trim())
                    .find(|s| !s.is_empty())
                    .map(str::to_owned)
            });

        let has_bound_request = input
            .request_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let parent_auto_enabled = matches!(
            input.parent_mode,
            PermissionMode::Auto | PermissionMode::AutoEdit | PermissionMode::FullAccess
        );
        let within_caps = input.requested_mode.within_cap(input.parent_mode)
            && input.requested_mode.within_cap(input.machine_cap);
        let machine_authorized = !input.remote || input.trusted_machine;

        let escalation_reason: Option<&'static str> = if input.requires_secret {
            Some("requires_credentials_or_secret")
        } else if input.risk == DecisionRisk::Unknown {
            Some("unknown_risk")
        } else if input.risk == DecisionRisk::High {
            Some("high_risk_operation")
        } else if !has_bound_request {
            Some("unbound_child_request")
        } else if input.out_of_scope {
            Some("out_of_parent_workspace_scope")
        } else if !within_caps {
            Some("exceeds_permission_cap")
        } else if !machine_authorized {
            Some("untrusted_cross_machine_target")
        } else if input.explicit_ask {
            Some("explicit_human_approval_required")
        } else if !parent_auto_enabled {
            Some("parent_not_in_auto_mode")
        } else if input.needs_human_choice {
            Some("genuine_user_decision_fork")
        } else if suggested_answer.is_none() {
            Some("missing_answer_candidate")
        } else {
            None
        };

        if let Some(reason) = escalation_reason {
            Ok(ChildDecisionPolicyVerdict::EscalateToUser {
                reason: reason.to_owned(),
                suggested_answer,
            })
        } else {
            let basis = if input.remote {
                "auto_within_authorized_scope_trusted_peer"
            } else {
                "auto_within_authorized_scope_local"
            };
            let rationale = input
                .parent_context_rationale
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| "在 Auto 授权范围与当前任务上下文内由父 Agent 自动决策".to_owned());
            Ok(ChildDecisionPolicyVerdict::AutoAllowed {
                answer: suggested_answer.unwrap(),
                rationale,
                policy_basis: basis.to_owned(),
            })
        }
    }

    pub fn get_decision(&self, decision_id: &str) -> Result<Option<ChildDecisionRecord>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        load_decision_row(&conn, decision_id)
    }

    pub fn get_decision_by_idempotency(
        &self,
        key: &str,
    ) -> Result<Option<ChildDecisionRecord>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        load_decision_by_idempotency(&conn, key)
    }

    /// Evaluates and records a child task's decision request under Auto rules and authorization bounds.
    /// - Only marks `ResolvedByParent` + `delivered = true` when BOTH policy allows Auto AND
    ///   `input.executed_delivery` proves the answer was actually delivered through an authorized path.
    /// - A stored suggested answer alone (`executed_delivery = None`) is NEVER reported as an executed
    ///   decision; it stays `PendingUser` (`delivered = false`, `answer = None`, `suggested_answer = Some(...)`).
    pub fn evaluate_child_decision(
        &self,
        input: ChildDecisionInput,
    ) -> Result<ChildDecisionRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        if let Some(existing) = load_decision_by_idempotency(&conn, &input.idempotency_key)? {
            return Ok(existing);
        }

        let verdict = Self::evaluate_child_decision_policy(&input)?;
        let (state, answer, suggested_answer, delivered, delivery_path, delivered_at_ms, source, rationale, policy_basis) =
            match verdict {
                ChildDecisionPolicyVerdict::EscalateToUser {
                    reason,
                    suggested_answer,
                } => (
                    ChildDecisionState::PendingUser,
                    None,
                    suggested_answer,
                    false,
                    None,
                    None,
                    None,
                    Some(format!("升级给用户决策：{reason}")),
                    Some(reason),
                ),
                ChildDecisionPolicyVerdict::AutoAllowed {
                    answer,
                    rationale,
                    policy_basis,
                } => match input.executed_delivery {
                    Some(delivery) if !delivery.path.trim().is_empty() => (
                        ChildDecisionState::ResolvedByParent,
                        Some(answer),
                        None,
                        true,
                        Some(delivery.path),
                        Some(delivery.delivered_at_ms),
                        Some(DecisionSource::ParentAgent),
                        Some(rationale),
                        Some(policy_basis),
                    ),
                    _ => (
                        ChildDecisionState::PendingUser,
                        None,
                        Some(answer),
                        false,
                        None,
                        None,
                        None,
                        Some("仅保存建议答案，尚未通过授权路径投递执行，等待确认与实际投递。".to_owned()),
                        Some("suggested_only_not_delivered".to_owned()),
                    ),
                },
            };

        let rec = ChildDecisionRecord {
            id: gen_id("dec"),
            account_id: input.account_id,
            parent_thread_id: input.parent_thread_id,
            subtask_id: input.subtask_id,
            request_id: input.request_id,
            child_thread_id: input.child_thread_id,
            child_machine_id: input.child_machine_id,
            remote: input.remote,
            trusted_machine: input.trusted_machine,
            question: input.question,
            options: input.options,
            risk: input.risk,
            requires_secret: input.requires_secret,
            out_of_scope: input.out_of_scope,
            explicit_ask: input.explicit_ask,
            needs_human_choice: input.needs_human_choice,
            parent_mode: input.parent_mode,
            requested_mode: input.requested_mode,
            machine_cap: input.machine_cap,
            state,
            answer,
            suggested_answer,
            delivered,
            delivery_path,
            delivered_at_ms,
            source,
            rationale,
            policy_basis,
            idempotency_key: input.idempotency_key,
            created_at_ms: input.now_ms,
            updated_at_ms: input.now_ms,
        };
        save_decision_row(&conn, &rec)?;
        Ok(rec)
    }

    /// Resolves a `PendingUser` escalated child decision (approve/answer or reject).
    /// Requires a verified `ChildDecisionDelivery` proof when `approved == true` so an unexecuted
    /// answer can never be recorded as `ResolvedByUser`. Rejects duplicate answers!
    pub fn answer_escalated_decision(
        &self,
        decision_id: &str,
        approved: bool,
        answer_text: &str,
        rationale: Option<&str>,
        delivery: Option<ChildDecisionDelivery>,
        now_ms: i64,
    ) -> Result<ChildDecisionRecord, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut rec = load_decision_row(&conn, decision_id)?
            .ok_or_else(|| AutomationError::DecisionNotFound(decision_id.into()))?;
        if rec.state != ChildDecisionState::PendingUser {
            return Err(AutomationError::DecisionAlreadyResolved(
                decision_id.to_owned(),
            ));
        }
        if approved {
            let clean_answer = answer_text.trim();
            if clean_answer.is_empty() {
                return Err(AutomationError::InvalidInput(
                    "approved child decision requires non-empty answer".into(),
                ));
            }
            let Some(del) = delivery.filter(|d| !d.path.trim().is_empty()) else {
                return Err(AutomationError::InvalidState(
                    "approved child decision requires verified authorized delivery".into(),
                ));
            };
            rec.state = ChildDecisionState::ResolvedByUser;
            rec.answer = Some(clean_answer.to_owned());
            rec.delivered = true;
            rec.delivery_path = Some(del.path);
            rec.delivered_at_ms = Some(del.delivered_at_ms);
        } else {
            rec.state = ChildDecisionState::Rejected;
            rec.answer = None;
            rec.delivered = false;
            rec.delivery_path = None;
            rec.delivered_at_ms = None;
            if rationale.is_none() && !answer_text.trim().is_empty() {
                rec.rationale = Some(answer_text.trim().to_owned());
            }
        }
        rec.source = Some(DecisionSource::HumanUser);
        if let Some(r) = rationale {
            rec.rationale = Some(r.to_owned());
        }
        rec.updated_at_ms = now_ms;
        save_decision_row(&conn, &rec)?;
        Ok(rec)
    }

    /// Aggregates all open user-escalated child decisions for a parent thread into ONE summary.
    pub fn pending_user_escalations(
        &self,
        parent_thread_id: &str,
    ) -> Result<EscalatedDecisionSummary, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT record_json FROM child_decisions
             WHERE parent_thread_id = ?1 AND state = 'pending_user'
             ORDER BY created_at_ms ASC",
        )?;
        let rows = stmt.query_map(params![parent_thread_id], |r| r.get::<_, String>(0))?;
        let mut decisions = Vec::new();
        for r in rows {
            decisions.push(serde_json::from_str(&r?)?);
        }
        Ok(EscalatedDecisionSummary {
            parent_thread_id: parent_thread_id.to_owned(),
            pending_count: decisions.len(),
            decisions,
        })
    }

    pub fn list_decisions(
        &self,
        parent_thread_id: Option<&str>,
    ) -> Result<Vec<ChildDecisionRecord>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(pid) = parent_thread_id {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM child_decisions WHERE parent_thread_id = ?1 ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map(params![pid], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM child_decisions ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        }
        Ok(out)
    }

    pub fn list_decisions_for_account(
        &self,
        account_id: &str,
        parent_thread_id: Option<&str>,
    ) -> Result<Vec<ChildDecisionRecord>, AutomationError> {
        Ok(self
            .list_decisions(parent_thread_id)?
            .into_iter()
            .filter(|d| d.account_id.as_deref() == Some(account_id))
            .collect())
    }

    // -----------------------------------------------------------------------
    // P0 (4): Automatic CI, PR & Deployment Status Tracking
    // -----------------------------------------------------------------------

    pub fn register_watch(&self, req: RegisterWatchRequest) -> Result<DeliveryWatch, AutomationError> {
        let repo = req.repo.trim();
        if repo.is_empty() {
            return Err(AutomationError::InvalidInput(
                "repo and commit_sha are required to bind a delivery watch".into(),
            ));
        }
        let commit_sha = validate_commit_sha(&req.commit_sha)?;
        if req.plan_id.is_some() != req.plan_item_id.is_some() {
            return Err(AutomationError::InvalidInput(
                "plan_id and plan_item_id must both be specified when attaching a watch to a plan"
                    .into(),
            ));
        }

        let clamped_timeout = req.timeout_ms.clamp(1_000, MAX_WATCH_TIMEOUT_MS);
        let id = gen_id("wtc");
        let watch = DeliveryWatch {
            id: id.clone(),
            account_id: req.account_id.clone(),
            thread_id: req.thread_id.clone(),
            plan_id: req.plan_id.clone(),
            plan_item_id: req.plan_item_id.clone(),
            subtask_id: req.subtask_id,
            kind: req.kind,
            repo: repo.to_owned(),
            pr_number: req.pr_number,
            pr_url: req.pr_url.clone(),
            commit_sha: commit_sha.clone(),
            workflow: req.workflow.clone(),
            environment: req.environment.clone(),
            deployment_version: req.deployment_version,
            state: WatchState::Watching,
            // Read-only observation: NEVER grants merge, release, or production write authority.
            authority: ObservationAuthority::default(),
            failure_reason: None,
            log_url: None,
            next_step: None,
            timeout_at_ms: req.now_ms.saturating_add(clamped_timeout),
            retry_after_ms: None,
            rate_limit_hits: 0,
            continuation_count: 0,
            created_at_ms: req.now_ms,
            updated_at_ms: req.now_ms,
        };

        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // Validate and bind linked Plan ownership, thread, and non-terminal item BEFORE saving watch.
        if let (Some(pid), Some(iid)) = (&req.plan_id, &req.plan_item_id) {
            let mut plan = load_plan_row(&tx, pid)?
                .ok_or_else(|| AutomationError::PlanNotFound(pid.clone()))?;
            if plan.account_id != req.account_id || plan.thread_id != req.thread_id {
                return Err(AutomationError::PolicyRejected(format!(
                    "watch account/thread ({}/{}) does not match plan '{}' ({}/{})",
                    req.account_id, req.thread_id, plan.id, plan.account_id, plan.thread_id
                )));
            }
            if plan.confirmed_executions == 0
                || plan.status.is_terminal()
                || matches!(
                    plan.status,
                    PlanStatus::Draft | PlanStatus::RevisionRequested | PlanStatus::Paused
                )
            {
                return Err(AutomationError::InvalidState(format!(
                    "cannot attach delivery watch to plan '{}' in status {:?} (confirmed={})",
                    plan.id, plan.status, plan.confirmed_executions
                )));
            }
            let item = plan
                .items
                .iter_mut()
                .find(|i| &i.id == iid)
                .ok_or_else(|| AutomationError::PlanItemNotFound(iid.clone()))?;
            if matches!(
                item.stage,
                PlanItemStage::Done | PlanItemStage::Failed | PlanItemStage::Cancelled
            ) {
                return Err(AutomationError::InvalidState(format!(
                    "cannot attach delivery watch to terminal plan item '{}' in stage {:?}",
                    item.id, item.stage
                )));
            }
            item.stage = PlanItemStage::WaitingCi;
            item.external_wait = Some(ExternalWaitRef {
                kind: match req.kind {
                    WatchKind::Ci => "ci".into(),
                    WatchKind::Pr => "pr".into(),
                    WatchKind::Deployment => "deploy".into(),
                },
                watch_id: id.clone(),
                label: format!("{} ({})", req.workflow, short_commit_sha(&commit_sha)),
                commit_sha: Some(commit_sha),
                environment: Some(req.environment),
            });
            if let Some(pr_url) = req.pr_url {
                item.pr_url = Some(pr_url);
            }
            recompute_plan_status(&mut plan);
            plan.updated_at_ms = req.now_ms;
            save_plan_row(&tx, &plan)?;
        }

        save_watch_row(&tx, &watch)?;
        tx.commit()?;
        Ok(watch)
    }

    pub fn get_watch(&self, watch_id: &str) -> Result<Option<DeliveryWatch>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        load_watch_row(&conn, watch_id)
    }

    pub fn list_watches(&self, thread_id: Option<&str>) -> Result<Vec<DeliveryWatch>, AutomationError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(tid) = thread_id {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM delivery_watches WHERE thread_id = ?1 ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map(params![tid], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT record_json FROM delivery_watches ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for r in rows {
                out.push(serde_json::from_str(&r?)?);
            }
        }
        Ok(out)
    }

    pub fn list_watches_for_account(
        &self,
        account_id: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<DeliveryWatch>, AutomationError> {
        Ok(self
            .list_watches(thread_id)?
            .into_iter()
            .filter(|w| w.account_id == account_id)
            .collect())
    }

    pub fn cancel_watch(&self, watch_id: &str, now_ms: i64) -> Result<DeliveryWatch, AutomationError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut watch = load_watch_row(&tx, watch_id)?
            .ok_or_else(|| AutomationError::WatchNotFound(watch_id.into()))?;
        if watch.state == WatchState::Cancelled {
            tx.commit()?;
            return Ok(watch);
        }
        if watch.state.is_terminal() {
            return Err(AutomationError::InvalidState(format!(
                "cannot cancel terminal watch '{}' in state {:?}",
                watch.id, watch.state
            )));
        }
        watch.state = WatchState::Cancelled;
        watch.retry_after_ms = None;
        watch.updated_at_ms = now_ms;
        save_watch_row(&tx, &watch)?;

        // Clear only our own active wait on a non-terminal, non-paused owning Plan so the step
        // moves back to a continuable stage instead of remaining stuck in `WaitingCi`.
        // If the plan is `Paused`, keep it paused; `resume_plan` will reconcile this cancelled watch.
        if let (Some(pid), Some(iid)) = (&watch.plan_id, &watch.plan_item_id) {
            if let Some(mut plan) = load_plan_row(&tx, pid)? {
                let _ = iid;
                if apply_terminal_watch_to_plan(&mut plan, &watch) {
                    recompute_plan_status(&mut plan);
                    plan.updated_at_ms = now_ms;
                    save_plan_row(&tx, &plan)?;
                }
            }
        }

        tx.commit()?;
        Ok(watch)
    }

    /// Evaluates active watches against `now_ms`, transitioning overdue watches to `TimedOut`.
    pub fn check_watch_timeouts(&self, now_ms: i64) -> Result<Vec<DeliveryWatch>, AutomationError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let raws: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT record_json FROM delivery_watches
                 WHERE state IN ('watching', 'rate_limited') AND timeout_at_ms <= ?1",
            )?;
            let rows = stmt.query_map(params![now_ms], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut timed_out = Vec::new();
        for raw in raws {
            let mut w: DeliveryWatch = serde_json::from_str(&raw)?;
            w.state = WatchState::TimedOut;
            w.failure_reason = Some("状态等待超时".into());
            w.next_step = Some("检查工作流或部署平台日志后重试监听".into());
            w.updated_at_ms = now_ms;
            save_watch_row(&tx, &w)?;
            sync_watch_outcome_to_plan(&tx, &w, now_ms)?;
            timed_out.push(w);
        }
        tx.commit()?;
        Ok(timed_out)
    }

    /// Ingests a CI / PR / Deployment status event.
    /// Enforces commit SHA binding, repo/environment binding, replay deduplication, rate-limit
    /// backoff, read-only observation authority, and single-continuation semantics.
    pub fn ingest_status_event(
        &self,
        event: ExternalStatusEvent,
    ) -> Result<WatchEventOutcome, AutomationError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let mut watch = load_watch_row(&tx, &event.watch_id)?
            .ok_or_else(|| AutomationError::WatchNotFound(event.watch_id.clone()))?;

        if watch.state == WatchState::Cancelled {
            tx.commit()?;
            return Ok(WatchEventOutcome::IgnoredCancelled { watch });
        }

        // Strict repository, environment, workflow, and pinned deployment version binding
        // BEFORE deduplication insert, state mutation, or continuation.
        if event.repo != watch.repo {
            tx.commit()?;
            return Ok(WatchEventOutcome::IgnoredMismatch {
                reason: format!("repo mismatch: expected {}, got {}", watch.repo, event.repo),
            });
        }
        if event.environment != watch.environment {
            tx.commit()?;
            return Ok(WatchEventOutcome::IgnoredMismatch {
                reason: format!(
                    "environment mismatch: expected {}, got {}",
                    watch.environment, event.environment
                ),
            });
        }
        if !watch.workflow.is_empty() && event.workflow != watch.workflow {
            tx.commit()?;
            return Ok(WatchEventOutcome::IgnoredMismatch {
                reason: format!(
                    "workflow mismatch: expected {}, got {}",
                    watch.workflow, event.workflow
                ),
            });
        }
        if let Some(expected_ver) = watch.deployment_version.as_deref() {
            if event.deployment_version.as_deref() != Some(expected_ver) {
                tx.commit()?;
                return Ok(WatchEventOutcome::IgnoredMismatch {
                    reason: format!(
                        "deployment version mismatch: expected {expected_ver}, got {:?}",
                        event.deployment_version
                    ),
                });
            }
        }

        // Strict commit binding: an older commit's result can NEVER unblock a newer commit's wait!
        if event.commit_sha != watch.commit_sha {
            tx.commit()?;
            return Ok(WatchEventOutcome::IgnoredStaleCommit {
                expected_commit: watch.commit_sha,
                received_commit: event.commit_sha,
            });
        }

        // Replay deduplication on `event_id` AND terminal continuation guard.
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO delivery_events (event_id, watch_id, commit_sha, status, observed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                event.event_id,
                event.watch_id,
                event.commit_sha,
                serde_json::to_string(&event.status)?,
                event.observed_at_ms
            ],
        )?;
        if inserted == 0 || watch.continuation_count > 0 || watch.state.is_terminal() {
            tx.commit()?;
            return Ok(WatchEventOutcome::IgnoredDuplicate { watch });
        }

        if watch.deployment_version.is_none() {
            if let Some(ver) = event.deployment_version {
                watch.deployment_version = Some(ver);
            }
        }

        match event.status {
            ExternalEventStatus::Pending => {
                watch.state = WatchState::Watching;
                watch.retry_after_ms = None;
                watch.updated_at_ms = event.observed_at_ms;
                save_watch_row(&tx, &watch)?;
                tx.commit()?;
                Ok(WatchEventOutcome::StillWaiting {
                    watch,
                    retry_after_ms: None,
                })
            }
            ExternalEventStatus::RateLimited => {
                watch.state = WatchState::RateLimited;
                watch.rate_limit_hits += 1;
                let retry_ms = event
                    .retry_after_ms
                    .unwrap_or_else(|| 15_000 * (1i64 << watch.rate_limit_hits.min(4)))
                    .min(300_000);
                watch.retry_after_ms = Some(retry_ms);
                watch.updated_at_ms = event.observed_at_ms;
                save_watch_row(&tx, &watch)?;
                tx.commit()?;
                Ok(WatchEventOutcome::StillWaiting {
                    watch,
                    retry_after_ms: Some(retry_ms),
                })
            }
            ExternalEventStatus::Passed => {
                watch.state = WatchState::Passed;
                watch.retry_after_ms = None;
                watch.continuation_count = 1;
                watch.authority = ObservationAuthority::default();
                watch.log_url = event.log_url.or(watch.log_url);
                watch.next_step = Some(
                    event
                        .next_step
                        .unwrap_or_else(|| "检查已通过；如需合并或发布请单独授权确认".into()),
                );
                watch.updated_at_ms = event.observed_at_ms;
                save_watch_row(&tx, &watch)?;
                sync_watch_outcome_to_plan(&tx, &watch, event.observed_at_ms)?;
                let authority = watch.authority;
                tx.commit()?;
                Ok(WatchEventOutcome::ContinueOnce {
                    watch,
                    passed: true,
                    authority,
                })
            }
            ExternalEventStatus::Failed => {
                watch.state = WatchState::Failed;
                watch.retry_after_ms = None;
                watch.continuation_count = 1;
                watch.authority = ObservationAuthority::default();
                watch.failure_reason = Some(
                    event
                        .failure_reason
                        .unwrap_or_else(|| "工作流或部署检查失败".into()),
                );
                watch.log_url = event.log_url.or(watch.log_url);
                watch.next_step = Some(
                    event
                        .next_step
                        .unwrap_or_else(|| "查看失败日志并修复后重新提交".into()),
                );
                watch.updated_at_ms = event.observed_at_ms;
                save_watch_row(&tx, &watch)?;
                sync_watch_outcome_to_plan(&tx, &watch, event.observed_at_ms)?;
                let authority = watch.authority;
                tx.commit()?;
                Ok(WatchEventOutcome::ContinueOnce {
                    watch,
                    passed: false,
                    authority,
                })
            }
        }
    }
}

fn recompute_plan_status(plan: &mut PlanRecord) {
    if matches!(
        plan.status,
        PlanStatus::Cancelled | PlanStatus::Completed | PlanStatus::Paused | PlanStatus::RevisionRequested
    ) {
        return;
    }
    if plan.items.iter().any(|i| i.stage == PlanItemStage::WaitingUser) {
        plan.status = PlanStatus::WaitingUser;
    } else if plan
        .items
        .iter()
        .any(|i| i.stage == PlanItemStage::WaitingCi || i.external_wait.is_some())
    {
        plan.status = PlanStatus::WaitingExternal;
    } else if !plan.items.is_empty() && plan.items.iter().all(|i| i.stage == PlanItemStage::Done) {
        plan.status = PlanStatus::Completed;
    } else if plan.confirmed_executions > 0 {
        plan.status = PlanStatus::Running;
    } else if plan.status == PlanStatus::WaitingExternal {
        plan.status = PlanStatus::WaitingUser;
    }
}

/// Applies a terminal `DeliveryWatch` outcome to its linked Plan item if and only if:
/// - the watch matches the plan's `account_id`, `thread_id`, and `plan_item_id`,
/// - the plan is neither terminal nor paused,
/// - the plan item is non-terminal, AND
/// - the item's current `external_wait.watch_id` still equals `watch.id`.
fn apply_terminal_watch_to_plan(plan: &mut PlanRecord, watch: &DeliveryWatch) -> bool {
    let (Some(pid), Some(iid)) = (&watch.plan_id, &watch.plan_item_id) else {
        return false;
    };
    if &plan.id != pid || plan.account_id != watch.account_id || plan.thread_id != watch.thread_id {
        return false;
    }
    if plan.status.is_terminal() || plan.status == PlanStatus::Paused {
        return false;
    }
    if !watch.state.is_terminal() {
        return false;
    }
    let confirmed = plan.confirmed_executions > 0;
    let Some(item) = plan.items.iter_mut().find(|i| &i.id == iid) else {
        return false;
    };
    if matches!(
        item.stage,
        PlanItemStage::Done | PlanItemStage::Failed | PlanItemStage::Cancelled
    ) {
        return false;
    }
    let is_current_wait = item
        .external_wait
        .as_ref()
        .is_some_and(|w| w.watch_id == watch.id);
    if !is_current_wait {
        return false;
    }
    item.external_wait = None;
    match watch.state {
        WatchState::Passed => {
            item.stage = PlanItemStage::Done;
            item.progress = format!("{} 已通过（仅观察，不含合并/发布授权）", watch.workflow);
            item.outcome = Some(format!(
                "passed@{} ({})",
                short_commit_sha(&watch.commit_sha),
                watch.environment
            ));
        }
        WatchState::Failed | WatchState::TimedOut => {
            item.stage = PlanItemStage::WaitingUser;
            item.progress = watch
                .failure_reason
                .clone()
                .unwrap_or_else(|| "外部状态检查失败".into());
            item.outcome = watch.next_step.clone();
        }
        WatchState::Cancelled => {
            if item.stage == PlanItemStage::WaitingCi {
                item.stage = if confirmed || item.subtask_id.is_some() {
                    PlanItemStage::InProgress
                } else {
                    PlanItemStage::Planning
                };
                item.progress = format!("已取消 {} 监听，等待后续继续", watch.workflow);
            }
        }
        WatchState::Watching | WatchState::RateLimited => return false,
    }
    true
}

fn sync_watch_outcome_to_plan(
    conn: &Connection,
    watch: &DeliveryWatch,
    now_ms: i64,
) -> Result<(), AutomationError> {
    let Some(pid) = watch.plan_id.as_deref() else {
        return Ok(());
    };
    let Some(mut plan) = load_plan_row(conn, pid)? else {
        return Ok(());
    };
    if apply_terminal_watch_to_plan(&mut plan, watch) {
        recompute_plan_status(&mut plan);
        plan.updated_at_ms = now_ms;
        save_plan_row(conn, &plan)?;
    }
    Ok(())
}

fn save_plan_row(conn: &Connection, plan: &PlanRecord) -> Result<(), AutomationError> {
    let json = serde_json::to_string(plan)?;
    conn.execute(
        "INSERT INTO plans (id, account_id, thread_id, revision, status, record_json, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           revision = excluded.revision,
           status = excluded.status,
           record_json = excluded.record_json,
           updated_at_ms = excluded.updated_at_ms",
        params![
            plan.id,
            plan.account_id,
            plan.thread_id,
            plan.revision as i64,
            plan.status.as_str(),
            json,
            plan.created_at_ms,
            plan.updated_at_ms,
        ],
    )?;
    Ok(())
}

fn load_plan_row(conn: &Connection, plan_id: &str) -> Result<Option<PlanRecord>, AutomationError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record_json FROM plans WHERE id = ?1",
            params![plan_id],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        Some(s) => Ok(Some(serde_json::from_str(&s)?)),
        None => Ok(None),
    }
}

fn save_decision_row(conn: &Connection, rec: &ChildDecisionRecord) -> Result<(), AutomationError> {
    let json = serde_json::to_string(rec)?;
    let state_s = match rec.state {
        ChildDecisionState::ResolvedByParent => "resolved_by_parent",
        ChildDecisionState::PendingUser => "pending_user",
        ChildDecisionState::ResolvedByUser => "resolved_by_user",
        ChildDecisionState::Rejected => "rejected",
    };
    conn.execute(
        "INSERT INTO child_decisions (id, parent_thread_id, subtask_id, idempotency_key, state, record_json, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           state = excluded.state,
           record_json = excluded.record_json,
           updated_at_ms = excluded.updated_at_ms",
        params![
            rec.id,
            rec.parent_thread_id,
            rec.subtask_id,
            rec.idempotency_key,
            state_s,
            json,
            rec.created_at_ms,
            rec.updated_at_ms,
        ],
    )?;
    Ok(())
}

fn load_decision_row(
    conn: &Connection,
    decision_id: &str,
) -> Result<Option<ChildDecisionRecord>, AutomationError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record_json FROM child_decisions WHERE id = ?1",
            params![decision_id],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        Some(s) => Ok(Some(serde_json::from_str(&s)?)),
        None => Ok(None),
    }
}

fn load_decision_by_idempotency(
    conn: &Connection,
    key: &str,
) -> Result<Option<ChildDecisionRecord>, AutomationError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record_json FROM child_decisions WHERE idempotency_key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        Some(s) => Ok(Some(serde_json::from_str(&s)?)),
        None => Ok(None),
    }
}

fn save_watch_row(conn: &Connection, watch: &DeliveryWatch) -> Result<(), AutomationError> {
    let json = serde_json::to_string(watch)?;
    let state_s = match watch.state {
        WatchState::Watching => "watching",
        WatchState::RateLimited => "rate_limited",
        WatchState::Passed => "passed",
        WatchState::Failed => "failed",
        WatchState::TimedOut => "timed_out",
        WatchState::Cancelled => "cancelled",
    };
    conn.execute(
        "INSERT INTO delivery_watches (id, account_id, thread_id, plan_id, commit_sha, state, record_json, timeout_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
           state = excluded.state,
           record_json = excluded.record_json,
           timeout_at_ms = excluded.timeout_at_ms,
           updated_at_ms = excluded.updated_at_ms",
        params![
            watch.id,
            watch.account_id,
            watch.thread_id,
            watch.plan_id,
            watch.commit_sha,
            state_s,
            json,
            watch.timeout_at_ms,
            watch.updated_at_ms,
        ],
    )?;
    Ok(())
}

fn load_watch_row(
    conn: &Connection,
    watch_id: &str,
) -> Result<Option<DeliveryWatch>, AutomationError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record_json FROM delivery_watches WHERE id = ?1",
            params![watch_id],
            |r| r.get(0),
        )
        .optional()?;
    match raw {
        Some(s) => Ok(Some(serde_json::from_str(&s)?)),
        None => Ok(None),
    }
}
