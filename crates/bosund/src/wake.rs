//! Durable Wake timers, resumable execution, Cron schedules, and authenticated Webhooks.
//!
//! Backed by SQLite WAL (`automation.sqlite`) so scheduled wakes, offline misfire recovery,
//! cron triggers, and webhook replay protection survive browser closes and daemon restarts.

use chrono::{Datelike, DateTime, FixedOffset, NaiveDate, TimeZone, Timelike, Weekday};
use hmac::{Hmac, Mac};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
use std::path::Path;
use std::sync::Mutex;
use thiserror::Error;

use crate::crypto::{base32_encode, random_bytes};
use crate::protocol::PermissionMode;

type HmacSha256 = Hmac<Sha256>;

/// Minimum allowed recurring check / loop interval (5 seconds) to prevent runaway loops.
pub const DEFAULT_MIN_INTERVAL_MS: i64 = 5_000;
/// Default maximum retries before a failing wake job transitions to `exhausted`.
pub const DEFAULT_MAX_RETRIES: u32 = 5;
/// Maximum allowed clock skew for authenticated webhook timestamps (5 minutes).
pub const WEBHOOK_TIMESTAMP_WINDOW_MS: i64 = 300_000;
/// Upper bound on an explicitly authorized Wake continuation prompt (32 KiB).
pub const MAX_CONTINUATION_PROMPT_BYTES: usize = 32 * 1024;

#[derive(Debug, Error)]
pub enum WakeError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid schedule input: {0}")]
    InvalidInput(String),
    #[error("wake job not found: {0}")]
    NotFound(String),
    #[error("illegal wake state transition: {0}")]
    InvalidState(String),
    #[error("webhook binding not found: {0}")]
    WebhookNotFound(String),
    #[error("webhook authentication failed: {0}")]
    WebhookUnauthorized(String),
    #[error("webhook rate limited: {0}")]
    WebhookRateLimited(String),
    #[error("policy rejected: {0}")]
    PolicyRejected(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeKind {
    At,
    Delay,
    NextCheck,
    Cron,
    CiWait,
}

impl WakeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::At => "at",
            Self::Delay => "delay",
            Self::NextCheck => "next_check",
            Self::Cron => "cron",
            Self::CiWait => "ci_wait",
        }
    }

    fn from_db(s: &str) -> Self {
        match s {
            "at" => Self::At,
            "delay" => Self::Delay,
            "next_check" => Self::NextCheck,
            "cron" => Self::Cron,
            "ci_wait" => Self::CiWait,
            _ => Self::At,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeState {
    Scheduled,
    WaitingOnline,
    Running,
    Paused,
    Completed,
    Cancelled,
    Exhausted,
}

impl WakeState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::WaitingOnline => "waiting_online",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::Exhausted => "exhausted",
        }
    }

    fn from_db(s: &str) -> Self {
        match s {
            "scheduled" => Self::Scheduled,
            "waiting_online" => Self::WaitingOnline,
            "running" => Self::Running,
            "paused" => Self::Paused,
            "completed" => Self::Completed,
            "cancelled" => Self::Cancelled,
            "exhausted" => Self::Exhausted,
            _ => Self::Cancelled,
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Exhausted)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MisfirePolicy {
    /// When a machine returns from sleep/offline, coalesce all missed intervals into at most one run.
    #[default]
    CoalesceOnce,
    /// Skip missed intervals and advance strictly to the next future slot.
    Skip,
}

impl MisfirePolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CoalesceOnce => "coalesce_once",
            Self::Skip => "skip",
        }
    }

    fn from_db(s: &str) -> Self {
        match s {
            "skip" => Self::Skip,
            _ => Self::CoalesceOnce,
        }
    }
}

/// Execution contract for a Wake job: strictly separates notify-only reminders/webhooks
/// from explicitly client-authorized continuation turns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeAction {
    /// Emits a durable signed thread notice only; NEVER enqueues or executes a runtime turn.
    #[default]
    NotifyOnly,
    /// Explicitly authorized by an active client device: durably hands off a pre-authorized
    /// continuation prompt to the target thread's FIFO queue/runtime within live caps.
    ContinueThread,
}

impl WakeAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotifyOnly => "notify_only",
            Self::ContinueThread => "continue_thread",
        }
    }

    fn from_db(s: &str) -> Self {
        match s {
            "continue_thread" => Self::ContinueThread,
            _ => Self::NotifyOnly,
        }
    }
}

/// Structured execution disposition recorded on `wake_runs` and `wake_jobs` by `tick_automation`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WakeRunDisposition {
    /// Notify-only wake emitted a durable signed thread notice.
    Notified,
    /// Authorized continuation was durably handed off to the thread queue.
    Queued { queue_item_id: String },
    /// Live policy, owner revocation, scope, permission cap, or cancellation blocked execution.
    Blocked {
        reason: String,
        retryable: bool,
        terminal: bool,
    },
    /// Required runtime or queue capability is unavailable/unsupported on this machine.
    Unsupported { reason: String },
    /// Transient execution/storage failure (retried with bounded backoff up to `max_retries`).
    Failed { error: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeJob {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub machine_id: String,
    pub title: String,
    pub kind: WakeKind,
    #[serde(default)]
    pub action: WakeAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_prompt: Option<String>,
    pub state: WakeState,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron_expr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_ms: Option<i64>,
    pub misfire_policy: MisfirePolicy,
    pub retry_count: u32,
    pub max_retries: u32,
    pub min_interval_ms: i64,
    pub revision: u64,
    pub idempotency_key: String,
    pub permission_mode: PermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_handoff_key: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeRunRecord {
    pub run_id: String,
    pub job_id: String,
    pub dedup_key: String,
    pub scheduled_for_ms: i64,
    pub fired_at_ms: i64,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedWake {
    pub job: WakeJob,
    pub run_id: String,
    pub dedup_key: String,
    /// Stable per-occurrence queue handoff key preserved across crash recovery until finalized,
    /// ensuring exactly-once durable handoff even if the daemon crashes before `finish_run`.
    pub handoff_key: String,
    pub scheduled_for_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ScheduleWakeRequest {
    pub account_id: String,
    pub thread_id: String,
    pub machine_id: String,
    pub title: String,
    pub kind: WakeKind,
    pub action: WakeAction,
    pub owner_device_id: Option<String>,
    pub continuation_prompt: Option<String>,
    pub timezone: String,
    pub run_at_ms: Option<i64>,
    pub delay_ms: Option<i64>,
    pub interval_ms: Option<i64>,
    pub cron_expr: Option<String>,
    pub misfire_policy: MisfirePolicy,
    pub max_retries: Option<u32>,
    pub min_interval_ms: Option<i64>,
    pub idempotency_key: Option<String>,
    pub permission_mode: PermissionMode,
    pub machine_cap: PermissionMode,
    pub project_id: Option<String>,
    pub payload: Value,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookBinding {
    pub id: String,
    pub account_id: String,
    pub name: String,
    pub thread_id: String,
    pub machine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub permission_mode: PermissionMode,
    pub allowed_events: Vec<String>,
    pub paused: bool,
    pub rate_limit_per_min: u32,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookDeliveryRecord {
    pub delivery_id: String,
    pub binding_id: String,
    pub event_type: String,
    pub received_at_ms: i64,
    pub status: String,
    pub summary: String,
}

#[derive(Debug, Clone)]
pub struct CreateWebhookRequest {
    pub account_id: String,
    pub name: String,
    pub thread_id: String,
    pub machine_id: String,
    pub project_id: Option<String>,
    pub permission_mode: PermissionMode,
    pub machine_cap: PermissionMode,
    pub allowed_events: Vec<String>,
    pub secret: String,
    pub rate_limit_per_min: u32,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboundWebhookRequest<'a> {
    pub binding_id: &'a str,
    pub delivery_id: &'a str,
    pub event_type: &'a str,
    pub timestamp_ms: i64,
    pub signature_header: &'a str,
    pub raw_body: &'a [u8],
    pub now_ms: i64,
    pub machine_cap: PermissionMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum WebhookIngestResult {
    Accepted {
        delivery_id: String,
        wake_job: WakeJob,
    },
    Duplicate {
        delivery_id: String,
    },
}

// ---------------------------------------------------------------------------
// Timezone Offset & 5-Field Cron Parser (Zero external tz crate needed)
// ---------------------------------------------------------------------------

/// Validates a timezone name or fixed UTC offset (`UTC`, `±HH:MM`, or common IANA zones).
pub fn validate_timezone(tz: &str) -> Result<String, WakeError> {
    let trimmed = tz.trim();
    if trimmed.is_empty() {
        return Err(WakeError::InvalidInput("timezone cannot be empty".into()));
    }
    let _ = timezone_offset_secs_at(trimmed, 0)?;
    Ok(trimmed.to_owned())
}

/// Computes the UTC offset in seconds for `tz` at a given UTC unix timestamp (seconds),
/// including standard US/EU DST transition rules for named zones.
pub fn timezone_offset_secs_at(tz: &str, utc_secs: i64) -> Result<i32, WakeError> {
    let trimmed = tz.trim();
    if trimmed.eq_ignore_ascii_case("UTC")
        || trimmed.eq_ignore_ascii_case("Etc/UTC")
        || trimmed == "Z"
    {
        return Ok(0);
    }

    // Parse fixed offset `±HH:MM`
    if (trimmed.starts_with('+') || trimmed.starts_with('-')) && trimmed.len() == 6 {
        let sign = if trimmed.starts_with('-') { -1 } else { 1 };
        let parts: Vec<&str> = trimmed[1..].split(':').collect();
        if parts.len() == 2 {
            let h: i32 = parts[0]
                .parse()
                .map_err(|_| WakeError::InvalidInput(format!("invalid timezone '{tz}'")))?;
            let m: i32 = parts[1]
                .parse()
                .map_err(|_| WakeError::InvalidInput(format!("invalid timezone '{tz}'")))?;
            if (0..=14).contains(&h) && (0..=59).contains(&m) {
                return Ok(sign * (h * 3600 + m * 60));
            }
        }
    }

    match trimmed {
        "Asia/Shanghai" | "Asia/Singapore" | "Asia/Hong_Kong" | "Asia/Taipei" => Ok(8 * 3600),
        "Asia/Tokyo" | "Asia/Seoul" => Ok(9 * 3600),
        "Asia/Kolkata" => Ok(5 * 3600 + 30 * 60),
        "America/New_York" => Ok(if is_us_dst(utc_secs, -5) {
            -4 * 3600
        } else {
            -5 * 3600
        }),
        "America/Chicago" => Ok(if is_us_dst(utc_secs, -6) {
            -5 * 3600
        } else {
            -6 * 3600
        }),
        "America/Denver" => Ok(if is_us_dst(utc_secs, -7) {
            -6 * 3600
        } else {
            -7 * 3600
        }),
        "America/Los_Angeles" => Ok(if is_us_dst(utc_secs, -8) {
            -7 * 3600
        } else {
            -8 * 3600
        }),
        "Europe/London" => Ok(if is_eu_dst(utc_secs) { 3600 } else { 0 }),
        "Europe/Berlin" | "Europe/Paris" => Ok(if is_eu_dst(utc_secs) {
            2 * 3600
        } else {
            3600
        }),
        _ => Err(WakeError::InvalidInput(format!(
            "unsupported timezone '{tz}' (use UTC, ±HH:MM, or standard IANA zone)"
        ))),
    }
}

fn nth_weekday_of_month(year: i32, month: u32, weekday: Weekday, n: u32) -> NaiveDate {
    let first = NaiveDate::from_ymd_opt(year, month, 1).unwrap();
    let offset = (weekday.num_days_from_sunday() as i32
        - first.weekday().num_days_from_sunday() as i32)
        .rem_euclid(7) as u32;
    let day = 1 + offset + (n - 1) * 7;
    NaiveDate::from_ymd_opt(year, month, day).unwrap()
}

fn last_sunday_of_month(year: i32, month: u32) -> NaiveDate {
    let next_month_first = if month == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1).unwrap()
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1).unwrap()
    };
    let last_day = next_month_first.pred_opt().unwrap();
    let back = last_day.weekday().num_days_from_sunday();
    NaiveDate::from_ymd_opt(year, month, last_day.day() - back).unwrap()
}

fn is_us_dst(utc_secs: i64, std_offset_hours: i64) -> bool {
    let Some(dt) = DateTime::from_timestamp(utc_secs, 0) else {
        return false;
    };
    let year = dt.year();
    // US DST: 2nd Sunday of March 02:00 local standard time -> 1st Sunday of November 02:00 local daylight time
    let start_date = nth_weekday_of_month(year, 3, Weekday::Sun, 2);
    let end_date = nth_weekday_of_month(year, 11, Weekday::Sun, 1);
    let start_utc = start_date.and_hms_opt(2, 0, 0).unwrap().and_utc().timestamp()
        - std_offset_hours * 3600;
    let end_utc = end_date.and_hms_opt(2, 0, 0).unwrap().and_utc().timestamp()
        - (std_offset_hours + 1) * 3600;
    utc_secs >= start_utc && utc_secs < end_utc
}

fn is_eu_dst(utc_secs: i64) -> bool {
    let Some(dt) = DateTime::from_timestamp(utc_secs, 0) else {
        return false;
    };
    let year = dt.year();
    // EU DST: Last Sunday of March 01:00 UTC -> Last Sunday of October 01:00 UTC
    let start_date = last_sunday_of_month(year, 3);
    let end_date = last_sunday_of_month(year, 10);
    let start_utc = start_date.and_hms_opt(1, 0, 0).unwrap().and_utc().timestamp();
    let end_utc = end_date.and_hms_opt(1, 0, 0).unwrap().and_utc().timestamp();
    utc_secs >= start_utc && utc_secs < end_utc
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCron {
    minutes: BTreeSet<u32>,
    hours: BTreeSet<u32>,
    days_of_month: BTreeSet<u32>,
    months: BTreeSet<u32>,
    days_of_week: BTreeSet<u32>, // 0 = Sunday .. 6 = Saturday
    dom_wildcard: bool,
    dow_wildcard: bool,
}

fn parse_cron_field(raw: &str, min: u32, max: u32, allow_seven_sun: bool) -> Result<(BTreeSet<u32>, bool), WakeError> {
    let mut set = BTreeSet::new();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WakeError::InvalidInput("empty cron field".into()));
    }
    let wildcard = trimmed == "*";
    for part in trimmed.split(',') {
        let (range_part, step) = if let Some((left, right)) = part.split_once('/') {
            let s: u32 = right
                .parse()
                .map_err(|_| WakeError::InvalidInput(format!("invalid cron step '{part}'")))?;
            if s == 0 {
                return Err(WakeError::InvalidInput("cron step must be >= 1".into()));
            }
            (left, s)
        } else {
            (part, 1)
        };

        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let lo: u32 = a
                .parse()
                .map_err(|_| WakeError::InvalidInput(format!("invalid cron range '{part}'")))?;
            let hi: u32 = b
                .parse()
                .map_err(|_| WakeError::InvalidInput(format!("invalid cron range '{part}'")))?;
            if lo > hi {
                return Err(WakeError::InvalidInput(format!("cron range inverted '{part}'")));
            }
            (lo, hi)
        } else {
            let val: u32 = range_part
                .parse()
                .map_err(|_| WakeError::InvalidInput(format!("invalid cron value '{part}'")))?;
            (val, val)
        };

        let upper_allowed = if allow_seven_sun { 7 } else { max };
        if start < min || end > upper_allowed {
            return Err(WakeError::InvalidInput(format!(
                "cron value '{part}' out of range {min}..={upper_allowed}"
            )));
        }

        let mut v = start;
        while v <= end {
            let norm = if allow_seven_sun && v == 7 { 0 } else { v };
            set.insert(norm);
            v = v.saturating_add(step);
        }
    }
    if set.is_empty() {
        return Err(WakeError::InvalidInput(format!(
            "cron field '{raw}' matched no values"
        )));
    }
    Ok((set, wildcard))
}

/// Parses a standard 5-field cron expression (`minute hour dom month dow`).
pub fn parse_cron_expr(expr: &str) -> Result<ParsedCron, WakeError> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(WakeError::InvalidInput(format!(
            "cron expression must have 5 fields (min hour dom month dow), got {}",
            fields.len()
        )));
    }
    let (minutes, _) = parse_cron_field(fields[0], 0, 59, false)?;
    let (hours, _) = parse_cron_field(fields[1], 0, 23, false)?;
    let (days_of_month, dom_wildcard) = parse_cron_field(fields[2], 1, 31, false)?;
    let (months, _) = parse_cron_field(fields[3], 1, 12, false)?;
    let (days_of_week, dow_wildcard) = parse_cron_field(fields[4], 0, 6, true)?;
    Ok(ParsedCron {
        minutes,
        hours,
        days_of_month,
        months,
        days_of_week,
        dom_wildcard,
        dow_wildcard,
    })
}

/// Computes the next UTC millisecond timestamp strictly after `after_ms` that matches `cron` in `timezone`.
pub fn next_cron_trigger_ms(expr: &str, timezone: &str, after_ms: i64) -> Result<i64, WakeError> {
    let parsed = parse_cron_expr(expr)?;
    let _ = validate_timezone(timezone)?;

    // Start at the next whole minute strictly after `after_ms`.
    let mut candidate_secs = ((after_ms / 60_000) + 1) * 60;
    // Search up to 4 years of minutes (leap years handled cleanly).
    let max_secs = candidate_secs + 4 * 366 * 86_400;

    while candidate_secs <= max_secs {
        let offset_secs = timezone_offset_secs_at(timezone, candidate_secs)?;
        let offset = FixedOffset::east_opt(offset_secs)
            .ok_or_else(|| WakeError::InvalidInput("invalid timezone offset".into()))?;
        let local = offset
            .timestamp_opt(candidate_secs, 0)
            .single()
            .ok_or_else(|| WakeError::InvalidInput("ambiguous timestamp".into()))?;

        if !parsed.months.contains(&local.month()) {
            // Jump to the start of next month (minus a small DST cushion)
            let next_month = if local.month() == 12 {
                NaiveDate::from_ymd_opt(local.year() + 1, 1, 1).unwrap()
            } else {
                NaiveDate::from_ymd_opt(local.year(), local.month() + 1, 1).unwrap()
            };
            let approx = next_month.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp()
                - offset_secs as i64
                - 3600;
            candidate_secs = (candidate_secs + 60).max(approx);
            continue;
        }

        let dom_match = parsed.days_of_month.contains(&local.day());
        let dow_match = parsed
            .days_of_week
            .contains(&local.weekday().num_days_from_sunday());
        let day_ok = match (parsed.dom_wildcard, parsed.dow_wildcard) {
            (true, true) => true,
            (true, false) => dow_match,
            (false, true) => dom_match,
            (false, false) => dom_match || dow_match,
        };
        if !day_ok {
            // Advance by up to remaining minutes in day (keeping 2h cushion for DST fall-back)
            let rem_mins = ((23 - local.hour()) * 60 + (60 - local.minute())) as i64;
            let step = (rem_mins.saturating_sub(120)).max(1) * 60;
            candidate_secs += step;
            continue;
        }

        if !parsed.hours.contains(&local.hour()) {
            let rem_mins = (60 - local.minute()) as i64;
            candidate_secs += rem_mins.max(1) * 60;
            continue;
        }

        if parsed.minutes.contains(&local.minute()) {
            return Ok(candidate_secs * 1_000);
        }

        candidate_secs += 60;
    }

    Err(WakeError::InvalidInput(format!(
        "cron expression '{expr}' has no trigger within 4 years"
    )))
}

// ---------------------------------------------------------------------------
// Authenticated Webhook Signature Helper
// ---------------------------------------------------------------------------

/// Computes `sha256=<lowercase hex>` HMAC-SHA256 signature for `timestamp_ms.raw_body`.
pub fn sign_webhook_payload(secret: &str, timestamp_ms: i64, raw_body: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(timestamp_ms.to_string().as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    let digest = mac.finalize().into_bytes();
    format!("sha256={}", hex_encode(&digest))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn gen_prefixed_id(prefix: &str) -> String {
    let rnd = random_bytes::<10>();
    format!("{prefix}_{}", base32_encode(&rnd))
}

fn hash_secret_preview(secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(secret.as_bytes());
    hex_encode(&hasher.finalize()[..8])
}

// ---------------------------------------------------------------------------
// Durable Wake + Cron + Webhook Store (SQLite WAL)
// ---------------------------------------------------------------------------

pub struct WakeSchedulerStore {
    conn: Mutex<Connection>,
}

impl WakeSchedulerStore {
    pub fn open(path: &Path) -> Result<Self, WakeError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, WakeError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self, WakeError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -8000;
             PRAGMA journal_size_limit = 33554432;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;

             CREATE TABLE IF NOT EXISTS wake_jobs (
               id                  TEXT PRIMARY KEY,
               account_id          TEXT NOT NULL,
               thread_id           TEXT NOT NULL,
               machine_id          TEXT NOT NULL,
               title               TEXT NOT NULL,
               kind                TEXT NOT NULL,
               state               TEXT NOT NULL,
               timezone            TEXT NOT NULL,
               cron_expr           TEXT,
               next_run_at_ms      INTEGER,
               interval_ms         INTEGER,
               misfire_policy      TEXT NOT NULL,
               retry_count         INTEGER NOT NULL DEFAULT 0,
               max_retries         INTEGER NOT NULL DEFAULT 5,
               min_interval_ms     INTEGER NOT NULL DEFAULT 5000,
               revision            INTEGER NOT NULL DEFAULT 1,
               idempotency_key     TEXT NOT NULL UNIQUE,
               permission_mode     TEXT NOT NULL,
               project_id          TEXT,
               payload_json        TEXT NOT NULL,
               last_fired_at_ms    INTEGER,
               last_error          TEXT,
               created_at_ms       INTEGER NOT NULL,
               updated_at_ms       INTEGER NOT NULL,
               action              TEXT NOT NULL DEFAULT 'notify_only',
               owner_device_id     TEXT,
               continuation_prompt TEXT,
               current_handoff_key TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_wake_jobs_due
               ON wake_jobs(state, next_run_at_ms);
             CREATE INDEX IF NOT EXISTS idx_wake_jobs_machine
               ON wake_jobs(machine_id, state);
             CREATE INDEX IF NOT EXISTS idx_wake_jobs_thread
               ON wake_jobs(thread_id, updated_at_ms DESC);

             CREATE TABLE IF NOT EXISTS wake_runs (
               run_id           TEXT PRIMARY KEY,
               job_id           TEXT NOT NULL REFERENCES wake_jobs(id) ON DELETE CASCADE,
               dedup_key        TEXT NOT NULL UNIQUE,
               scheduled_for_ms INTEGER NOT NULL,
               fired_at_ms      INTEGER NOT NULL,
               status           TEXT NOT NULL,
               outcome          TEXT,
               error            TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_wake_runs_job
               ON wake_runs(job_id, fired_at_ms DESC);

             CREATE TABLE IF NOT EXISTS webhook_bindings (
               id                  TEXT PRIMARY KEY,
               account_id          TEXT NOT NULL,
               name                TEXT NOT NULL,
               thread_id           TEXT NOT NULL,
               machine_id          TEXT NOT NULL,
               project_id          TEXT,
               permission_mode     TEXT NOT NULL,
               allowed_events_json TEXT NOT NULL,
               secret              TEXT NOT NULL,
               secret_digest       TEXT NOT NULL,
               paused              INTEGER NOT NULL DEFAULT 0,
               rate_limit_per_min  INTEGER NOT NULL DEFAULT 30,
               created_at_ms       INTEGER NOT NULL,
               updated_at_ms       INTEGER NOT NULL
             );

             CREATE TABLE IF NOT EXISTS webhook_deliveries (
               delivery_id    TEXT PRIMARY KEY,
               binding_id     TEXT NOT NULL REFERENCES webhook_bindings(id) ON DELETE CASCADE,
               event_type     TEXT NOT NULL,
               received_at_ms INTEGER NOT NULL,
               status         TEXT NOT NULL,
               summary        TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_rate
               ON webhook_deliveries(binding_id, received_at_ms DESC);",
        )?;
        Self::ensure_wake_column(&conn, "action", "TEXT NOT NULL DEFAULT 'notify_only'")?;
        Self::ensure_wake_column(&conn, "owner_device_id", "TEXT")?;
        Self::ensure_wake_column(&conn, "continuation_prompt", "TEXT")?;
        Self::ensure_wake_column(&conn, "current_handoff_key", "TEXT")?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn ensure_wake_column(conn: &Connection, col: &str, def: &str) -> Result<(), WakeError> {
        let mut stmt = conn.prepare("PRAGMA table_info(wake_jobs)")?;
        let exists = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .any(|name| name == col);
        if !exists {
            conn.execute(&format!("ALTER TABLE wake_jobs ADD COLUMN {col} {def}"), [])?;
        }
        Ok(())
    }

    pub fn checkpoint_truncate(&self) -> Result<(), WakeError> {
        let conn = self.conn.lock().unwrap();
        let _: (i64, i64, i64) = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
        Ok(())
    }

    /// Schedules a durable Wake or Cron job. Deduplicates atomically by `idempotency_key`.
    pub fn schedule_wake(&self, req: ScheduleWakeRequest) -> Result<WakeJob, WakeError> {
        let conn = self.conn.lock().unwrap();
        schedule_wake_with_conn(&conn, req)
    }

    pub fn get_job(&self, job_id: &str) -> Result<Option<WakeJob>, WakeError> {
        let conn = self.conn.lock().unwrap();
        query_job(&conn, job_id)
    }

    pub fn list_jobs(&self, thread_id: Option<&str>) -> Result<Vec<WakeJob>, WakeError> {
        let conn = self.conn.lock().unwrap();
        let mut jobs = Vec::new();
        if let Some(tid) = thread_id {
            let mut stmt = conn.prepare(&format!(
                "SELECT {WAKE_JOB_COLUMNS} FROM wake_jobs WHERE thread_id = ?1 ORDER BY updated_at_ms DESC"
            ))?;
            let rows = stmt.query_map(params![tid], row_to_job)?;
            for r in rows {
                jobs.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(&format!(
                "SELECT {WAKE_JOB_COLUMNS} FROM wake_jobs ORDER BY COALESCE(next_run_at_ms, 9223372036854775807) ASC, updated_at_ms DESC"
            ))?;
            let rows = stmt.query_map([], row_to_job)?;
            for r in rows {
                jobs.push(r?);
            }
        }
        Ok(jobs)
    }

    pub fn list_runs(&self, job_id: &str, limit: usize) -> Result<Vec<WakeRunRecord>, WakeError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT run_id, job_id, dedup_key, scheduled_for_ms, fired_at_ms, status, outcome, error
             FROM wake_runs WHERE job_id = ?1 ORDER BY fired_at_ms DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![job_id, limit as i64], |r| {
            Ok(WakeRunRecord {
                run_id: r.get(0)?,
                job_id: r.get(1)?,
                dedup_key: r.get(2)?,
                scheduled_for_ms: r.get(3)?,
                fired_at_ms: r.get(4)?,
                status: r.get(5)?,
                outcome: r.get(6)?,
                error: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_jobs_for_account(
        &self,
        account_id: &str,
        thread_id: Option<&str>,
    ) -> Result<Vec<WakeJob>, WakeError> {
        Ok(self
            .list_jobs(thread_id)?
            .into_iter()
            .filter(|j| j.account_id == account_id)
            .collect())
    }

    /// Reconciles in-flight `running` wakes after an unclean daemon restart:
    /// marks orphaned runs interrupted and returns resumable jobs to `scheduled` (counting against `max_retries`).
    pub fn recover_after_restart(&self, now_ms: i64) -> Result<usize, WakeError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE wake_runs SET status = 'interrupted', error = COALESCE(error, 'daemon_restart')
             WHERE status = 'running'",
            [],
        )?;
        let recovered = tx.execute(
            "UPDATE wake_jobs
             SET retry_count = retry_count + 1,
                 state = CASE WHEN retry_count + 1 > max_retries THEN 'exhausted' ELSE 'scheduled' END,
                 next_run_at_ms = CASE WHEN retry_count + 1 > max_retries THEN NULL ELSE ?1 END,
                 last_error = COALESCE(last_error, 'recovered_after_daemon_restart'),
                 revision = revision + 1,
                 updated_at_ms = ?1
             WHERE state = 'running'",
            params![now_ms],
        )?;
        tx.commit()?;
        Ok(recovered)
    }

    pub fn pause_job(&self, job_id: &str, now_ms: i64) -> Result<WakeJob, WakeError> {
        let conn = self.conn.lock().unwrap();
        let job = query_job(&conn, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;
        if job.state.is_terminal() {
            return Err(WakeError::InvalidState(format!(
                "cannot pause terminal job in state {:?}",
                job.state
            )));
        }
        conn.execute(
            "UPDATE wake_jobs SET state = 'paused', revision = revision + 1, updated_at_ms = ?2 WHERE id = ?1",
            params![job_id, now_ms],
        )?;
        query_job(&conn, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))
    }

    pub fn resume_job(&self, job_id: &str, now_ms: i64) -> Result<WakeJob, WakeError> {
        let conn = self.conn.lock().unwrap();
        let job = query_job(&conn, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;
        if job.state != WakeState::Paused && job.state != WakeState::WaitingOnline {
            return Err(WakeError::InvalidState(format!(
                "cannot resume job in state {:?}",
                job.state
            )));
        }
        let next_ms = if job.kind == WakeKind::Cron {
            let expr = job.cron_expr.as_deref().unwrap_or("* * * * *");
            if let Some(prev) = job.next_run_at_ms {
                if prev > now_ms {
                    Some(prev)
                } else {
                    Some(next_cron_trigger_ms(expr, &job.timezone, now_ms)?)
                }
            } else {
                Some(next_cron_trigger_ms(expr, &job.timezone, now_ms)?)
            }
        } else {
            Some(job.next_run_at_ms.unwrap_or(now_ms).max(now_ms))
        };

        conn.execute(
            "UPDATE wake_jobs
             SET state = 'scheduled', next_run_at_ms = ?2, revision = revision + 1, updated_at_ms = ?3
             WHERE id = ?1",
            params![job_id, next_ms, now_ms],
        )?;
        query_job(&conn, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))
    }

    pub fn cancel_job(&self, job_id: &str, now_ms: i64) -> Result<WakeJob, WakeError> {
        let conn = self.conn.lock().unwrap();
        let job = query_job(&conn, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;
        if job.state == WakeState::Cancelled {
            return Ok(job);
        }
        if job.state.is_terminal() {
            return Err(WakeError::InvalidState(format!(
                "cannot cancel terminal job in state {:?}",
                job.state
            )));
        }
        conn.execute(
            "UPDATE wake_jobs
             SET state = 'cancelled', next_run_at_ms = NULL, current_handoff_key = NULL, revision = revision + 1, updated_at_ms = ?2
             WHERE id = ?1",
            params![job_id, now_ms],
        )?;
        query_job(&conn, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))
    }

    pub fn cancel_jobs_for_thread(&self, thread_id: &str, now_ms: i64) -> Result<usize, WakeError> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE wake_jobs
             SET state = 'cancelled', next_run_at_ms = NULL, current_handoff_key = NULL, revision = revision + 1, updated_at_ms = ?2
             WHERE thread_id = ?1 AND state NOT IN ('completed', 'cancelled', 'exhausted')",
            params![thread_id, now_ms],
        )?;
        Ok(changed)
    }

    pub fn delete_job(&self, job_id: &str) -> Result<bool, WakeError> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute("DELETE FROM wake_jobs WHERE id = ?1", params![job_id])?;
        Ok(rows > 0)
    }

    /// Marks due scheduled wakes on an offline/sleeping machine as `waiting_online`.
    pub fn mark_machine_offline_waits(&self, machine_id: &str, now_ms: i64) -> Result<usize, WakeError> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE wake_jobs
             SET state = 'waiting_online', revision = revision + 1, updated_at_ms = ?2
             WHERE machine_id = ?1 AND state = 'scheduled' AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?2",
            params![machine_id, now_ms],
        )?;
        Ok(changed)
    }

    /// Reconciles waiting/misfired jobs when a machine wakes from sleep or comes back online.
    /// Per `MisfirePolicy::CoalesceOnce`, missed occurrences collapse into ONE compensated firing at `now_ms`.
    pub fn on_machine_online(&self, machine_id: &str, now_ms: i64) -> Result<Vec<WakeJob>, WakeError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut candidates = Vec::new();
        {
            let mut stmt = tx.prepare(&format!(
                "SELECT {WAKE_JOB_COLUMNS}
                 FROM wake_jobs
                 WHERE machine_id = ?1
                   AND (state = 'waiting_online' OR (state = 'scheduled' AND next_run_at_ms IS NOT NULL AND next_run_at_ms < ?2))"
            ))?;
            let rows = stmt.query_map(params![machine_id, now_ms], row_to_job)?;
            for r in rows {
                candidates.push(r?);
            }
        }

        let mut updated = Vec::new();
        for job in candidates {
            let next_run = match job.misfire_policy {
                MisfirePolicy::CoalesceOnce => Some(now_ms),
                MisfirePolicy::Skip => match job.kind {
                    WakeKind::Cron => {
                        let expr = job.cron_expr.as_deref().unwrap_or("* * * * *");
                        Some(next_cron_trigger_ms(expr, &job.timezone, now_ms)?)
                    }
                    WakeKind::NextCheck => {
                        Some(now_ms.saturating_add(job.interval_ms.unwrap_or(job.min_interval_ms)))
                    }
                    _ => None,
                },
            };
            let next_state = if next_run.is_some() {
                "scheduled"
            } else {
                "completed"
            };
            tx.execute(
                "UPDATE wake_jobs
                 SET state = ?2, next_run_at_ms = ?3, revision = revision + 1, updated_at_ms = ?4
                 WHERE id = ?1",
                params![job.id, next_state, next_run, now_ms],
            )?;
            if let Some(j) = query_job(&tx, &job.id)? {
                updated.push(j);
            }
        }
        tx.commit()?;
        Ok(updated)
    }

    /// Atomically claims due jobs for `machine_id` (if online).
    /// Respects loop-frequency minimum interval, prevents duplicate execution via `wake_runs.dedup_key`,
    /// and never claims cancelled or paused jobs.
    pub fn claim_due_jobs(
        &self,
        machine_id: &str,
        machine_online: bool,
        now_ms: i64,
        limit: usize,
    ) -> Result<Vec<ClaimedWake>, WakeError> {
        self.claim_due_jobs_except(machine_id, machine_online, now_ms, limit, &HashSet::new())
    }

    /// The threads that have a due job.
    pub fn due_threads(&self, machine_id: &str, now_ms: i64) -> Result<HashSet<String>, WakeError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT thread_id FROM wake_jobs
             WHERE machine_id = ?1 AND state = 'scheduled'
               AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?2",
        )?;
        let threads = stmt
            .query_map(params![machine_id, now_ms], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(threads)
    }

    /// Like [`claim_due_jobs`](Self::claim_due_jobs). Jobs of the threads in `skip` stay due.
    pub fn claim_due_jobs_except(
        &self,
        machine_id: &str,
        machine_online: bool,
        now_ms: i64,
        limit: usize,
        skip: &HashSet<String>,
    ) -> Result<Vec<ClaimedWake>, WakeError> {
        if !machine_online {
            let _ = self.mark_machine_offline_waits(machine_id, now_ms)?;
            return Ok(Vec::new());
        }

        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let mut due = Vec::new();
        {
            let mut stmt = tx.prepare(&format!(
                "SELECT {WAKE_JOB_COLUMNS}
                 FROM wake_jobs
                 WHERE machine_id = ?1
                   AND state = 'scheduled'
                   AND next_run_at_ms IS NOT NULL
                   AND next_run_at_ms <= ?2
                 ORDER BY next_run_at_ms ASC"
            ))?;
            let rows = stmt.query_map(params![machine_id, now_ms], row_to_job)?;
            for r in rows {
                let job = r?;
                if skip.contains(&job.thread_id) {
                    continue;
                }
                if due.len() >= limit {
                    break;
                }
                due.push(job);
            }
        }

        let mut claimed = Vec::new();
        for job in due {
            // Loop-frequency protection: never fire more frequently than `min_interval_ms`.
            if let Some(last_fired) = job.last_fired_at_ms {
                if now_ms.saturating_sub(last_fired) < job.min_interval_ms {
                    let deferred = last_fired.saturating_add(job.min_interval_ms);
                    tx.execute(
                        "UPDATE wake_jobs SET next_run_at_ms = ?2, updated_at_ms = ?3 WHERE id = ?1 AND revision = ?4",
                        params![job.id, deferred, now_ms, job.revision as i64],
                    )?;
                    continue;
                }
            }

            // One-shot jobs that already have a succeeded run can never execute a second time.
            if matches!(job.kind, WakeKind::At | WakeKind::Delay | WakeKind::CiWait) {
                let already_done: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM wake_runs WHERE job_id = ?1 AND status = 'succeeded'",
                    params![job.id],
                    |r| r.get(0),
                )?;
                if already_done > 0 {
                    tx.execute(
                        "UPDATE wake_jobs SET state = 'completed', next_run_at_ms = NULL, current_handoff_key = NULL, revision = revision + 1, updated_at_ms = ?2 WHERE id = ?1",
                        params![job.id, now_ms],
                    )?;
                    continue;
                }
            }

            let scheduled_for = job.next_run_at_ms.unwrap_or(now_ms);
            let dedup_key = format!("{}:{}:{}", job.id, scheduled_for, job.retry_count);
            // Preserve the same logical handoff key across crash-recovery retries of one occurrence
            // so `QueueStore::enqueue_idempotent` guarantees at-most-once queue handoff.
            let handoff_key = job.current_handoff_key.clone().unwrap_or_else(|| {
                if matches!(job.kind, WakeKind::At | WakeKind::Delay | WakeKind::CiWait) {
                    format!("whoff:{}:oneshot", job.id)
                } else {
                    format!("whoff:{}:{}", job.id, scheduled_for)
                }
            });
            let run_id = gen_prefixed_id("wrun");

            // Insert run record with UNIQUE(dedup_key); skip silently if already fired!
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO wake_runs (run_id, job_id, dedup_key, scheduled_for_ms, fired_at_ms, status)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'running')",
                params![run_id, job.id, dedup_key, scheduled_for, now_ms],
            )?;
            if inserted == 0 {
                continue;
            }

            // Optimistic revision check prevents cancellation races.
            let updated = tx.execute(
                "UPDATE wake_jobs
                 SET state = 'running', last_fired_at_ms = ?2, current_handoff_key = ?4, revision = revision + 1, updated_at_ms = ?2
                 WHERE id = ?1 AND state = 'scheduled' AND revision = ?3",
                params![job.id, now_ms, job.revision as i64, handoff_key],
            )?;
            if updated == 0 {
                continue;
            }

            if let Some(fresh) = query_job(&tx, &job.id)? {
                claimed.push(ClaimedWake {
                    job: fresh,
                    run_id,
                    dedup_key,
                    handoff_key,
                    scheduled_for_ms: scheduled_for,
                });
            }
        }

        tx.commit()?;
        Ok(claimed)
    }

    /// Marks a claimed wake run finished and computes the next schedule slot (if recurring).
    /// Enforces transactional binding to `(job_id, run_id)` with `wake_runs.status = 'running'`,
    /// rejecting mismatched, repeated, or stale runs without mutating state.
    /// If the job was cancelled or paused while running, stays cancelled/paused and NEVER reschedules.
    pub fn finish_run(
        &self,
        job_id: &str,
        run_id: &str,
        ok: bool,
        outcome_or_error: Option<&str>,
        now_ms: i64,
    ) -> Result<WakeJob, WakeError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let job = query_job(&tx, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;

        // Strict transactional binding: `run_id` MUST belong to `job_id` AND currently be `running`.
        let run_state: Option<String> = tx
            .query_row(
                "SELECT status FROM wake_runs WHERE run_id = ?1 AND job_id = ?2",
                params![run_id, job_id],
                |r| r.get(0),
            )
            .optional()?;
        match run_state.as_deref() {
            None => {
                return Err(WakeError::InvalidState(format!(
                    "run '{run_id}' is not bound to wake job '{job_id}'"
                )));
            }
            Some("running") => {}
            Some(other) => {
                return Err(WakeError::InvalidState(format!(
                    "run '{run_id}' for job '{job_id}' is not active (status={other})"
                )));
            }
        }

        // Reject finishing against a job that is neither actively running nor mid-flight cancelled/paused.
        if !matches!(
            job.state,
            WakeState::Running | WakeState::Cancelled | WakeState::Paused
        ) {
            return Err(WakeError::InvalidState(format!(
                "wake job '{job_id}' is in state {:?}, cannot finish run '{run_id}'",
                job.state
            )));
        }

        let run_status = if ok { "succeeded" } else { "failed" };
        let run_updated = tx.execute(
            "UPDATE wake_runs SET status = ?2, outcome = ?3, error = ?4
             WHERE run_id = ?1 AND job_id = ?5 AND status = 'running'",
            params![
                run_id,
                run_status,
                if ok { outcome_or_error } else { None },
                if ok { None } else { outcome_or_error },
                job_id,
            ],
        )?;
        if run_updated == 0 {
            return Err(WakeError::InvalidState(format!(
                "run '{run_id}' for job '{job_id}' could not be finalized"
            )));
        }

        // Cancellation / pause race guard: if cancelled or paused mid-flight, NEVER overwrite or reschedule!
        if job.state == WakeState::Cancelled || job.state == WakeState::Paused {
            tx.commit()?;
            return Ok(job);
        }

        if ok {
            let (next_state, next_run_at_ms) = match job.kind {
                WakeKind::At | WakeKind::Delay | WakeKind::CiWait => (WakeState::Completed, None),
                WakeKind::NextCheck => {
                    let step = job.interval_ms.unwrap_or(job.min_interval_ms).max(job.min_interval_ms);
                    (WakeState::Scheduled, Some(now_ms.saturating_add(step)))
                }
                WakeKind::Cron => {
                    let expr = job.cron_expr.as_deref().unwrap_or("* * * * *");
                    let next = next_cron_trigger_ms(expr, &job.timezone, now_ms)?;
                    (WakeState::Scheduled, Some(next))
                }
            };
            let job_updated = tx.execute(
                "UPDATE wake_jobs
                 SET state = ?2, next_run_at_ms = ?3, retry_count = 0, last_error = NULL,
                     current_handoff_key = NULL, revision = revision + 1, updated_at_ms = ?4
                 WHERE id = ?1 AND state = 'running' AND revision = ?5",
                params![
                    job_id,
                    next_state.as_str(),
                    next_run_at_ms,
                    now_ms,
                    job.revision as i64
                ],
            )?;
            if job_updated == 0 {
                return Err(WakeError::InvalidState(format!(
                    "wake job '{job_id}' changed concurrently before run '{run_id}' finished"
                )));
            }
        } else {
            let next_retries = job.retry_count.saturating_add(1);
            if next_retries > job.max_retries {
                let job_updated = tx.execute(
                    "UPDATE wake_jobs
                     SET state = 'exhausted', next_run_at_ms = NULL, retry_count = ?2,
                         last_error = ?3, revision = revision + 1, updated_at_ms = ?4
                     WHERE id = ?1 AND state = 'running' AND revision = ?5",
                    params![
                        job_id,
                        next_retries as i64,
                        outcome_or_error,
                        now_ms,
                        job.revision as i64
                    ],
                )?;
                if job_updated == 0 {
                    return Err(WakeError::InvalidState(format!(
                        "wake job '{job_id}' changed concurrently before run '{run_id}' finished"
                    )));
                }
            } else {
                // Bounded exponential backoff respecting `min_interval_ms`, capped at 10 minutes.
                let backoff = (job.min_interval_ms.saturating_mul(1i64 << (next_retries.min(6) - 1)))
                    .min(600_000);
                let job_updated = tx.execute(
                    "UPDATE wake_jobs
                     SET state = 'scheduled', next_run_at_ms = ?2, retry_count = ?3,
                         last_error = ?4, revision = revision + 1, updated_at_ms = ?5
                     WHERE id = ?1 AND state = 'running' AND revision = ?6",
                    params![
                        job_id,
                        now_ms.saturating_add(backoff),
                        next_retries as i64,
                        outcome_or_error,
                        now_ms,
                        job.revision as i64
                    ],
                )?;
                if job_updated == 0 {
                    return Err(WakeError::InvalidState(format!(
                        "wake job '{job_id}' changed concurrently before run '{run_id}' finished"
                    )));
                }
            }
        }

        let updated = query_job(&tx, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;
        tx.commit()?;
        Ok(updated)
    }

    /// Finalizes a claimed wake run with a rich execution disposition (`notified`, `queued`,
    /// `blocked`, `unsupported`, or `failed`), enforcing the exact same transactional `(job_id, run_id)`
    /// binding and mid-flight cancellation/pause guards as `finish_run`.
    pub fn finish_run_with_disposition(
        &self,
        job_id: &str,
        run_id: &str,
        disposition: WakeRunDisposition,
        now_ms: i64,
    ) -> Result<WakeJob, WakeError> {
        match disposition {
            WakeRunDisposition::Notified => {
                return self.finish_run(job_id, run_id, true, Some("notified"), now_ms);
            }
            WakeRunDisposition::Queued { queue_item_id } => {
                let outcome = format!("queued:{queue_item_id}");
                return self.finish_run(job_id, run_id, true, Some(&outcome), now_ms);
            }
            WakeRunDisposition::Failed { error } => {
                return self.finish_run(job_id, run_id, false, Some(&error), now_ms);
            }
            WakeRunDisposition::Blocked {
                reason,
                retryable,
                terminal,
            } => {
                let tagged = format!("blocked:{reason}");
                self.finish_run_non_ok_tagged(
                    job_id,
                    run_id,
                    "blocked",
                    &tagged,
                    &reason,
                    retryable,
                    terminal,
                    now_ms,
                )
            }
            WakeRunDisposition::Unsupported { reason } => {
                let tagged = format!("unsupported:{reason}");
                self.finish_run_non_ok_tagged(
                    job_id,
                    run_id,
                    "unsupported",
                    &tagged,
                    &reason,
                    false,
                    false,
                    now_ms,
                )
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_run_non_ok_tagged(
        &self,
        job_id: &str,
        run_id: &str,
        run_status: &str,
        tagged_outcome: &str,
        reason: &str,
        retryable: bool,
        terminal: bool,
        now_ms: i64,
    ) -> Result<WakeJob, WakeError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let job = query_job(&tx, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;
        let run_state: Option<String> = tx
            .query_row(
                "SELECT status FROM wake_runs WHERE run_id = ?1 AND job_id = ?2",
                params![run_id, job_id],
                |r| r.get(0),
            )
            .optional()?;
        match run_state.as_deref() {
            None => {
                return Err(WakeError::InvalidState(format!(
                    "run '{run_id}' is not bound to wake job '{job_id}'"
                )));
            }
            Some("running") => {}
            Some(other) => {
                return Err(WakeError::InvalidState(format!(
                    "run '{run_id}' for job '{job_id}' is not active (status={other})"
                )));
            }
        }
        if !matches!(
            job.state,
            WakeState::Running | WakeState::Cancelled | WakeState::Paused
        ) {
            return Err(WakeError::InvalidState(format!(
                "wake job '{job_id}' is in state {:?}, cannot finish run '{run_id}'",
                job.state
            )));
        }

        let run_updated = tx.execute(
            "UPDATE wake_runs SET status = ?2, outcome = ?3, error = ?4
             WHERE run_id = ?1 AND job_id = ?5 AND status = 'running'",
            params![run_id, run_status, tagged_outcome, reason, job_id],
        )?;
        if run_updated == 0 {
            return Err(WakeError::InvalidState(format!(
                "run '{run_id}' for job '{job_id}' could not be finalized"
            )));
        }

        if job.state == WakeState::Cancelled || job.state == WakeState::Paused {
            tx.commit()?;
            return Ok(job);
        }

        if retryable {
            let next_retries = job.retry_count.saturating_add(1);
            if next_retries > job.max_retries {
                tx.execute(
                    "UPDATE wake_jobs
                     SET state = 'exhausted', next_run_at_ms = NULL, retry_count = ?2,
                         last_error = ?3, revision = revision + 1, updated_at_ms = ?4
                     WHERE id = ?1 AND state = 'running' AND revision = ?5",
                    params![
                        job_id,
                        next_retries as i64,
                        tagged_outcome,
                        now_ms,
                        job.revision as i64
                    ],
                )?;
            } else {
                let backoff = (job.min_interval_ms.saturating_mul(1i64 << (next_retries.min(6) - 1)))
                    .min(600_000);
                tx.execute(
                    "UPDATE wake_jobs
                     SET state = 'scheduled', next_run_at_ms = ?2, retry_count = ?3,
                         last_error = ?4, revision = revision + 1, updated_at_ms = ?5
                     WHERE id = ?1 AND state = 'running' AND revision = ?6",
                    params![
                        job_id,
                        now_ms.saturating_add(backoff),
                        next_retries as i64,
                        tagged_outcome,
                        now_ms,
                        job.revision as i64
                    ],
                )?;
            }
        } else {
            let next_state = if terminal { "exhausted" } else { "paused" };
            tx.execute(
                "UPDATE wake_jobs
                 SET state = ?2, next_run_at_ms = NULL, last_error = ?3,
                     current_handoff_key = NULL, revision = revision + 1, updated_at_ms = ?4
                 WHERE id = ?1 AND state = 'running' AND revision = ?5",
                params![job_id, next_state, tagged_outcome, now_ms, job.revision as i64],
            )?;
        }

        let updated = query_job(&tx, job_id)?.ok_or_else(|| WakeError::NotFound(job_id.into()))?;
        tx.commit()?;
        Ok(updated)
    }

    // -----------------------------------------------------------------------
    // P1 (5): Authenticated Webhooks
    // -----------------------------------------------------------------------

    pub fn create_webhook(&self, req: CreateWebhookRequest) -> Result<WebhookBinding, WakeError> {
        if !req.permission_mode.within_cap(req.machine_cap) {
            return Err(WakeError::PolicyRejected(format!(
                "webhook permission {:?} exceeds machine cap {:?}",
                req.permission_mode, req.machine_cap
            )));
        }
        if req.secret.trim().len() < 16 {
            return Err(WakeError::InvalidInput(
                "webhook secret must be at least 16 characters".into(),
            ));
        }
        if req.allowed_events.is_empty() {
            return Err(WakeError::InvalidInput(
                "webhook allowed_events cannot be empty".into(),
            ));
        }

        let id = gen_prefixed_id("whk");
        let events_json = serde_json::to_string(&req.allowed_events)?;
        let mode_json = serde_json::to_string(&req.permission_mode)?;
        let secret_digest = hash_secret_preview(&req.secret);
        let rate = req.rate_limit_per_min.clamp(1, 600);

        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO webhook_bindings (
               id, account_id, name, thread_id, machine_id, project_id, permission_mode,
               allowed_events_json, secret, secret_digest, paused, rate_limit_per_min,
               created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?12)",
            params![
                id,
                req.account_id,
                req.name,
                req.thread_id,
                req.machine_id,
                req.project_id,
                mode_json,
                events_json,
                req.secret,
                secret_digest,
                rate as i64,
                req.now_ms,
            ],
        )?;
        query_webhook(&conn, &id)?.ok_or_else(|| WakeError::WebhookNotFound(id))
    }

    pub fn get_webhook(&self, binding_id: &str) -> Result<Option<WebhookBinding>, WakeError> {
        let conn = self.conn.lock().unwrap();
        query_webhook(&conn, binding_id)
    }

    pub fn list_webhooks(&self) -> Result<Vec<WebhookBinding>, WakeError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, account_id, name, thread_id, machine_id, project_id, permission_mode,
                    allowed_events_json, paused, rate_limit_per_min, created_at_ms, updated_at_ms
             FROM webhook_bindings ORDER BY created_at_ms DESC",
        )?;
        let rows = stmt.query_map([], row_to_webhook)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_webhooks_for_account(&self, account_id: &str) -> Result<Vec<WebhookBinding>, WakeError> {
        Ok(self
            .list_webhooks()?
            .into_iter()
            .filter(|w| w.account_id == account_id)
            .collect())
    }

    pub fn set_webhook_paused(
        &self,
        binding_id: &str,
        paused: bool,
        now_ms: i64,
    ) -> Result<WebhookBinding, WakeError> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE webhook_bindings SET paused = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![binding_id, if paused { 1 } else { 0 }, now_ms],
        )?;
        if changed == 0 {
            return Err(WakeError::WebhookNotFound(binding_id.into()));
        }
        query_webhook(&conn, binding_id)?
            .ok_or_else(|| WakeError::WebhookNotFound(binding_id.into()))
    }

    pub fn delete_webhook(&self, binding_id: &str) -> Result<bool, WakeError> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "DELETE FROM webhook_bindings WHERE id = ?1",
            params![binding_id],
        )?;
        Ok(rows > 0)
    }

    pub fn list_webhook_deliveries(
        &self,
        binding_id: &str,
        limit: usize,
    ) -> Result<Vec<WebhookDeliveryRecord>, WakeError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT delivery_id, binding_id, event_type, received_at_ms, status, summary
             FROM webhook_deliveries WHERE binding_id = ?1 ORDER BY received_at_ms DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![binding_id, limit as i64], |r| {
            Ok(WebhookDeliveryRecord {
                delivery_id: r.get(0)?,
                binding_id: r.get(1)?,
                event_type: r.get(2)?,
                received_at_ms: r.get(3)?,
                status: r.get(4)?,
                summary: r.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Authenticates an inbound webhook (HMAC-SHA256 + timestamp window + replay dedup + rate limit
    /// + pre-authorized event/scope cap) and atomically schedules a bound Wake job on success.
    pub fn ingest_webhook(
        &self,
        req: InboundWebhookRequest<'_>,
    ) -> Result<WebhookIngestResult, WakeError> {
        if req.delivery_id.trim().is_empty() {
            return Err(WakeError::InvalidInput("missing delivery_id".into()));
        }
        let ts_delta = (req.now_ms as i128 - req.timestamp_ms as i128).unsigned_abs();
        if ts_delta > WEBHOOK_TIMESTAMP_WINDOW_MS as u128 {
            return Err(WakeError::WebhookUnauthorized(
                "timestamp outside ±300s replay window".into(),
            ));
        }

        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let (binding, secret) = {
            let row = tx
                .query_row(
                    "SELECT id, account_id, name, thread_id, machine_id, project_id, permission_mode,
                            allowed_events_json, paused, rate_limit_per_min, created_at_ms, updated_at_ms, secret
                     FROM webhook_bindings WHERE id = ?1",
                    params![req.binding_id],
                    |r| {
                        let b = row_to_webhook(r)?;
                        let sec: String = r.get(12)?;
                        Ok((b, sec))
                    },
                )
                .optional()?;
            row.ok_or_else(|| WakeError::WebhookNotFound(req.binding_id.into()))?
        };

        // Constant-time HMAC-SHA256 verification BEFORE touching rate limit or state.
        let expected_sig = sign_webhook_payload(&secret, req.timestamp_ms, req.raw_body);
        if !constant_time_eq(expected_sig.as_bytes(), req.signature_header.trim().as_bytes()) {
            return Err(WakeError::WebhookUnauthorized("invalid HMAC signature".into()));
        }

        if binding.paused {
            return Err(WakeError::PolicyRejected("webhook binding is paused".into()));
        }

        if !binding.permission_mode.within_cap(req.machine_cap) {
            return Err(WakeError::PolicyRejected(
                "webhook permission exceeds current machine cap".into(),
            ));
        }

        let event_allowed = binding
            .allowed_events
            .iter()
            .any(|e| e == "*" || e == req.event_type);
        if !event_allowed {
            return Err(WakeError::PolicyRejected(format!(
                "event '{}' is outside webhook allowed_events",
                req.event_type
            )));
        }

        // Deduplicate replay delivery IDs, enforce sliding-window rate limit, and schedule Wake atomically.
        let exists: Option<String> = tx
            .query_row(
                "SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = ?1",
                params![req.delivery_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_some() {
            tx.commit()?;
            return Ok(WebhookIngestResult::Duplicate {
                delivery_id: req.delivery_id.to_owned(),
            });
        }

        let window_start = req.now_ms.saturating_sub(60_000);
        let recent_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM webhook_deliveries WHERE binding_id = ?1 AND received_at_ms >= ?2",
            params![binding.id, window_start],
            |r| r.get(0),
        )?;
        if recent_count >= binding.rate_limit_per_min as i64 {
            return Err(WakeError::WebhookRateLimited(format!(
                "rate limit exceeded ({}/min)",
                binding.rate_limit_per_min
            )));
        }

        tx.execute(
            "INSERT INTO webhook_deliveries (delivery_id, binding_id, event_type, received_at_ms, status, summary)
             VALUES (?1, ?2, ?3, ?4, 'accepted', ?5)",
            params![
                req.delivery_id,
                binding.id,
                req.event_type,
                req.now_ms,
                format!("bound to thread {}", binding.thread_id),
            ],
        )?;

        let parsed_body: Value =
            serde_json::from_slice(req.raw_body).unwrap_or_else(|_| Value::Null);
        // Untrusted external webhook bodies MUST NEVER execute as continuation prompts or
        // escalate permission; webhook-triggered wakes are strictly `WakeAction::NotifyOnly`.
        let wake_job = schedule_wake_with_conn(
            &tx,
            ScheduleWakeRequest {
                account_id: binding.account_id.clone(),
                thread_id: binding.thread_id.clone(),
                machine_id: binding.machine_id.clone(),
                title: format!("Webhook: {} ({})", binding.name, req.event_type),
                kind: WakeKind::At,
                action: WakeAction::NotifyOnly,
                owner_device_id: None,
                continuation_prompt: None,
                timezone: "UTC".into(),
                run_at_ms: Some(req.now_ms),
                delay_ms: None,
                interval_ms: None,
                cron_expr: None,
                misfire_policy: MisfirePolicy::CoalesceOnce,
                max_retries: Some(3),
                min_interval_ms: Some(DEFAULT_MIN_INTERVAL_MS),
                idempotency_key: Some(format!("whk:{}:{}", binding.id, req.delivery_id)),
                permission_mode: binding.permission_mode,
                machine_cap: req.machine_cap,
                project_id: binding.project_id.clone(),
                payload: serde_json::json!({
                    "source": "webhook",
                    "bindingId": binding.id,
                    "deliveryId": req.delivery_id,
                    "eventType": req.event_type,
                    "body": parsed_body,
                }),
                now_ms: req.now_ms,
            },
        )?;

        tx.commit()?;
        Ok(WebhookIngestResult::Accepted {
            delivery_id: req.delivery_id.to_owned(),
            wake_job,
        })
    }
}

const MAX_WAKE_DELAY_MS: i64 = 365 * 24 * 60 * 60 * 1_000;

fn schedule_wake_with_conn(conn: &Connection, req: ScheduleWakeRequest) -> Result<WakeJob, WakeError> {
    if !req.permission_mode.within_cap(req.machine_cap) {
        return Err(WakeError::PolicyRejected(format!(
            "requested mode {:?} exceeds machine cap {:?}",
            req.permission_mode, req.machine_cap
        )));
    }
    let owner_device_id = req
        .owner_device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let continuation_prompt = match req.action {
        WakeAction::NotifyOnly => None,
        WakeAction::ContinueThread => {
            if req.payload.get("source").and_then(Value::as_str) == Some("webhook") {
                return Err(WakeError::PolicyRejected(
                    "untrusted webhook source cannot schedule continue_thread".into(),
                ));
            }
            if owner_device_id.is_none() {
                return Err(WakeError::PolicyRejected(
                    "continue_thread requires an authenticated owner_device_id".into(),
                ));
            }
            let trimmed = req
                .continuation_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    WakeError::InvalidInput(
                        "continue_thread requires a non-empty continuation_prompt".into(),
                    )
                })?;
            if trimmed.len() > MAX_CONTINUATION_PROMPT_BYTES {
                return Err(WakeError::InvalidInput(
                    "continuation_prompt exceeds 32 KiB limit".into(),
                ));
            }
            Some(trimmed.to_owned())
        }
    };
    let tz = validate_timezone(&req.timezone)?;
    let min_interval = req
        .min_interval_ms
        .unwrap_or(DEFAULT_MIN_INTERVAL_MS)
        .clamp(1_000, MAX_WAKE_DELAY_MS);
    let max_retries = req.max_retries.unwrap_or(DEFAULT_MAX_RETRIES).min(50);

    let (next_run_at_ms, interval_ms, cron_expr) = match req.kind {
        WakeKind::At | WakeKind::CiWait => {
            let target = req.run_at_ms.ok_or_else(|| {
                WakeError::InvalidInput("run_at_ms is required for at/ci_wait wakes".into())
            })?;
            (Some(target), None, None)
        }
        WakeKind::Delay => {
            let delay = req.delay_ms.ok_or_else(|| {
                WakeError::InvalidInput("delay_ms is required for delay wakes".into())
            })?;
            if delay < 0 || delay > MAX_WAKE_DELAY_MS {
                return Err(WakeError::InvalidInput(
                    "delay_ms must be between 0 and 365 days".into(),
                ));
            }
            (Some(req.now_ms.saturating_add(delay)), None, None)
        }
        WakeKind::NextCheck => {
            let interval = req.interval_ms.unwrap_or(min_interval);
            if interval < min_interval || interval > MAX_WAKE_DELAY_MS {
                return Err(WakeError::InvalidInput(format!(
                    "interval_ms ({interval}) must be between {min_interval}ms and 365 days"
                )));
            }
            let first = req.run_at_ms.unwrap_or_else(|| req.now_ms.saturating_add(interval));
            (Some(first), Some(interval), None)
        }
        WakeKind::Cron => {
            let expr = req
                .cron_expr
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    WakeError::InvalidInput("cron_expr is required for cron wakes".into())
                })?;
            let next = next_cron_trigger_ms(expr, &tz, req.now_ms)?;
            (Some(next), None, Some(expr.to_owned()))
        }
    };

    let idem = req
        .idempotency_key
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| gen_prefixed_id("wkey"));

    if let Some(existing) = query_job_by_idempotency(conn, &idem)? {
        return Ok(existing);
    }

    let id = gen_prefixed_id("wake");
    let payload_json = serde_json::to_string(&req.payload)?;
    let mode_json = serde_json::to_string(&req.permission_mode)?;
    conn.execute(
        "INSERT INTO wake_jobs (
           id, account_id, thread_id, machine_id, title, kind, state, timezone,
           cron_expr, next_run_at_ms, interval_ms, misfire_policy, retry_count,
           max_retries, min_interval_ms, revision, idempotency_key, permission_mode,
           project_id, payload_json, last_fired_at_ms, last_error, created_at_ms, updated_at_ms,
           action, owner_device_id, continuation_prompt, current_handoff_key
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5, ?6, 'scheduled', ?7,
           ?8, ?9, ?10, ?11, 0,
           ?12, ?13, 1, ?14, ?15,
           ?16, ?17, NULL, NULL, ?18, ?18,
           ?19, ?20, ?21, NULL
         )",
        params![
            id,
            req.account_id,
            req.thread_id,
            req.machine_id,
            req.title,
            req.kind.as_str(),
            tz,
            cron_expr,
            next_run_at_ms,
            interval_ms,
            req.misfire_policy.as_str(),
            max_retries as i64,
            min_interval,
            idem,
            mode_json,
            req.project_id,
            payload_json,
            req.now_ms,
            req.action.as_str(),
            owner_device_id,
            continuation_prompt,
        ],
    )?;
    query_job(conn, &id)?.ok_or_else(|| WakeError::NotFound(id))
}

const WAKE_JOB_COLUMNS: &str = "id, account_id, thread_id, machine_id, title, kind, state, timezone,
    cron_expr, next_run_at_ms, interval_ms, misfire_policy, retry_count,
    max_retries, min_interval_ms, revision, idempotency_key, permission_mode,
    project_id, payload_json, last_fired_at_ms, last_error, created_at_ms, updated_at_ms,
    action, owner_device_id, continuation_prompt, current_handoff_key";

fn row_to_job(r: &rusqlite::Row<'_>) -> rusqlite::Result<WakeJob> {
    let kind_s: String = r.get(5)?;
    let state_s: String = r.get(6)?;
    let misfire_s: String = r.get(11)?;
    let mode_s: String = r.get(17)?;
    let payload_s: String = r.get(19)?;
    let action_s: String = r.get(24)?;
    let permission_mode: PermissionMode =
        serde_json::from_str(&mode_s).unwrap_or(PermissionMode::AutoEdit);
    let payload: Value = serde_json::from_str(&payload_s).unwrap_or(Value::Null);
    Ok(WakeJob {
        id: r.get(0)?,
        account_id: r.get(1)?,
        thread_id: r.get(2)?,
        machine_id: r.get(3)?,
        title: r.get(4)?,
        kind: WakeKind::from_db(&kind_s),
        action: WakeAction::from_db(&action_s),
        owner_device_id: r.get(25)?,
        continuation_prompt: r.get(26)?,
        state: WakeState::from_db(&state_s),
        timezone: r.get(7)?,
        cron_expr: r.get(8)?,
        next_run_at_ms: r.get(9)?,
        interval_ms: r.get(10)?,
        misfire_policy: MisfirePolicy::from_db(&misfire_s),
        retry_count: r.get::<_, i64>(12)?.max(0) as u32,
        max_retries: r.get::<_, i64>(13)?.max(0) as u32,
        min_interval_ms: r.get(14)?,
        revision: r.get::<_, i64>(15)?.max(0) as u64,
        idempotency_key: r.get(16)?,
        permission_mode,
        project_id: r.get(18)?,
        payload,
        last_fired_at_ms: r.get(20)?,
        last_error: r.get(21)?,
        current_handoff_key: r.get(27)?,
        created_at_ms: r.get(22)?,
        updated_at_ms: r.get(23)?,
    })
}

fn row_to_webhook(r: &rusqlite::Row<'_>) -> rusqlite::Result<WebhookBinding> {
    let mode_s: String = r.get(6)?;
    let events_s: String = r.get(7)?;
    let paused_i: i64 = r.get(8)?;
    Ok(WebhookBinding {
        id: r.get(0)?,
        account_id: r.get(1)?,
        name: r.get(2)?,
        thread_id: r.get(3)?,
        machine_id: r.get(4)?,
        project_id: r.get(5)?,
        permission_mode: serde_json::from_str(&mode_s).unwrap_or(PermissionMode::AutoEdit),
        allowed_events: serde_json::from_str(&events_s).unwrap_or_default(),
        paused: paused_i != 0,
        rate_limit_per_min: r.get::<_, i64>(9)?.max(1) as u32,
        created_at_ms: r.get(10)?,
        updated_at_ms: r.get(11)?,
    })
}

fn query_job(conn: &Connection, id: &str) -> Result<Option<WakeJob>, WakeError> {
    let row = conn
        .query_row(
            &format!("SELECT {WAKE_JOB_COLUMNS} FROM wake_jobs WHERE id = ?1"),
            params![id],
            row_to_job,
        )
        .optional()?;
    Ok(row)
}

fn query_job_by_idempotency(conn: &Connection, key: &str) -> Result<Option<WakeJob>, WakeError> {
    let row = conn
        .query_row(
            &format!("SELECT {WAKE_JOB_COLUMNS} FROM wake_jobs WHERE idempotency_key = ?1"),
            params![key],
            row_to_job,
        )
        .optional()?;
    Ok(row)
}

fn query_webhook(conn: &Connection, id: &str) -> Result<Option<WebhookBinding>, WakeError> {
    let row = conn
        .query_row(
            "SELECT id, account_id, name, thread_id, machine_id, project_id, permission_mode,
                    allowed_events_json, paused, rate_limit_per_min, created_at_ms, updated_at_ms
             FROM webhook_bindings WHERE id = ?1",
            params![id],
            row_to_webhook,
        )
        .optional()?;
    Ok(row)
}
