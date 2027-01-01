//! Wire-compatible V1 usage aggregation, Claude Code live quota probing, incremental local
//! Claude/Codex JSONL session log streaming, read-only Antigravity conversation DB counter
//! scanning, exact API pricing/cost estimation, custom HTTP usage sources (`usage-sources.json`),
//! and `usage_history_import` command validation.
//!
//! Strictly locked to V1's 3 active runtimes: `claude`, `codex`, and `agy`.
//!
//! Safety guardrails (enforced unconditionally):
//! - NEVER calls private Google/Antigravity HTTP endpoints.
//! - NEVER reads or logs Antigravity OAuth credential files.
//! - Antigravity local DB reads are strictly read-only (`SQLITE_OPEN_READ_ONLY`, `query_only=ON`,
//!   `trusted_schema=OFF`, `busy_timeout=0`), reading ONLY token/timestamp/model counters from
//!   `steps.metadata` and `gen_metadata.data` — NEVER transcript, prompt, or tool payload text.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Duration as ChronoDuration, FixedOffset, Local, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader as AsyncBufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tracing::debug;

use crate::config::user_home;
use crate::crypto::{base32_encode, hmac_sha256, sha256_parts};
use crate::protocol::{
    LimitWindowKind, RuntimeId, RuntimeLimitSummary, RuntimeModel, RuntimeQuotaGroup,
    RuntimeQuotaWindow,
};
use crate::quota::QuotaErrorReason;
use crate::runtimes::catalog::read_claude_models;
use crate::runtimes::claude::claude_launch_env;
use crate::service::{atomic_write_private, create_private_dir, uuid_v4};
use crate::store::{PersistedTurnUsage, UsageStore, USAGE_CACHE_READ_AGAIN};
use rusqlite::{Connection as SqliteConnection, OpenFlags as SqliteOpenFlags};

// ---------------------------------------------------------------------------
// Wire Constants (matched 1:1 with packages/identity & packages/protocol)
// ---------------------------------------------------------------------------

pub const PRICING_AS_OF: &str = "2026-12-25";
const SHORT_CACHE_WRITE_MULTIPLIER: f64 = 1.25;

pub const USAGE_DAYS: i64 = 14;
pub const USAGE_EXTENDED_DAYS: i64 = 90;
pub const USAGE_CALENDAR_WEEKS: i64 = 53;
pub const USAGE_CALENDAR_DAYS: i64 = USAGE_CALENDAR_WEEKS * 7;
pub const USAGE_HOURS: i64 = 24;
pub const USAGE_HOUR_MS: i64 = 3_600_000;
pub const USAGE_ACCOUNTS_PER_RUNTIME: usize = 16;
pub const USAGE_MODEL_DAY_ROWS: usize = 1_024;
pub const USAGE_MODEL_HOUR_ROWS: usize = 256;
pub const USAGE_STALE_MS: i64 = 30 * 60_000;
pub const USAGE_CLOCK_SKEW_MS: i64 = 5 * 60_000;
pub const NO_RESET_MAX_AGE_MS: i64 = 15 * 60_000;
pub const MAX_SAFE_TIMESTAMP_MS: i64 = 8_640_000_000_000_000;

/// Maximum bytes buffered for a single JSONL line before skipping it (16 MiB).
pub const MAX_USAGE_LINE_BYTES: usize = 16 * 1024 * 1024;
/// Skip session log files whose mtime is older than 380 days (outside the 371-day 53-week calendar).
const USAGE_FILE_MAX_AGE_DAYS: i128 = 380;
/// Hard safety cap on decompressed bytes per `.jsonl.zst` archive (1 GiB, matching TS usage-store.ts).
const MAX_ZST_DECOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024;
/// Bounded worker parallelism when scanning uncached local session logs / `.jsonl.zst` archives.
const USAGE_SCAN_WORKERS: usize = 4;
/// Bounded file batch size for low-RSS streaming SQLite-cached scans.
const USAGE_SCAN_BATCH_SIZE: usize = 64;
/// Cached files are read again when this or the price table changes.
const USAGE_CACHE_SCHEMA_VERSION: &str = "v6";
/// Older versions did not record which requests a file counts.
const USAGE_CACHE_FIRST_WITH_CLAIMS: u32 = 3;
const USAGE_CLAIM_BATCH: usize = 512;
pub const CLAUDE_USAGE_PROBE_TIMEOUT_SECS: u64 = 15;
pub const MAX_CLAUDE_PROBE_STDOUT_BYTES: usize = 2 * 1024 * 1024;

pub const MAX_USAGE_SOURCES: usize = 16;
pub const DEFAULT_USAGE_SOURCE_INTERVAL_MS: i64 = 10 * 60_000;
pub const USAGE_SOURCE_TIMEOUT_SECS: u64 = 7;
pub const MAX_USAGE_SOURCE_RESPONSE_BYTES: usize = 65_536;
pub const MACHINE_SETTINGS_TTL_MS: i64 = 300_000;
pub const USAGE_HISTORY_IMPORT_TTL_MS: i64 = 60_000;

const USAGE_SOURCE_METRICS: [&str; 5] = ["used", "limit", "reset", "tokens", "balance"];
const MAX_TURN_USAGE_THREAD_ROWS: usize = 128;
const MAX_TURN_USAGE_DAY_ROWS: usize = 90;

const CLAUDE_FLAT_WINDOWS: [&str; 7] = [
    "five_hour",
    "seven_day",
    "seven_day_opus",
    "seven_day_sonnet",
    "seven_day_fable",
    "seven_day_mythos",
    "seven_day_haiku",
];

const LIMIT_WINDOW_ORDER: [LimitWindowKind; 5] = [
    LimitWindowKind::FiveHour,
    LimitWindowKind::Weekly,
    LimitWindowKind::Primary,
    LimitWindowKind::Secondary,
    LimitWindowKind::Unknown,
];

// ---------------------------------------------------------------------------
// Errors & Rejection Reasons
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum UsageHistoryError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("probe timed out")]
    Timeout,
    #[error("probe failed: {0}")]
    ProbeFailed(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum UsageSourceError {
    #[error("invalid: {0}")]
    Invalid(String),
    #[error("expired: {0}")]
    Expired(String),
    #[error("too_large: {0}")]
    TooLarge(String),
    #[error("unavailable: {0}")]
    Unavailable(String),
    #[error("io: {0}")]
    Io(String),
}

impl UsageSourceError {
    /// Exact protocol rejection reason code accepted by Bosun clients.
    pub const fn reason_code(&self) -> &'static str {
        match self {
            UsageSourceError::Invalid(_) => "invalid",
            UsageSourceError::Expired(_) => "expired",
            UsageSourceError::TooLarge(_) => "too_large",
            UsageSourceError::Unavailable(_) => "unavailable",
            UsageSourceError::Io(_) => "internal_error",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandRejection {
    Invalid,
    Expired,
    NotClient,
    TooLarge,
    Unavailable,
}

impl CommandRejection {
    pub const fn as_str(self) -> &'static str {
        match self {
            CommandRejection::Invalid => "invalid",
            CommandRejection::Expired => "expired",
            CommandRejection::NotClient => "not_client",
            CommandRejection::TooLarge => "too_large",
            CommandRejection::Unavailable => "unavailable",
        }
    }
}

// ---------------------------------------------------------------------------
// 1. Account IDs & Aliases (matches accounts.ts & runtime-quota.ts)
// ---------------------------------------------------------------------------

/// `acct_` + base32(sha256("bosun.account.v1\0" + runtime + "\0" + native_key))[0..26].
pub fn account_id(runtime: RuntimeId, native_key: &str) -> String {
    let digest = sha256_parts(&[
        b"bosun.account.v1\0",
        runtime.as_str().as_bytes(),
        b"\0",
        native_key.as_bytes(),
    ]);
    let b32 = base32_encode(&digest);
    format!("acct_{}", &b32[..26])
}

pub fn claude_account_key(account_uuid: &str) -> String {
    format!("uuid:{account_uuid}")
}

pub fn codex_account_key(user_id: &str, chatgpt_account_id: &str) -> String {
    format!("user:{user_id}:{chatgpt_account_id}")
}

/// Account-key-scoped alias shared by usage history and current quota (`use_<26 base32>`).
pub fn runtime_quota_account_alias(
    secret: &[u8],
    runtime: RuntimeId,
    local_account: &str,
) -> String {
    let msg = format!(
        "bosun/usage-account/v1\0{}\0{}",
        runtime.as_str(),
        local_account
    );
    let mac = hmac_sha256(secret, msg.as_bytes());
    let b32 = base32_encode(&mac);
    format!("use_{}", &b32[..26])
}

/// Stable, non-provider window identifier scoped to the active account key (`qw_<26 base32>`).
pub fn runtime_quota_window_id(secret: &[u8], alias: &str, local_identity: &str) -> String {
    let msg = format!("bosun/runtime-quota-window/v1\0{alias}\0{local_identity}");
    let mac = hmac_sha256(secret, msg.as_bytes());
    let b32 = base32_encode(&mac);
    format!("qw_{}", &b32[..26])
}

pub fn is_local_account_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("acct_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_account_alias(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("use_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// True when `secret` is a non-empty, non-zero account key secret safe for deriving wire aliases.
pub fn is_valid_account_key_secret(secret: &[u8]) -> bool {
    !secret.is_empty() && secret.iter().any(|&b| b != 0)
}

/// Account-key-scoped physical log-source identifier (`logsrc_<26 base32>`).
/// Identifies one host's physical runtime log store so duplicate writers scanning the same files
/// on one machine deduplicate without ever merging genuinely distinct physical log stores or
/// leaking raw host UUIDs / paths.
pub fn runtime_usage_log_source_id(
    secret: &[u8],
    runtime: RuntimeId,
    physical_key: &str,
) -> String {
    let msg = format!(
        "bosun/usage-log-source/v1\0{}\0{}",
        runtime.as_str(),
        physical_key
    );
    let mac = hmac_sha256(secret, msg.as_bytes());
    let b32 = base32_encode(&mac);
    format!("logsrc_{}", &b32[..26])
}

pub fn is_usage_log_source_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("logsrc_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// Stable local hardware/OS machine identifier (cached once per process, NEVER logged or sent raw).
fn local_host_machine_id() -> Option<&'static str> {
    static HOST_ID: OnceLock<Option<String>> = OnceLock::new();
    HOST_ID
        .get_or_init(|| {
            #[cfg(target_os = "macos")]
            {
                if let Ok(out) = std::process::Command::new("/usr/sbin/ioreg")
                    .args(["-rd1", "-c", "IOPlatformExpertDevice"])
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                {
                    if out.status.success() {
                        if let Ok(text) = std::str::from_utf8(&out.stdout) {
                            for line in text.lines() {
                                if let Some(pos) = line.find("\"IOPlatformUUID\"") {
                                    let tail = &line[pos + "\"IOPlatformUUID\"".len()..];
                                    if let Some(eq) = tail.find('=') {
                                        let val = tail[eq + 1..].trim().trim_matches('"').trim();
                                        if !val.is_empty() && val.len() <= 128 {
                                            return Some(val.to_ascii_lowercase());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            #[cfg(target_os = "linux")]
            {
                for path in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
                    if let Ok(raw) = fs::read_to_string(path) {
                        let trimmed = raw.trim();
                        if !trimmed.is_empty() && trimmed.len() <= 128 {
                            return Some(trimmed.to_ascii_lowercase());
                        }
                    }
                }
            }
            None
        })
        .as_deref()
}

fn physical_root_identity(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(format!("{}:{}", meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        fs::canonicalize(path)
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
    }
}

/// Computes secret-independent physical log-source keys per enabled runtime from the host identity
/// and the `(dev, ino)` of existing scanned root directories. Never logged or sent raw on the wire.
pub fn compute_runtime_log_source_keys(
    roots: &UsageScanRoots,
    enabled_runtimes: &[RuntimeId],
    host_id_override: Option<&str>,
) -> BTreeMap<RuntimeId, String> {
    let mut out = BTreeMap::new();
    let host_id = host_id_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| local_host_machine_id());
    let Some(host_id) = host_id else {
        return out;
    };
    for &rt in enabled_runtimes {
        let rt_roots: &[PathBuf] = match rt {
            RuntimeId::Claude => &roots.claude_projects,
            RuntimeId::Codex => &roots.codex_sessions,
            RuntimeId::Agy => &roots.agy_conversations,
            // Bosun's own record is all there is of them.
            RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => &[],
        };
        let mut ids: BTreeSet<String> = BTreeSet::new();
        for root in rt_roots {
            if let Some(id) = physical_root_identity(root) {
                ids.insert(id);
            }
        }
        if !ids.is_empty() {
            let joined = ids.into_iter().collect::<Vec<_>>().join(",");
            out.insert(rt, format!("host:{host_id}|roots:{joined}"));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 2. Pricing Table & Cost Estimation (exact match to usage-pricing.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PriceTier {
    pub input: f64,
    /// Cache read (Claude) / cached input (OpenAI / Gemini).
    pub cache_read: f64,
    pub output: f64,
    /// Fast rate multiplier verified separately for each context tier.
    pub fast_multiplier: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LongContextTier {
    pub threshold_tokens: u64,
    pub tier: PriceTier,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelPrice {
    pub tier: PriceTier,
    pub long_context: Option<LongContextTier>,
    /// Short cache-write multiplier relative to `input` (defaults to 1.25; Gemini charges 1.0).
    pub cache_write_multiplier: f64,
}

const fn claude_price(
    input: f64,
    output: f64,
    cache_read: f64,
    fast_multiplier: Option<f64>,
    long_context: Option<LongContextTier>,
) -> ModelPrice {
    ModelPrice {
        tier: PriceTier {
            input,
            cache_read,
            output,
            fast_multiplier,
        },
        long_context,
        cache_write_multiplier: SHORT_CACHE_WRITE_MULTIPLIER,
    }
}

const fn gemini_price(
    input: f64,
    output: f64,
    cache_read: f64,
    long_context: Option<LongContextTier>,
) -> ModelPrice {
    ModelPrice {
        tier: PriceTier {
            input,
            cache_read,
            output,
            fast_multiplier: None,
        },
        long_context,
        cache_write_multiplier: 1.0,
    }
}

const fn codex_price(
    input: f64,
    cache_read: f64,
    output: f64,
    fast_multiplier: Option<f64>,
    long_input: f64,
    long_cache_read: f64,
    long_output: f64,
    long_fast_multiplier: Option<f64>,
) -> ModelPrice {
    ModelPrice {
        tier: PriceTier {
            input,
            cache_read,
            output,
            fast_multiplier,
        },
        long_context: Some(LongContextTier {
            threshold_tokens: 272_000,
            tier: PriceTier {
                input: long_input,
                cache_read: long_cache_read,
                output: long_output,
                fast_multiplier: long_fast_multiplier,
            },
        }),
        cache_write_multiplier: SHORT_CACHE_WRITE_MULTIPLIER,
    }
}

/// Exact pricing table from `packages/identity/src/usage-pricing.ts` (as of `2026-12-25`).
const PRICES: &[(&str, ModelPrice)] = &[
    // Anthropic
    ("claude-fable-5-2", claude_price(8.0, 40.0, 0.2, Some(2.0), None)),
    ("claude-mythos-5-2", claude_price(8.0, 40.0, 0.2, Some(2.0), None)),
    ("claude-fable-5-1", claude_price(10.0, 50.0, 0.25, None, None)),
    ("claude-mythos-5-1", claude_price(10.0, 50.0, 0.25, None, None)),
    ("claude-fable-5", claude_price(10.0, 50.0, 1.0, None, None)),
    ("claude-mythos-5", claude_price(10.0, 50.0, 1.0, None, None)),
    ("claude-opus-5-6", claude_price(4.0, 20.0, 0.2, Some(2.0), None)),
    ("claude-opus-5-5", claude_price(4.0, 20.0, 0.2, Some(2.0), None)),
    ("claude-opus-5", claude_price(5.0, 25.0, 0.5, Some(2.0), None)),
    ("claude-opus-4-8", claude_price(5.0, 25.0, 0.5, Some(2.0), None)),
    ("claude-opus-4-7", claude_price(5.0, 25.0, 0.5, None, None)),
    ("claude-opus-4-6", claude_price(5.0, 25.0, 0.5, None, None)),
    ("claude-opus-4-5", claude_price(5.0, 25.0, 0.5, None, None)),
    ("claude-sonnet-5-6", claude_price(2.0, 10.0, 0.1, None, None)),
    ("claude-sonnet-5-5", claude_price(2.0, 10.0, 0.1, None, None)),
    ("claude-sonnet-5", claude_price(2.0, 10.0, 0.2, None, None)),
    ("claude-sonnet-4-6", claude_price(3.0, 15.0, 0.3, None, None)),
    ("claude-sonnet-4-5", claude_price(3.0, 15.0, 0.3, None, None)),
    (
        "claude-haiku-5-5",
        claude_price(
            0.1,
            0.5,
            0.01,
            None,
            Some(LongContextTier {
                threshold_tokens: 100_000,
                tier: PriceTier {
                    input: 0.5,
                    cache_read: 0.05,
                    output: 2.5,
                    fast_multiplier: None,
                },
            }),
        ),
    ),
    ("claude-haiku-4-5", claude_price(1.0, 5.0, 0.1, None, None)),
    // OpenAI (Codex)
    ("gpt-6.3-astra", codex_price(8.0, 0.4, 40.0, Some(2.0), 16.0, 0.8, 60.0, Some(2.0))),
    ("gpt-6.2-astra", codex_price(8.0, 0.4, 40.0, Some(2.0), 16.0, 0.8, 60.0, Some(2.0))),
    ("gpt-6-astra", codex_price(10.0, 1.0, 50.0, Some(2.0), 20.0, 2.0, 75.0, Some(2.0))),
    ("gpt-6.2-sol", codex_price(2.0, 0.1, 10.0, Some(2.0), 4.0, 0.2, 15.0, Some(2.0))),
    ("gpt-6.1-sol", codex_price(2.0, 0.1, 10.0, Some(2.0), 4.0, 0.2, 15.0, Some(2.0))),
    ("gpt-6-sol", codex_price(2.0, 0.2, 10.0, Some(2.0), 4.0, 0.4, 15.0, Some(2.0))),
    ("gpt-6.1-terra", codex_price(1.0, 0.05, 5.0, Some(2.0), 2.0, 0.1, 7.5, Some(2.0))),
    ("gpt-6-luna", codex_price(0.1, 0.01, 0.5, Some(2.0), 0.2, 0.02, 0.75, Some(2.0))),
    ("gpt-5.6-sol", codex_price(5.0, 0.5, 30.0, Some(2.0), 10.0, 1.0, 45.0, Some(2.0))),
    ("gpt-5.6-terra", codex_price(2.0, 0.2, 12.0, Some(2.0), 4.0, 0.4, 18.0, Some(2.0))),
    ("gpt-5.6-luna", codex_price(0.2, 0.02, 1.2, Some(2.0), 0.4, 0.04, 1.8, Some(2.0))),
    // Google Gemini (AI Studio Standard tier / Antigravity)
    (
        "gemini-2.5-pro",
        gemini_price(
            1.25,
            10.0,
            0.125,
            Some(LongContextTier {
                threshold_tokens: 200_000,
                tier: PriceTier {
                    input: 2.5,
                    cache_read: 0.25,
                    output: 15.0,
                    fast_multiplier: None,
                },
            }),
        ),
    ),
    ("gemini-2.5-flash", gemini_price(0.3, 2.5, 0.03, None)),
    ("gemini-2.5-flash-lite", gemini_price(0.1, 0.4, 0.01, None)),
    (
        "gemini-3-pro",
        gemini_price(
            2.0,
            12.0,
            0.2,
            Some(LongContextTier {
                threshold_tokens: 200_000,
                tier: PriceTier {
                    input: 4.0,
                    cache_read: 0.4,
                    output: 18.0,
                    fast_multiplier: None,
                },
            }),
        ),
    ),
    (
        "gemini-3.1-pro",
        gemini_price(
            2.0,
            12.0,
            0.2,
            Some(LongContextTier {
                threshold_tokens: 200_000,
                tier: PriceTier {
                    input: 4.0,
                    cache_read: 0.4,
                    output: 18.0,
                    fast_multiplier: None,
                },
            }),
        ),
    ),
    ("gemini-3-flash", gemini_price(0.5, 3.0, 0.05, None)),
    ("gemini-3.1-flash-lite", gemini_price(0.25, 1.5, 0.025, None)),
    ("gemini-3.5-flash", gemini_price(1.5, 9.0, 0.15, None)),
    ("gemini-3.5-flash-lite", gemini_price(0.3, 2.5, 0.03, None)),
    ("gemini-3.6-flash", gemini_price(0.75, 3.75, 0.075, None)),
    ("gemini-3.7-flash", gemini_price(0.75, 3.75, 0.075, None)),
    ("gemini-3.8-flash", gemini_price(0.75, 3.75, 0.075, None)),
    ("gemini-4-neon", gemini_price(3.0, 15.0, 0.15, None)),
    ("gemini-4-carbon", gemini_price(4.0, 20.0, 0.2, None)),
    ("gemini-4-argon", gemini_price(4.0, 20.0, 0.2, None)),
    ("gemini-4-hydrogen", gemini_price(1.5, 7.5, 0.075, None)),
];

fn lookup_exact_price(key: &str) -> Option<ModelPrice> {
    PRICES
        .iter()
        .find_map(|(k, p)| if *k == key { Some(*p) } else { None })
}

fn strip_trailing_bracket_tag(s: &str) -> &str {
    if let Some(rest) = s.strip_suffix(']') {
        if let Some(open) = rest.rfind('[') {
            if !rest[open + 1..].contains(']') {
                return &s[..open];
            }
        }
    }
    s
}

/// Strips trailing `-v\d+(:\d+)?` (e.g. `-v1:0` or `-v2`).
fn strip_trailing_version_suffix(s: &str, require_colon: bool) -> &str {
    let Some(pos) = s.rfind("-v") else {
        return s;
    };
    let tail = &s[pos + 2..];
    if tail.is_empty() {
        return s;
    }
    if let Some((major, minor)) = tail.split_once(':') {
        if !major.is_empty()
            && !minor.is_empty()
            && major.bytes().all(|b| b.is_ascii_digit())
            && minor.bytes().all(|b| b.is_ascii_digit())
        {
            return &s[..pos];
        }
    } else if !require_colon && tail.bytes().all(|b| b.is_ascii_digit()) {
        return &s[..pos];
    }
    s
}

/// Strips trailing `-\d{8}` (8-digit date suffix).
fn strip_trailing_yyyymmdd(s: &str) -> &str {
    if s.len() > 9 {
        let split = s.len() - 9;
        if s.as_bytes()[split] == b'-'
            && s[split + 1..].bytes().all(|b| b.is_ascii_digit())
        {
            return &s[..split];
        }
    }
    s
}

/// Replaces `(\d+)\.(\d+)` with `$1-$2` for Antigravity Claude dot-version variants.
fn replace_digit_dot_digit(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    for (i, ch) in s.char_indices() {
        if ch == '.'
            && i > 0
            && i + 1 < bytes.len()
            && bytes[i - 1].is_ascii_digit()
            && bytes[i + 1].is_ascii_digit()
        {
            out.push('-');
        } else {
            out.push(ch);
        }
    }
    out
}

/// Looks up the published API price for `model`, supporting Anthropic, OpenAI/Codex,
/// Gemini family prefixes (longest match first), and Antigravity Claude variants.
pub fn price_for(model: &str) -> Option<ModelPrice> {
    if model.is_empty() {
        return None;
    }
    if let Some(p) = lookup_exact_price(model) {
        return Some(p);
    }
    let lower = model.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if let Some(p) = lookup_exact_price(&lower) {
        return Some(p);
    }
    let stripped = lower
        .strip_prefix("antigravity/")
        .or_else(|| lower.strip_prefix("google/"))
        .or_else(|| lower.strip_prefix("anthropic/"))
        .or_else(|| lower.strip_prefix("openai/"))
        .unwrap_or(&lower);
    let stripped = strip_trailing_bracket_tag(stripped);
    let stripped = strip_trailing_version_suffix(stripped, false);
    let stripped = strip_trailing_yyyymmdd(stripped);
    if let Some(p) = lookup_exact_price(stripped) {
        return Some(p);
    }

    // Antigravity Claude variants: e.g. `claude-opus-5-5-thinking`, `claude-opus-5-5-high`, `claude-sonnet-4.6`.
    if stripped.starts_with("claude-") {
        let mut base = stripped;
        loop {
            let next = base
                .strip_suffix("-thinking")
                .or_else(|| base.strip_suffix("-low"))
                .or_else(|| base.strip_suffix("-medium"))
                .or_else(|| base.strip_suffix("-high"))
                .or_else(|| base.strip_suffix("-xhigh"))
                .or_else(|| base.strip_suffix("-max"));
            match next {
                Some(v) if !v.is_empty() => base = v,
                _ => break,
            }
        }
        let claude_key = replace_digit_dot_digit(base);
        if let Some(p) = lookup_exact_price(&claude_key) {
            return Some(p);
        }
    }

    // Gemini family prefixes (longest match first, delimited by `-`).
    if stripped.starts_with("gemini-") {
        let mut best: Option<(usize, ModelPrice)> = None;
        for (key, price) in PRICES {
            if !key.starts_with("gemini-") {
                continue;
            }
            let matched = stripped == *key
                || (stripped.len() > key.len()
                    && stripped.starts_with(*key)
                    && stripped.as_bytes()[key.len()] == b'-');
            if matched && best.is_none_or(|(len, _)| key.len() > len) {
                best = Some((key.len(), *price));
            }
        }
        if let Some((_, price)) = best {
            return Some(price);
        }
    }

    None
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestTokens {
    /// Uncached input tokens.
    pub input: u64,
    pub cache_read: u64,
    /// Claude 5-minute cache writes (or OpenAI/Gemini short cache writes).
    pub cache_write_5m: u64,
    /// Claude 1-hour cache writes.
    pub cache_write_1h: u64,
    /// Output tokens including reasoning.
    pub output: u64,
    pub fast: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestSpeed {
    Standard,
    Fast,
}

/// What each type of token cost, in USD.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostByType {
    /// Uncached input.
    pub input: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
}

impl CostByType {
    fn total(&self) -> f64 {
        self.input + self.cache_read + self.cache_write + self.output
    }

    fn map(self, f: impl Fn(f64) -> f64) -> Self {
        Self {
            input: f(self.input),
            cache_read: f(self.cache_read),
            cache_write: f(self.cache_write),
            output: f(self.output),
        }
    }

    fn add(&mut self, other: Self) {
        self.input += other.input;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.output += other.output;
    }
}

fn rounded_usd(usd: f64) -> f64 {
    (usd * 1e6).round() / 1e6
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeasuredCost {
    pub cost_usd: Option<f64>,
    /// The parts of `cost_usd`, all zero without a price.
    pub by_type: CostByType,
    pub fast_extra_usd: Option<f64>,
}

/// True when this request's prompt is billed at the model's long-context rate.
pub fn is_long_context(model: &str, tokens: &RequestTokens) -> bool {
    let Some(long) = price_for(model).and_then(|p| p.long_context) else {
        return false;
    };
    let prompt = tokens
        .input
        .saturating_add(tokens.cache_read)
        .saturating_add(tokens.cache_write_5m)
        .saturating_add(tokens.cache_write_1h);
    prompt > long.threshold_tokens
}

/// Estimated USD of each type of token, billed in one tier, or `None` when the model is unpriced.
pub fn tier_cost_by_type(model: &str, long: bool, tokens: &RequestTokens) -> Option<CostByType> {
    let price = price_for(model)?;
    let tier = match (long, price.long_context) {
        (true, Some(lc)) => lc.tier,
        _ => price.tier,
    };
    let multiplier = if tokens.fast {
        tier.fast_multiplier.unwrap_or(1.0)
    } else {
        1.0
    };
    let per_token = CostByType {
        input: (tokens.input as f64) * tier.input,
        cache_read: (tokens.cache_read as f64) * tier.cache_read,
        cache_write: (tokens.cache_write_5m as f64) * tier.input * price.cache_write_multiplier
            + (tokens.cache_write_1h as f64) * tier.input * 2.0,
        output: (tokens.output as f64) * tier.output,
    };
    Some(per_token.map(|usd| (usd * multiplier) / 1_000_000.0))
}

/// Estimated USD for token counts billed in one tier, or `None` when the model is unpriced.
pub fn tier_cost(model: &str, long: bool, tokens: &RequestTokens) -> Option<f64> {
    tier_cost_by_type(model, long, tokens).map(|cost| cost.total())
}

/// Estimated USD for one request, or `None` when the model is unpriced.
pub fn request_cost(model: &str, tokens: &RequestTokens) -> Option<f64> {
    tier_cost(model, is_long_context(model, tokens), tokens)
}

/// Prices an observed request with optional speed evidence (unsupported fast rates are unpriced).
pub fn measured_request_cost(
    model: &str,
    tokens: &RequestTokens,
    speed: Option<RequestSpeed>,
    long: bool,
) -> MeasuredCost {
    let standard_tokens = RequestTokens {
        fast: false,
        ..*tokens
    };
    let Some(by_type) = tier_cost_by_type(model, long, &standard_tokens) else {
        return MeasuredCost {
            cost_usd: None,
            by_type: CostByType::default(),
            fast_extra_usd: None,
        };
    };
    let standard = by_type.total();
    if speed != Some(RequestSpeed::Fast) {
        return MeasuredCost {
            cost_usd: Some(standard),
            by_type,
            fast_extra_usd: if speed == Some(RequestSpeed::Standard) {
                Some(0.0)
            } else {
                None
            },
        };
    }
    let price = price_for(model);
    let multiplier = if long {
        price
            .and_then(|p| p.long_context)
            .and_then(|lc| lc.tier.fast_multiplier)
    } else {
        price.and_then(|p| p.tier.fast_multiplier)
    };
    let Some(mult) = multiplier else {
        return MeasuredCost {
            cost_usd: None,
            by_type: CostByType::default(),
            fast_extra_usd: None,
        };
    };
    let cost = standard * mult;
    MeasuredCost {
        cost_usd: Some(cost),
        by_type: by_type.map(|usd| usd * mult),
        fast_extra_usd: Some((cost - standard).max(0.0)),
    }
}

/// Verified model buckets use inclusive input, even when handling a malformed counter.
pub fn estimate_usage_bucket_usd(
    model: &str,
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
) -> Option<f64> {
    estimate_usage_bucket_usd_with_input(
        model,
        input,
        output,
        cache_read,
        cache_write,
        BucketInput::Inclusive,
    )
}

#[derive(Clone, Copy)]
pub enum BucketInput {
    Inclusive,
    Uncached,
}

/// The counter convention must come from the source, never the cache ratio.
pub fn estimate_usage_bucket_usd_with_input(
    model: &str,
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
    input_kind: BucketInput,
) -> Option<f64> {
    let price = price_for(model)?;
    let clamp = |v: f64| if v.is_finite() && v > 0.0 { v } else { 0.0 };
    let input = clamp(input);
    let output = clamp(output);
    let cache_read = clamp(cache_read);
    let cache_write = clamp(cache_write);
    let uncached_input = match input_kind {
        BucketInput::Inclusive => (input - cache_read - cache_write).max(0.0),
        BucketInput::Uncached => input,
    };
    let per_token = uncached_input * price.tier.input
        + cache_read * price.tier.cache_read
        + cache_write * price.tier.input * price.cache_write_multiplier
        + output * price.tier.output;
    Some(per_token / 1_000_000.0)
}

/// Standard-rate cache savings against uncached input, net of cache-write premiums.
pub fn estimate_cache_savings_usd(model: &str, cache_read: f64, cache_write: f64) -> Option<f64> {
    let price = price_for(model)?;
    let clamp = |v: f64| if v.is_finite() && v > 0.0 { v } else { 0.0 };
    let read = clamp(cache_read);
    let write = clamp(cache_write);
    Some(
        (read * (price.tier.input - price.tier.cache_read)
            - write * price.tier.input * (price.cache_write_multiplier - 1.0))
            / 1_000_000.0,
    )
}

// ---------------------------------------------------------------------------
// 3. Public Model ID Validation & Normalization (exact match to TS regexes)
// ---------------------------------------------------------------------------

fn is_digits_len(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

/// Matches `^claude-(opus|sonnet|haiku|fable|mythos)-[0-9]{1,4}(-[0-9]{1,4}){0,2}$` (len <= 96).
pub fn is_public_claude_model_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 96 {
        return false;
    }
    let Some(rest) = value.strip_prefix("claude-") else {
        return false;
    };
    let Some((family, nums)) = rest.split_once('-') else {
        return false;
    };
    if !matches!(family, "opus" | "sonnet" | "haiku" | "fable" | "mythos") {
        return false;
    }
    let parts: Vec<&str> = nums.split('-').collect();
    (1..=3).contains(&parts.len()) && parts.iter().all(|p| is_digits_len(p, 1, 4))
}

fn is_codex_model_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 96 {
        return false;
    }
    if matches!(value, "codex-mini" | "codex-auto-review") {
        return true;
    }
    if let Some(rest) = value.strip_prefix('o') {
        let digits_part = rest
            .strip_suffix("-mini")
            .or_else(|| rest.strip_suffix("-pro"))
            .unwrap_or(rest);
        return is_digits_len(digits_part, 1, 4);
    }
    let Some(rest) = value.strip_prefix("gpt-") else {
        return false;
    };
    let version = if let Some(v) = rest.strip_suffix("-codex-mini") {
        v
    } else if let Some(v) = rest.strip_suffix("-codex-spark") {
        v
    } else if let Some(v) = rest.strip_suffix("-codex-max") {
        v
    } else if let Some(v) = rest.strip_suffix("-codex") {
        v
    } else if let Some(v) = rest.strip_suffix("-mini") {
        v
    } else if let Some(v) = rest.strip_suffix("-nano") {
        v
    } else if let Some(v) = rest.strip_suffix("-pro") {
        v
    } else if let Some(v) = rest.strip_suffix("-astra") {
        v
    } else if let Some(v) = rest.strip_suffix("-sol") {
        v
    } else if let Some(v) = rest.strip_suffix("-terra") {
        v
    } else if let Some(v) = rest.strip_suffix("-luna") {
        v
    } else {
        rest
    };
    let parts: Vec<&str> = version.split('.').collect();
    (1..=3).contains(&parts.len()) && parts.iter().all(|p| is_digits_len(p, 1, 4))
}

/// Matches `^(?:gemini|claude|gpt)-[a-z0-9]+(?:[._-][a-z0-9]+)*$` (len <= 96).
fn is_agy_model_id(value: &str) -> bool {
    is_model_of(&["gemini", "claude", "gpt"], value)
}

/// The same for the names of other makers' models.
fn is_model_of(makers: &[&str], value: &str) -> bool {
    if value.is_empty() || value.len() > 96 {
        return false;
    }
    let rest = makers.iter().find_map(|maker| value.strip_prefix(maker)?.strip_prefix('-'));
    let Some(rest) = rest else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    let bytes = rest.as_bytes();
    let is_alnum = |b: u8| matches!(b, b'a'..=b'z' | b'0'..=b'9');
    let is_sep = |b: u8| matches!(b, b'.' | b'_' | b'-');
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    let mut prev_sep = false;
    for &b in bytes {
        if is_alnum(b) {
            prev_sep = false;
        } else if is_sep(b) {
            if prev_sep {
                return false;
            }
            prev_sep = true;
        } else {
            return false;
        }
    }
    true
}

/// Matches `isUsageModelId` from `packages/identity/src/usage-summary.ts` for V1's 3 runtimes.
pub fn is_usage_model_id(runtime: RuntimeId, value: &str) -> bool {
    if value.is_empty() || value.len() > 96 {
        return false;
    }
    match runtime {
        RuntimeId::Claude => is_public_claude_model_id(value),
        RuntimeId::Codex => is_codex_model_id(value),
        RuntimeId::Agy => is_agy_model_id(value),
        RuntimeId::Grok => is_model_of(&["grok"], value),
        RuntimeId::Dsh => is_model_of(&["deepseek"], value),
        RuntimeId::Devin => is_model_of(&["swe", "gemini", "claude", "gpt", "grok", "deepseek", "kimi", "glm"], value),
    }
}

/// Matches `normalizeModel` from `apps/bosund/src/inventory/pricing.ts`.
pub fn normalize_model(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return "unknown".to_owned();
    };
    let lower = raw.trim().to_ascii_lowercase();
    let no_bracket = strip_trailing_bracket_tag(&lower).trim();
    let after_slash = no_bracket
        .rsplit_once('/')
        .map_or(no_bracket, |(_, rhs)| rhs);
    let no_ver = strip_trailing_version_suffix(after_slash, false);
    let model = strip_trailing_yyyymmdd(no_ver);

    // Match `(?:^|\.)(claude-[a-z]+-\d+(?:-\d+)?)$`
    let candidate = model.rsplit('.').next().unwrap_or(model);
    if is_simple_claude_normalized(candidate) {
        return candidate.to_owned();
    }
    if model.is_empty() {
        "unknown".to_owned()
    } else {
        model.to_owned()
    }
}

fn is_simple_claude_normalized(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("claude-") else {
        return false;
    };
    let Some((family, nums)) = rest.split_once('-') else {
        return false;
    };
    if family.is_empty() || !family.bytes().all(|b| b.is_ascii_lowercase()) {
        return false;
    }
    let parts: Vec<&str> = nums.split('-').collect();
    (1..=2).contains(&parts.len())
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

fn validate_ymd(year: i32, month: u32, day: u32) -> bool {
    (2020..=2099).contains(&year) && NaiveDate::from_ymd_opt(year, month, day).is_some()
}

/// Matches `publicModelId` from `apps/bosund/src/inventory/log-parsers.ts`.
pub fn public_model_id(runtime: RuntimeId, raw: Option<&str>) -> Option<String> {
    let raw = raw.filter(|s| !s.is_empty())?;
    let lower = raw.trim().to_ascii_lowercase();
    let label = lower.strip_suffix("[1m]").unwrap_or(&lower);

    let unwrapped: String = match runtime {
        RuntimeId::Codex => label.strip_prefix("openai/").unwrap_or(label).to_owned(),
        RuntimeId::Claude => {
            let bedrock = label
                .strip_prefix("us.anthropic.")
                .or_else(|| label.strip_prefix("eu.anthropic."))
                .or_else(|| label.strip_prefix("apac.anthropic."))
                .or_else(|| label.strip_prefix("global.anthropic."))
                .or_else(|| label.strip_prefix("anthropic."));
            if let Some(inner) = bedrock {
                strip_trailing_version_suffix(inner, true).to_owned()
            } else {
                label.strip_prefix("anthropic/").unwrap_or(label).to_owned()
            }
        }
        RuntimeId::Agy => {
            let stripped = label
                .strip_prefix("antigravity/")
                .or_else(|| label.strip_prefix("google/"))
                .or_else(|| label.strip_prefix("anthropic/"))
                .or_else(|| label.strip_prefix("openai/"))
                .unwrap_or(label);
            let stripped = strip_trailing_version_suffix(stripped, false);
            strip_trailing_yyyymmdd(stripped).to_owned()
        }
        // dsh names the provider and the model in a JSON list.
        RuntimeId::Dsh => match serde_json::from_str::<Vec<String>>(label) {
            Ok(parts) => parts.last()?.clone(),
            Err(_) => label.to_owned(),
        },
        RuntimeId::Grok | RuntimeId::Devin => label.to_owned(),
    };

    let model: &str = match runtime {
        RuntimeId::Claude => {
            // Check trailing `-(20[2-9]\d)(\d{2})(\d{2})$`
            if unwrapped.len() > 9 {
                let split = unwrapped.len() - 9;
                let tail = &unwrapped[split..];
                if tail.starts_with("-20")
                    && tail.as_bytes()[3].is_ascii_digit()
                    && (b'2'..=b'9').contains(&tail.as_bytes()[3])
                    && tail[1..].bytes().all(|b| b.is_ascii_digit())
                {
                    let y: i32 = tail[1..5].parse().ok()?;
                    let m: u32 = tail[5..7].parse().ok()?;
                    let d: u32 = tail[7..9].parse().ok()?;
                    if !validate_ymd(y, m, d) {
                        return None;
                    }
                    &unwrapped[..split]
                } else {
                    &unwrapped
                }
            } else {
                &unwrapped
            }
        }
        RuntimeId::Codex => {
            // Check trailing `-(20[2-9]\d)-(\d{2})-(\d{2})$`
            if unwrapped.len() > 11 {
                let split = unwrapped.len() - 11;
                let tail = &unwrapped[split..];
                let b = tail.as_bytes();
                if b[0] == b'-'
                    && b[1] == b'2'
                    && b[2] == b'0'
                    && (b'2'..=b'9').contains(&b[3])
                    && b[4].is_ascii_digit()
                    && b[5] == b'-'
                    && b[6].is_ascii_digit()
                    && b[7].is_ascii_digit()
                    && b[8] == b'-'
                    && b[9].is_ascii_digit()
                    && b[10].is_ascii_digit()
                {
                    let y: i32 = tail[1..5].parse().ok()?;
                    let m: u32 = tail[6..8].parse().ok()?;
                    let d: u32 = tail[9..11].parse().ok()?;
                    if !validate_ymd(y, m, d) {
                        return None;
                    }
                    &unwrapped[..split]
                } else {
                    &unwrapped
                }
            } else {
                &unwrapped
            }
        }
        _ => &unwrapped,
    };

    is_usage_model_id(runtime, model).then(|| model.to_owned())
}

// ---------------------------------------------------------------------------
// 4. Rate Limits & Claude Live Quota Probe (`probe_claude_usage`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RateLimitStatus {
    Allowed,
    AllowedWarning,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RateLimitSource {
    Event,
    Probe,
    SessionLog,
    ErrorText,
}

impl RateLimitSource {
    const fn rank(self) -> u8 {
        match self {
            RateLimitSource::Probe => 3,
            RateLimitSource::Event => 2,
            RateLimitSource::SessionLog => 1,
            RateLimitSource::ErrorText => 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitObservation {
    pub account: String,
    pub runtime: RuntimeId,
    pub native: Option<String>,
    pub status: RateLimitStatus,
    /// Normalized utilization in `0.0..=1.0`, or `None` when only a rejection was observed.
    pub utilization: Option<f64>,
    /// Epoch milliseconds, or `None` when unknown.
    pub reset_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_minutes: Option<i64>,
    pub source: RateLimitSource,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitState {
    pub account: String,
    pub runtime: RuntimeId,
    pub window: LimitWindowKind,
    pub native: String,
    pub status: RateLimitStatus,
    pub utilization: Option<f64>,
    pub reset_at: Option<i64>,
    pub window_minutes: Option<i64>,
    pub limited: bool,
    pub source: RateLimitSource,
    pub at: i64,
}

pub fn map_window(
    runtime: RuntimeId,
    native: Option<&str>,
    window_minutes: Option<i64>,
) -> LimitWindowKind {
    if let Some(m) = window_minutes {
        if m == 300 {
            return LimitWindowKind::FiveHour;
        }
        if m == 10_080 {
            return LimitWindowKind::Weekly;
        }
    }
    let Some(native) = native else {
        return LimitWindowKind::Unknown;
    };
    let label = native.to_ascii_lowercase();
    match runtime {
        RuntimeId::Claude => {
            if label == "five_hour" {
                LimitWindowKind::FiveHour
            } else if label.starts_with("seven_day") {
                LimitWindowKind::Weekly
            } else {
                LimitWindowKind::Unknown
            }
        }
        RuntimeId::Codex => {
            let part = label.rsplit(':').next().unwrap_or(&label);
            match part {
                "primary" => LimitWindowKind::Primary,
                "secondary" => LimitWindowKind::Secondary,
                _ => LimitWindowKind::Unknown,
            }
        }
        RuntimeId::Agy => match label.as_str() {
            "5h" | "five_hour" => LimitWindowKind::FiveHour,
            "weekly" | "seven_day" => LimitWindowKind::Weekly,
            _ => LimitWindowKind::Unknown,
        },
        RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => LimitWindowKind::Unknown,
    }
}

pub fn runtime_limit_is_current(reset_at: Option<i64>, observed_at: Option<i64>, now_ms: i64) -> bool {
    if let Some(reset) = reset_at {
        return reset > now_ms && reset <= MAX_SAFE_TIMESTAMP_MS;
    }
    let Some(at) = observed_at else {
        return false;
    };
    at > 0 && now_ms >= at && now_ms - at < NO_RESET_MAX_AGE_MS
}

pub fn accepts_rate_limit_observation(
    previous: &RateLimitObservation,
    next: &RateLimitObservation,
) -> bool {
    let older_log_window = |log: &RateLimitObservation, current: &RateLimitObservation| {
        log.source == RateLimitSource::SessionLog
            && log.reset_at.is_some()
            && current.reset_at.is_some()
            && log.reset_at.unwrap() < current.reset_at.unwrap()
            && current.reset_at.unwrap() > log.at
            && (log.window_minutes.is_none()
                || current.window_minutes.is_none()
                || log.window_minutes == current.window_minutes)
    };
    if next.runtime == RuntimeId::Codex
        && previous.runtime == RuntimeId::Codex
        && next.account == previous.account
        && next.native == previous.native
    {
        if older_log_window(next, previous) {
            return false;
        }
        if next.status != RateLimitStatus::Rejected && older_log_window(previous, next) {
            return true;
        }
    }
    next.at > previous.at
        || (next.at == previous.at && next.source.rank() >= previous.source.rank())
}

#[derive(Debug, Default, Clone)]
pub struct RateLimitBook {
    entries: HashMap<(String, String), RateLimitState>,
}

impl RateLimitBook {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn observe(&mut self, obs: &RateLimitObservation) -> bool {
        let native = obs.native.clone().unwrap_or_else(|| "unknown".to_owned());
        let key = (obs.account.clone(), native.clone());
        if let Some(prev) = self.entries.get(&key) {
            let prev_obs = RateLimitObservation {
                account: prev.account.clone(),
                runtime: prev.runtime,
                native: Some(prev.native.clone()),
                status: prev.status,
                utilization: prev.utilization,
                reset_at: prev.reset_at,
                window_minutes: prev.window_minutes,
                source: prev.source,
                at: prev.at,
            };
            if !accepts_rate_limit_observation(&prev_obs, obs) {
                return false;
            }
        }
        let previous = self.entries.get(&key);
        let carry = previous.filter(|p| {
            p.reset_at.is_some_and(|r| r > obs.at)
                && (obs.reset_at.is_none() || obs.reset_at == p.reset_at)
        });
        let reset_at = obs.reset_at.or_else(|| carry.and_then(|c| c.reset_at));
        let window_minutes = obs
            .window_minutes
            .or_else(|| previous.and_then(|p| p.window_minutes));
        let live_claude_block = obs.runtime == RuntimeId::Claude
            && obs.source == RateLimitSource::Probe
            && carry.is_some_and(|c| {
                c.source == RateLimitSource::Event && c.status == RateLimitStatus::Rejected
            });
        let status = if live_claude_block {
            RateLimitStatus::Rejected
        } else {
            obs.status
        };
        let next = RateLimitState {
            account: obs.account.clone(),
            runtime: obs.runtime,
            window: map_window(obs.runtime, Some(&native), window_minutes),
            native,
            status,
            utilization: obs
                .utilization
                .or_else(|| carry.and_then(|c| c.utilization)),
            reset_at,
            window_minutes,
            limited: status == RateLimitStatus::Rejected
                && reset_at.map_or(true, |r| r > obs.at),
            source: if live_claude_block {
                RateLimitSource::Event
            } else {
                obs.source
            },
            at: obs.at,
        };
        self.entries.insert(key, next);
        true
    }

    pub fn list(&self, now_ms: i64) -> Vec<RateLimitState> {
        let mut out: Vec<RateLimitState> = self
            .entries
            .values()
            .map(|state| {
                if runtime_limit_is_current(state.reset_at, Some(state.at), now_ms) {
                    state.clone()
                } else {
                    RateLimitState {
                        limited: false,
                        utilization: None,
                        ..state.clone()
                    }
                }
            })
            .collect();
        out.sort_by(|a, b| a.account.cmp(&b.account).then_with(|| a.native.cmp(&b.native)));
        out
    }
}

fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let dt = DateTime::parse_from_rfc3339(raw).ok()?;
    let ms = dt.timestamp_millis();
    (ms > 0 && ms <= MAX_SAFE_TIMESTAMP_MS).then_some(ms)
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    if let Some(s) = v.as_str() {
        return parse_rfc3339_ms(s);
    }
    let n = v.as_i64()?;
    (n > 0 && n <= MAX_SAFE_TIMESTAMP_MS).then_some(n)
}

fn parse_codex_reset_seconds_ms(val: Option<&Value>) -> Option<i64> {
    let n = val?.as_f64().filter(|x| x.is_finite() && *x > 0.0)?;
    let ms = if n < 1_000_000_000_000.0 {
        (n * 1000.0).round() as i64
    } else {
        n.round() as i64
    };
    (ms > 0 && ms <= MAX_SAFE_TIMESTAMP_MS).then_some(ms)
}

/// Extracts `RateLimitObservation`s from a Codex `rate_limits` object (session log or live probe).
pub fn codex_rate_limit_observations(
    account: &str,
    raw: &Value,
    at: i64,
    source: RateLimitSource,
    bucket: Option<&str>,
) -> Vec<RateLimitObservation> {
    let Some(limits) = raw.as_object() else {
        return Vec::new();
    };
    let limit_id = bucket.or_else(|| {
        limits
            .get("limitId")
            .or_else(|| limits.get("limit_id"))
            .and_then(Value::as_str)
    });
    let mut out = Vec::new();
    for slot in ["primary", "secondary"] {
        let Some(w) = limits.get(slot).and_then(Value::as_object) else {
            continue;
        };
        let Some(percent) = w
            .get("usedPercent")
            .or_else(|| w.get("used_percent"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
        else {
            continue;
        };
        let reset_at = parse_codex_reset_seconds_ms(w.get("resetsAt").or_else(|| w.get("resets_at")));
        let window_minutes = w
            .get("windowDurationMins")
            .or_else(|| w.get("window_minutes"))
            .and_then(Value::as_i64)
            .filter(|&m| m > 0);
        let status = if percent >= 100.0 {
            RateLimitStatus::Rejected
        } else if percent >= 85.0 {
            RateLimitStatus::AllowedWarning
        } else {
            RateLimitStatus::Allowed
        };
        let native = match limit_id {
            Some(id) => format!("{id}:{slot}"),
            None => slot.to_owned(),
        };
        out.push(RateLimitObservation {
            account: account.to_owned(),
            runtime: RuntimeId::Codex,
            native: Some(native),
            status,
            utilization: Some((percent / 100.0).clamp(0.0, 1.0)),
            reset_at,
            window_minutes,
            source,
            at,
        });
    }
    out
}

/// Parses Claude `get_usage` response into `RateLimitObservation`s, matching
/// `apps/bosund/src/inventory/claude-usage.ts` (`claudeUsageObservations`).
pub fn claude_usage_observations(
    account: &str,
    raw: &Value,
    at: i64,
) -> Vec<RateLimitObservation> {
    let Some(response) = raw.as_object() else {
        return Vec::new();
    };
    if response.get("rate_limits_available").and_then(Value::as_bool) != Some(true) {
        return Vec::new();
    }
    let Some(limits) = response.get("rate_limits").and_then(Value::as_object) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for native in CLAUDE_FLAT_WINDOWS {
        let Some(data) = limits.get(native).and_then(Value::as_object) else {
            continue;
        };
        if let Some(obs) = parse_claude_window_observation(account, native, data, at) {
            out.push(obs);
        }
    }
    out
}

fn parse_claude_window_observation(
    account: &str,
    native: &str,
    data: &serde_json::Map<String, Value>,
    at: i64,
) -> Option<RateLimitObservation> {
    let used_pct = data
        .get("utilization")
        .or_else(|| data.get("percent"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0);
    let status_raw = data.get("status").and_then(Value::as_str);
    let blocked_raw = data.get("blocked").and_then(Value::as_bool);
    let utilization = used_pct.map(|u| (u / 100.0).min(1.0));
    let rejected = status_raw == Some("rejected")
        || blocked_raw == Some(true)
        || utilization.is_some_and(|u| u >= 1.0);
    if utilization.is_none() && !rejected {
        return None;
    }
    let status = if rejected {
        RateLimitStatus::Rejected
    } else if status_raw == Some("allowed_warning") || used_pct.is_some_and(|u| u >= 85.0) {
        RateLimitStatus::AllowedWarning
    } else {
        RateLimitStatus::Allowed
    };
    let reset_at = data
        .get("resets_at")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms);

    Some(RateLimitObservation {
        account: account.to_owned(),
        runtime: RuntimeId::Claude,
        native: Some(native.to_owned()),
        status,
        utilization,
        reset_at,
        window_minutes: None,
        source: RateLimitSource::Probe,
        at,
    })
}

fn claude_family_meta(native: &str) -> Option<(&'static str, &'static str)> {
    match native {
        "seven_day_opus" => Some(("opus", "Claude Opus")),
        "seven_day_sonnet" => Some(("sonnet", "Claude Sonnet")),
        "seven_day_fable" => Some(("fable", "Claude Fable")),
        "seven_day_mythos" => Some(("mythos", "Claude Mythos")),
        "seven_day_haiku" => Some(("haiku", "Claude Haiku")),
        _ => None,
    }
}

fn sanitize_group_key(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_end_matches('-');
    if trimmed.is_empty() {
        "model".to_owned()
    } else {
        trimmed.to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUsageParsed {
    pub plan: Option<String>,
    pub rate_limits_available: bool,
    pub observations: Vec<RateLimitObservation>,
    pub limits: Vec<RuntimeLimitSummary>,
    pub quota_groups: Vec<RuntimeQuotaGroup>,
}

/// Parses a Claude `get_usage` response JSON into:
/// - `observations`: `Vec<RateLimitObservation>` (for `RateLimitBook` & `inventory.usage.accounts`)
/// - `limits`: `Vec<RuntimeLimitSummary>` (5h & weekly account-wide limits, marking `limited: true`
///   whenever normalized utilization >= 1.0 or `status == "rejected"`)
/// - `quota_groups`: `Vec<RuntimeQuotaGroup>` (default account group + per-model-family groups!)
pub fn parse_claude_usage_response(
    account_id: &str,
    raw: &Value,
    observed_at_ms: i64,
) -> ClaudeUsageParsed {
    let plan = raw
        .get("subscription_type")
        .or_else(|| raw.get("initializationPlan"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "pro" | "max" | "team" | "enterprise"));
    let rate_limits_available = raw
        .get("rate_limits_available")
        .and_then(Value::as_bool)
        == Some(true);

    let observations = claude_usage_observations(account_id, raw, observed_at_ms);

    let mut book = RateLimitBook::new();
    for obs in &observations {
        book.observe(obs);
    }
    let states = book.list(observed_at_ms);

    // Build account-wide `Vec<RuntimeLimitSummary>` matching `summarizeWindows`.
    let summarized = summarize_windows(&states);
    let limits: Vec<RuntimeLimitSummary> = summarized
        .iter()
        .map(|w| RuntimeLimitSummary {
            window: w.window,
            remaining: w.remaining,
            reset_at: w.reset_at,
            observed_at: Some(w.observed_at),
            limited: w.limited,
        })
        .collect();

    // Build structured `Vec<RuntimeQuotaGroup>`:
    // 1. Default group (`key: "default"`, `label: None`) with account-wide `five_hour` & `weekly`.
    let mut quota_groups: Vec<RuntimeQuotaGroup> = Vec::new();
    let mut default_windows: Vec<RuntimeQuotaWindow> = Vec::new();
    for obs in &observations {
        let native = obs.native.as_deref().unwrap_or_default();
        if native == "five_hour" || native == "seven_day" {
            let window = map_window(RuntimeId::Claude, Some(native), None);
            let remaining = obs.utilization.map(|u| (1.0 - u).clamp(0.0, 1.0));
            let limited = obs.status == RateLimitStatus::Rejected
                || obs.utilization.is_some_and(|u| u >= 1.0);
            if remaining.is_some() || limited {
                default_windows.push(RuntimeQuotaWindow {
                    window,
                    remaining,
                    reset_at: obs.reset_at,
                    observed_at: Some(observed_at_ms),
                    limited,
                    not_started: None,
                });
            }
        }
    }
    if !default_windows.is_empty() {
        quota_groups.push(RuntimeQuotaGroup {
            key: "default".to_owned(),
            label: None,
            windows: default_windows,
        });
    }

    // 2. Per-model-family groups from flat `seven_day_<family>` keys.
    let mut seen_group_keys: HashSet<String> = HashSet::new();
    for obs in &observations {
        let native = obs.native.as_deref().unwrap_or_default();
        let Some((family_key, family_label)) = claude_family_meta(native) else {
            continue;
        };
        let remaining = obs.utilization.map(|u| (1.0 - u).clamp(0.0, 1.0));
        let limited = obs.status == RateLimitStatus::Rejected
            || obs.utilization.is_some_and(|u| u >= 1.0);
        if remaining.is_none() && !limited {
            continue;
        }
        if seen_group_keys.insert(family_key.to_owned()) {
            quota_groups.push(RuntimeQuotaGroup {
                key: family_key.to_owned(),
                label: Some(family_label.to_owned()),
                windows: vec![RuntimeQuotaWindow {
                    window: LimitWindowKind::Weekly,
                    remaining,
                    reset_at: obs.reset_at,
                    observed_at: Some(observed_at_ms),
                    limited,
                    not_started: None,
                }],
            });
        }
    }

    // 3. Additive `rate_limits.model_scoped` array (e.g. `{ display_name: "Fable", utilization, resets_at }`).
    if rate_limits_available {
        if let Some(scoped) = raw
            .get("rate_limits")
            .and_then(|rl| rl.get("model_scoped"))
            .and_then(Value::as_array)
        {
            for entry in scoped {
                if quota_groups.len() >= 16 {
                    break;
                }
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                let Some(display_name) = obj
                    .get("display_name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let key = sanitize_group_key(display_name);
                if seen_group_keys.contains(&key) {
                    continue;
                }
                let Some(obs) =
                    parse_claude_window_observation(account_id, &format!("seven_day_{key}"), obj, observed_at_ms)
                else {
                    continue;
                };
                let remaining = obs.utilization.map(|u| (1.0 - u).clamp(0.0, 1.0));
                let limited = obs.status == RateLimitStatus::Rejected
                    || obs.utilization.is_some_and(|u| u >= 1.0);
                if remaining.is_none() && !limited {
                    continue;
                }
                seen_group_keys.insert(key.clone());
                let label: String = display_name.chars().take(64).collect();
                quota_groups.push(RuntimeQuotaGroup {
                    key,
                    label: Some(label),
                    windows: vec![RuntimeQuotaWindow {
                        window: LimitWindowKind::Weekly,
                        remaining,
                        reset_at: obs.reset_at,
                        observed_at: Some(observed_at_ms),
                        limited,
                        not_started: None,
                    }],
                });
            }
        }
    }

    ClaudeUsageParsed {
        plan,
        rate_limits_available,
        observations,
        limits,
        quota_groups,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUsageProbeResult {
    pub account_id: Option<String>,
    pub account_email: Option<String>,
    pub plan: Option<String>,
    pub rate_limits_available: bool,
    pub observed_at: i64,
    pub observations: Vec<RateLimitObservation>,
    pub limits: Vec<RuntimeLimitSummary>,
    pub quota_groups: Vec<RuntimeQuotaGroup>,
    pub rate_limited: bool,
    /// Why there are no limits, as far as the CLI tells.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<QuotaErrorReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<RuntimeModel>>,
}

async fn write_json_line(
    stdin: &mut tokio::process::ChildStdin,
    value: &Value,
) -> std::io::Result<()> {
    let mut line = serde_json::to_string(value)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    line.push('\n');
    stdin.write_all(line.as_bytes()).await?;
    stdin.flush().await
}

fn looks_rate_limited(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("429")
        || lower.contains("rate_limit")
        || lower.contains("rate limit")
        || lower.contains("too many requests")
}

/// Runs Claude Code in metadata-only `stream-json` mode (matching `@anthropic-ai/claude-agent-sdk`
/// without `--bare`, so OAuth / Keychain auth remains readable while hooks, tools, MCP, and
/// session persistence are disabled), sends `control_request` `initialize` + `get_usage`
/// (`skip_behaviors: true`), and parses 5h, weekly, and per-model-family windows into both
/// `limits` and `quota_groups`.
pub async fn probe_claude_usage(
    binary: &Path,
    expected_email: Option<&str>,
    timeout_secs: u64,
) -> Result<ClaudeUsageProbeResult, UsageHistoryError> {
    let dur = Duration::from_secs(timeout_secs.max(1));
    tokio::time::timeout(dur, probe_claude_usage_inner(binary, expected_email, None))
        .await
        .map_err(|_| UsageHistoryError::Timeout)?
}

/// Only called after checking Claude usage consent. Do not infer ownership
/// of an existing anonymous cache. Bind a new sample to the same login at
/// both ends of the probe or discard it if the user switched accounts.
/// The flag indicates whether the login is backed by local metadata.
pub(crate) async fn probe_local_claude_usage(
    binary: &Path,
    config: &Path,
    timeout_secs: u64,
) -> Result<(ClaudeUsageProbeResult, bool), UsageHistoryError> {
    let before = read_claude_identity(config);
    let dur = Duration::from_secs(timeout_secs.max(1));
    let sample = tokio::time::timeout(dur, probe_claude_usage_inner(binary, None, before.as_ref()))
        .await
        .map_err(|_| UsageHistoryError::Timeout)??;
    if before != read_claude_identity(config) {
        return Err(UsageHistoryError::ProbeFailed("Claude login changed during quota refresh".into()));
    }
    Ok((sample, before.is_some()))
}

async fn probe_claude_usage_inner(
    binary: &Path,
    expected_email: Option<&str>,
    local: Option<&ClaudeIdentity>,
) -> Result<ClaudeUsageProbeResult, UsageHistoryError> {
    let mut env_map = claude_launch_env();
    env_map.insert("ENABLE_CLAUDEAI_MCP_SERVERS".to_owned(), "false".to_owned());
    env_map.insert("CLAUDE_CODE_AUTO_CONNECT_IDE".to_owned(), "0".to_owned());
    env_map.insert(
        "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL".to_owned(),
        "1".to_owned(),
    );

    let mut cmd = Command::new(binary);
    cmd.args([
        "--print",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--tools=",
        "--setting-sources=",
        "--settings",
        "{\"disableAllHooks\":true}",
    ])
    .current_dir(user_home())
    .env_clear()
    .envs(&env_map)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);

    let mut child: Child = cmd.spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| UsageHistoryError::ProbeFailed("missing stdin".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| UsageHistoryError::ProbeFailed("missing stdout".into()))?;

    let mut lines = AsyncBufReader::new(stdout).lines();
    let mut total_bytes = 0usize;

    // Step 1: Send `initialize` control_request.
    let init_req = json!({
        "type": "control_request",
        "request_id": "bosun_usage_init",
        "request": { "subtype": "initialize", "hooks": {}, "sdkMcpServers": [] }
    });
    write_json_line(&mut stdin, &init_req).await?;

    let mut init_account: Option<Value> = None;
    let mut init_models: Option<Vec<RuntimeModel>> = None;
    let mut init_done = false;
    while let Ok(Some(line)) = lines.next_line().await {
        total_bytes += line.len() + 1;
        if total_bytes > MAX_CLAUDE_PROBE_STDOUT_BYTES {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if msg.get("type").and_then(Value::as_str) != Some("control_response") {
            continue;
        }
        let Some(reply) = msg.get("response").and_then(Value::as_object) else {
            continue;
        };
        if reply.get("request_id").and_then(Value::as_str) == Some("bosun_usage_init") {
            if reply.get("subtype").and_then(Value::as_str) == Some("success") {
                if let Some(resp) = reply.get("response") {
                    init_account = resp.get("account").cloned();
                    init_models = resp
                        .get("models")
                        .and_then(Value::as_array)
                        .and_then(|rows| read_claude_models(rows.clone(), None));
                }
                init_done = true;
            }
            break;
        }
    }

    let observed_at = Utc::now().timestamp_millis();
    if !init_done {
        drop(stdin);
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err(UsageHistoryError::ProbeFailed(
            "claude initialize control_request failed".into(),
        ));
    }

    let account_email = init_account
        .as_ref()
        .and_then(|a| a.get("email"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let api_provider = init_account
        .as_ref()
        .and_then(|a| a.get("apiProvider"))
        .and_then(Value::as_str);
    let init_plan = init_account
        .as_ref()
        .and_then(|a| a.get("subscriptionType"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut resolved_account_id = init_account
        .as_ref()
        .and_then(|a| {
            a.get("accountUuid")
                .or_else(|| a.get("account_uuid"))
                .or_else(|| a.get("uuid"))
        })
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|uuid| account_id(RuntimeId::Claude, &claude_account_key(uuid)));

    // Claude Code 2.1.332 returns email but no UUID on initialize. Account
    // identity is still the local OAuth UUID used by the usage ledger.
    let mut identity_mismatch = false;
    if let Some(local) = local {
        let same_email = match (local.email.as_deref(), account_email.as_deref()) {
            (Some(expected), Some(actual)) => Some(expected.eq_ignore_ascii_case(actual.trim())),
            _ => None,
        };
        if let Some(id) = &resolved_account_id {
            identity_mismatch = id != &local.id || same_email == Some(false);
        } else if api_provider == Some("firstParty") && same_email == Some(true) {
            resolved_account_id = Some(local.id.clone());
        } else {
            identity_mismatch = true;
        }
    }
    // Verify expected email and firstParty provider (matching claude-usage.ts line 36).
    let email_mismatch = match (expected_email, account_email.as_deref()) {
        (Some(exp), Some(actual)) => !exp.eq_ignore_ascii_case(actual),
        (Some(_), None) => true,
        (None, _) => false,
    };
    let non_first_party = api_provider.is_some_and(|p| p != "firstParty");
    if identity_mismatch || email_mismatch || non_first_party {
        drop(stdin);
        let _ = child.kill().await;
        let _ = child.wait().await;
        debug!(
            identity_mismatch,
            email_mismatch,
            non_first_party, "skipping claude get_usage due to account or provider mismatch"
        );
        return Ok(ClaudeUsageProbeResult {
            account_id: None,
            account_email,
            plan: init_plan,
            rate_limits_available: false,
            observed_at,
            observations: Vec::new(),
            limits: Vec::new(),
            quota_groups: Vec::new(),
            rate_limited: false,
            // Earlier versions do not tell whose limits they would report.
            failure: (identity_mismatch && api_provider.is_none()).then_some(QuotaErrorReason::Outdated),
            models: init_models,
        });
    }

    // Step 2: Send `get_usage` control_request with `skip_behaviors: true`.
    let usage_req = json!({
        "type": "control_request",
        "request_id": "bosun_usage_get",
        "request": { "subtype": "get_usage", "skip_behaviors": true }
    });
    write_json_line(&mut stdin, &usage_req).await?;

    let mut usage_payload: Option<Value> = None;
    let mut rate_limited = false;
    let mut failure = None;
    while let Ok(Some(line)) = lines.next_line().await {
        total_bytes += line.len() + 1;
        if total_bytes > MAX_CLAUDE_PROBE_STDOUT_BYTES {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if msg.get("type").and_then(Value::as_str) != Some("control_response") {
            continue;
        }
        let Some(reply) = msg.get("response").and_then(Value::as_object) else {
            continue;
        };
        if reply.get("request_id").and_then(Value::as_str) == Some("bosun_usage_get") {
            match reply.get("subtype").and_then(Value::as_str) {
                Some("success") => {
                    usage_payload = reply.get("response").cloned();
                }
                Some("error") => {
                    let err_text = reply
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if looks_rate_limited(err_text) {
                        rate_limited = true;
                    } else if err_text.to_ascii_lowercase().contains("subtype") {
                        // It does not know the request `get_usage`.
                        failure = Some(QuotaErrorReason::Outdated);
                    } else {
                        failure = Some(QuotaErrorReason::of_message(err_text));
                    }
                }
                _ => {}
            }
            break;
        }
    }

    drop(stdin);
    let _ = child.kill().await;
    let _ = child.wait().await;

    let observed_at = Utc::now().timestamp_millis();
    let mut merged = usage_payload.unwrap_or_else(|| json!({}));
    if let (Some(plan), Some(obj)) = (init_plan.as_deref(), merged.as_object_mut()) {
        obj.entry("initializationPlan")
            .or_insert_with(|| Value::String(plan.to_owned()));
    }

    let acct_for_obs = resolved_account_id
        .as_deref()
        .unwrap_or("unknown");
    let parsed = parse_claude_usage_response(acct_for_obs, &merged, observed_at);

    Ok(ClaudeUsageProbeResult {
        account_id: resolved_account_id,
        account_email,
        plan: parsed.plan.or(init_plan),
        rate_limits_available: parsed.rate_limits_available,
        observed_at,
        observations: parsed.observations,
        limits: parsed.limits,
        quota_groups: parsed.quota_groups,
        rate_limited,
        failure,
        models: init_models,
    })
}

// ---------------------------------------------------------------------------
// 5. Local Session JSONL Log Parsers (Claude & Codex — matches log-parsers.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvent {
    pub runtime: RuntimeId,
    /// Cross-file dedupe key, when the runtime repeats the same request.
    pub dedup_key: Option<String>,
    pub ts: i64,
    pub model: String,
    /// Verified public catalog ID, or `None` when withheld.
    pub public_model: Option<String>,
    pub project: String,
    pub thread: Option<String>,
    pub request_message: Option<String>,
    /// Opaque `acct_...`, `?session:<id>`, or `"unknown"`.
    pub account: String,
    /// Uncached input tokens (disjoint from cache_read & cache_write_*).
    pub input: u64,
    pub cache_read: u64,
    pub cache_write_5m: u64,
    pub cache_write_1h: u64,
    /// Output tokens including reasoning.
    pub output: u64,
    pub reasoning: u64,
    pub speed: Option<RequestSpeed>,
}

impl UsageEvent {
    /// Of two copies of one request, the smaller one is incomplete.
    fn tokens(&self) -> u64 {
        [self.cache_read, self.cache_write_5m, self.cache_write_1h, self.output]
            .into_iter()
            .fold(self.input, u64::saturating_add)
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ParsedLine {
    pub usage: Option<UsageEvent>,
    /// The usage before this line belongs to a request of another file.
    pub previous_is_carried_over: bool,
    pub speed_correction: Option<UsageEvent>,
    pub session_owner: Option<(String, String)>,
    pub codex_account: Option<String>,
    pub rate_limits: Vec<RateLimitObservation>,
}

fn non_empty_str<'a>(v: Option<&'a Value>) -> Option<&'a str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn token_u64(v: Option<&Value>) -> Option<u64> {
    let val = v?;
    if let Some(u) = val.as_u64() {
        return Some(u);
    }
    val.as_i64().filter(|&i| i >= 0).map(|i| i as u64)
}

fn token_or_zero(v: Option<&Value>) -> u64 {
    token_u64(v).unwrap_or(0)
}

// ---- Claude JSONL parser ----

#[derive(Debug, Clone, Default)]
pub struct ClaudeFileContext {
    pub account: Option<String>,
    pub session_id: Option<String>,
}

/// Fast substring pre-filter so unrelated JSONL lines are never JSON-parsed.
pub fn claude_line_may_matter(line: &str) -> bool {
    line.contains("\"usage\"") || line.contains("\"session-owner\"")
}

#[derive(Deserialize)]
struct ClaudeRawMessage {
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    model: Option<Value>,
    #[serde(default)]
    usage: Option<Value>,
}

/// Minimal typed Claude JSONL projection that lets Serde stream past multi-megabyte
/// `message.content` and `toolUseResult` payloads with zero DOM allocations while keeping
/// permissive `Value` field parsing for non-essential fields.
#[derive(Deserialize)]
struct ClaudeRawLine {
    #[serde(rename = "type", default)]
    kind: Option<Value>,
    #[serde(rename = "accountUuid", default)]
    account_uuid: Option<Value>,
    #[serde(rename = "sessionId", default)]
    session_id: Option<Value>,
    #[serde(default)]
    cwd: Option<Value>,
    #[serde(default)]
    timestamp: Option<Value>,
    #[serde(default)]
    message: Option<ClaudeRawMessage>,
}

pub fn parse_claude_line(line: &str, ctx: &mut ClaudeFileContext) -> ParsedLine {
    if !claude_line_may_matter(line) {
        return ParsedLine::default();
    }
    let Ok(d) = serde_json::from_str::<ClaudeRawLine>(line) else {
        return ParsedLine::default();
    };
    let kind = d.kind.as_ref().and_then(Value::as_str);
    if kind == Some("session-owner") {
        let Some(uuid) = non_empty_str(d.account_uuid.as_ref()) else {
            return ParsedLine::default();
        };
        let session_id = non_empty_str(d.session_id.as_ref()).map(str::to_owned);
        let acct = account_id(RuntimeId::Claude, &claude_account_key(uuid));
        ctx.account = Some(acct.clone());
        if let Some(ref sid) = session_id {
            ctx.session_id = Some(sid.clone());
        }
        return ParsedLine {
            session_owner: session_id.map(|sid| (sid, acct)),
            ..ParsedLine::default()
        };
    }
    if kind != Some("assistant") {
        return ParsedLine::default();
    }
    let Some(message) = d.message else {
        return ParsedLine::default();
    };
    let Some(usage) = message.usage.as_ref().and_then(Value::as_object) else {
        return ParsedLine::default();
    };
    let has_any_token = [
        usage.get("input_tokens"),
        usage.get("cache_read_input_tokens"),
        usage.get("cache_creation_input_tokens"),
        usage.get("output_tokens"),
    ]
    .into_iter()
    .any(|v| token_u64(v).is_some());
    if !has_any_token {
        return ParsedLine::default();
    }
    let raw_model = non_empty_str(message.model.as_ref());
    if raw_model == Some("<synthetic>") {
        return ParsedLine::default();
    }
    let public_model = public_model_id(RuntimeId::Claude, raw_model);
    let Some(ts) = parse_timestamp_ms(d.timestamp.as_ref()) else {
        return ParsedLine::default();
    };
    let message_id = non_empty_str(message.id.as_ref()).map(str::to_owned);
    let cache_write = token_or_zero(usage.get("cache_creation_input_tokens"));
    let split = usage.get("cache_creation").and_then(Value::as_object);
    // Without a TTL split (gateway models) Claude Code bills cache writes as 1-hour writes.
    let write_1h = match split {
        Some(sp) => cache_write.min(token_or_zero(sp.get("ephemeral_1h_input_tokens"))),
        None => cache_write,
    };
    let session_id = non_empty_str(d.session_id.as_ref())
        .map(str::to_owned)
        .or_else(|| ctx.session_id.clone());
    let direct_account = if ctx.session_id.is_none() || ctx.session_id == session_id {
        ctx.account.clone()
    } else {
        None
    };
    let account = direct_account.unwrap_or_else(|| match &session_id {
        Some(sid) => format!("?session:{sid}"),
        None => "unknown".to_owned(),
    });
    let speed = match usage.get("speed").and_then(Value::as_str) {
        Some("fast") => Some(RequestSpeed::Fast),
        Some("standard") => Some(RequestSpeed::Standard),
        _ => None,
    };
    let reasoning = usage
        .get("output_tokens_details")
        .and_then(Value::as_object)
        .map_or(0, |dt| token_or_zero(dt.get("thinking_tokens")));

    ParsedLine {
        usage: Some(UsageEvent {
            runtime: RuntimeId::Claude,
            dedup_key: message_id.as_ref().map(|id| format!("claude:{id}:")),
            ts,
            model: public_model
                .clone()
                .unwrap_or_else(|| normalize_model(raw_model)),
            public_model,
            project: non_empty_str(d.cwd.as_ref())
                .unwrap_or("unknown")
                .to_owned(),
            thread: session_id,
            request_message: message_id,
            account,
            input: token_or_zero(usage.get("input_tokens")),
            cache_read: token_or_zero(usage.get("cache_read_input_tokens")),
            cache_write_5m: cache_write - write_1h,
            cache_write_1h: write_1h,
            output: token_or_zero(usage.get("output_tokens")),
            reasoning,
            speed,
        }),
        ..ParsedLine::default()
    }
}

// ---- Codex JSONL parser ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodexTotals {
    pub input: u64,
    pub cached: u64,
    pub cache_write: Option<u64>,
    pub output: u64,
    pub reasoning: u64,
}

impl CodexTotals {
    fn same_counts(self, other: Self) -> bool {
        self.input == other.input
            && self.cached == other.cached
            && self.output == other.output
            && self.reasoning == other.reasoning
            && self.cache_write.unwrap_or(0) == other.cache_write.unwrap_or(0)
    }
}

#[derive(Debug, Clone)]
pub struct CodexPendingSpeed {
    pub turn: String,
    pub last: CodexTotals,
    pub event: UsageEvent,
}

#[derive(Debug, Clone, Default)]
pub struct CodexFileContext {
    pub account: Option<String>,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub total: Option<CodexTotals>,
    pub record: Option<bool>,
    pub other_total: Option<CodexTotals>,
    pub unpaired: Option<CodexTotals>,
    pub thread: Option<String>,
    pub meta_read: bool,
    pub model_provider_is_openai: bool,
    pub account_linked_custom_provider: bool,
    pub turn: Option<String>,
    pub turn_started: bool,
    /// The file is of a subagent that starts with a part of another session's history.
    pub starts_with_history: bool,
    pub task_started: bool,
    pub has_usage: bool,
    pub first_count: Option<CodexFirstCount>,
    pub pending_speed: Option<CodexPendingSpeed>,
    /// The last record is a request of another session, so its `token_count` is one too.
    pub copied: Option<CodexTotals>,
}

/// A `token_count` that is the first usage of its file, until the next usage shows what it is.
/// A session that starts from another one repeats that session's last request there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexFirstCount {
    BeforeAnyTurn,
    InTurn(Option<String>),
}

pub fn codex_line_may_matter(line: &str) -> bool {
    line.contains("\"token_count\"")
        || line.contains("\"token_usage_record\"")
        || line.contains("\"session_meta\"")
        || line.contains("\"turn_context\"")
        || line.contains("\"task_started\"")
        || line.contains("\"model_reroute\"")
}

fn parse_codex_totals(raw: Option<&Value>) -> Option<CodexTotals> {
    let u = raw?.as_object()?;
    let input = token_u64(u.get("input_tokens"))?;
    let output = token_u64(u.get("output_tokens"))?;
    Some(CodexTotals {
        input,
        cached: token_or_zero(u.get("cached_input_tokens")),
        cache_write: token_u64(u.get("cache_write_input_tokens")),
        output,
        reasoning: token_or_zero(u.get("reasoning_output_tokens")),
    })
}

fn deserialize_some_value<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Value::deserialize(deserializer).map(Some)
}

/// Minimal typed Codex payload that skips multi-KB `base_instructions` / `tools` fields zero-alloc.
#[derive(Deserialize)]
struct CodexRawPayload {
    #[serde(rename = "type", default)]
    kind: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_some_value")]
    model_provider: Option<Value>,
    #[serde(default)]
    cwd: Option<Value>,
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    thread_id: Option<Value>,
    #[serde(default)]
    session_id: Option<Value>,
    #[serde(default)]
    creator_user_id: Option<Value>,
    #[serde(default)]
    creator_account_id: Option<Value>,
    #[serde(default)]
    model: Option<Value>,
    #[serde(default)]
    turn_id: Option<Value>,
    #[serde(default)]
    subagent_history_start_ordinal: Option<Value>,
    #[serde(default)]
    to_model: Option<Value>,
    #[serde(default)]
    rate_limits: Option<Value>,
    #[serde(default)]
    info: Option<Value>,
    #[serde(default)]
    usage: Option<Value>,
    #[serde(default)]
    thread_token_usage: Option<Value>,
    #[serde(rename = "serviceTier", default)]
    service_tier_camel: Option<Value>,
    #[serde(default)]
    service_tier: Option<Value>,
}

#[derive(Deserialize)]
struct CodexRawLine {
    #[serde(rename = "type", default)]
    kind: Option<Value>,
    #[serde(default)]
    timestamp: Option<Value>,
    #[serde(default)]
    payload: Option<CodexRawPayload>,
}

pub fn parse_codex_line(line: &str, ctx: &mut CodexFileContext) -> ParsedLine {
    if !codex_line_may_matter(line) {
        return ParsedLine::default();
    }
    let Ok(d) = serde_json::from_str::<CodexRawLine>(line) else {
        return ParsedLine::default();
    };
    let Some(payload) = d.payload else {
        return ParsedLine::default();
    };
    let kind = d.kind.as_ref().and_then(Value::as_str);

    if kind == Some("session_meta") {
        if ctx.meta_read {
            return ParsedLine::default();
        }
        ctx.meta_read = true;
        ctx.starts_with_history = payload.subagent_history_start_ordinal.is_some();
        ctx.model_provider_is_openai =
            payload.model_provider.as_ref().and_then(Value::as_str) == Some("openai");
        if let Some(cwd) = non_empty_str(payload.cwd.as_ref()) {
            ctx.cwd = Some(cwd.to_owned());
        }
        if let Some(thread) = non_empty_str(payload.id.as_ref())
            .or_else(|| non_empty_str(payload.thread_id.as_ref()))
            .or_else(|| non_empty_str(payload.session_id.as_ref()))
        {
            ctx.thread = Some(thread.to_owned());
        }
        let user = non_empty_str(payload.creator_user_id.as_ref());
        let workspace = non_empty_str(payload.creator_account_id.as_ref());
        ctx.account = match (user, workspace) {
            (Some(u), Some(w)) => Some(account_id(RuntimeId::Codex, &codex_account_key(u, w))),
            _ => None,
        };
        ctx.account_linked_custom_provider =
            payload.model_provider.as_ref().and_then(Value::as_str) == Some("custom")
                && ctx.account.is_some()
                && ctx.thread.is_some();
        return ParsedLine {
            codex_account: ctx.account.clone(),
            ..ParsedLine::default()
        };
    }

    if kind == Some("turn_context") {
        if payload.model_provider.is_some() {
            ctx.model_provider_is_openai =
                payload.model_provider.as_ref().and_then(Value::as_str) == Some("openai");
            ctx.account_linked_custom_provider = false;
        }
        if let Some(model) = non_empty_str(payload.model.as_ref()) {
            ctx.model = Some(model.to_owned());
        }
        if let Some(cwd) = non_empty_str(payload.cwd.as_ref()) {
            ctx.cwd = Some(cwd.to_owned());
        }
        let turn = non_empty_str(payload.turn_id.as_ref()).map(str::to_owned);
        if turn != ctx.turn {
            ctx.pending_speed = None;
        }
        ctx.turn_started = true;
        ctx.turn = turn;
        return ParsedLine::default();
    }

    if kind == Some("event_msg") && payload.kind.as_ref().and_then(Value::as_str) == Some("task_started") {
        ctx.task_started = true;
        return ParsedLine::default();
    }

    if kind == Some("event_msg") && payload.kind.as_ref().and_then(Value::as_str) == Some("model_reroute")
    {
        if let Some(to_model) = non_empty_str(payload.to_model.as_ref()) {
            ctx.model = Some(to_model.to_owned());
        }
        return ParsedLine::default();
    }

    let usage_record = kind == Some("token_usage_record");
    if !usage_record
        && !(kind == Some("event_msg")
            && payload.kind.as_ref().and_then(Value::as_str) == Some("token_count"))
    {
        return ParsedLine::default();
    }

    let record_thread = if usage_record {
        non_empty_str(payload.thread_id.as_ref()).map(str::to_owned)
    } else {
        None
    };
    if let (Some(rt), Some(ct)) = (&record_thread, &ctx.thread) {
        if rt != ct {
            // A fork can copy the whole history of its parent. The copied counts name no session,
            // and have the time of the fork, so nothing else shows that the parent has them.
            ctx.copied = parse_codex_totals(payload.usage.as_ref());
            return ParsedLine::default();
        }
    }
    let thread = ctx.thread.clone().or(record_thread);
    if let Some(ref t) = thread {
        ctx.thread = Some(t.clone());
    }
    let Some(ts) = parse_timestamp_ms(d.timestamp.as_ref()) else {
        return ParsedLine::default();
    };

    let mut result = ParsedLine::default();
    if let (Some(acct), Some(rl)) = (ctx.account.as_deref(), payload.rate_limits.as_ref()) {
        result.rate_limits =
            codex_rate_limit_observations(acct, rl, ts, RateLimitSource::SessionLog, None);
    }

    let info = payload.info.as_ref().and_then(Value::as_object);
    let last_usage_obj = if usage_record {
        payload.usage.as_ref().and_then(Value::as_object)
    } else {
        info.and_then(|i| i.get("last_token_usage"))
            .and_then(Value::as_object)
    };
    let mut reported_tiers: HashSet<&str> = HashSet::new();
    for v in [
        payload.service_tier_camel.as_ref(),
        payload.service_tier.as_ref(),
    ] {
        if let Some(tier) = non_empty_str(v) {
            let mapped = match tier {
                "priority" => "fast",
                "default" => "standard",
                other => other,
            };
            reported_tiers.insert(mapped);
        }
    }
    for row_opt in [info, last_usage_obj] {
        let Some(row) = row_opt else { continue };
        for field in ["serviceTier", "service_tier"] {
            if let Some(tier) = non_empty_str(row.get(field)) {
                let mapped = match tier {
                    "priority" => "fast",
                    "default" => "standard",
                    other => other,
                };
                reported_tiers.insert(mapped);
            }
        }
    }
    let speed = if reported_tiers.len() == 1 {
        if reported_tiers.contains("fast") {
            Some(RequestSpeed::Fast)
        } else if reported_tiers.contains("standard") {
            Some(RequestSpeed::Standard)
        } else {
            None
        }
    } else {
        None
    };

    let total = parse_codex_totals(if usage_record {
        payload.thread_token_usage.as_ref()
    } else {
        info.and_then(|i| i.get("total_token_usage"))
    });
    let last = parse_codex_totals(if usage_record {
        payload.usage.as_ref()
    } else {
        info.and_then(|i| i.get("last_token_usage"))
    });
    let Some(total) = total else {
        return result;
    };
    if let Some(copied) = ctx.copied.take() {
        if !usage_record && last.is_some_and(|l| l.same_counts(copied)) {
            // The own requests of the fork add to this total.
            ctx.total = Some(total);
            ctx.record = Some(false);
            return result;
        }
    }

    let previous = ctx.total;
    let switching = previous.is_some() && ctx.record.is_some_and(|r| r != usage_record);
    let twin = switching
        && last.is_some()
        && ctx.unpaired.is_some()
        && last.unwrap().same_counts(ctx.unpaired.unwrap());
    let prev = if switching { ctx.other_total } else { previous };

    let delta: Option<CodexTotals> =
        if switching && (twin || previous.is_some_and(|p| p.same_counts(total))) {
            None
        } else if switching
            && (prev.is_none() || !prev.unwrap().same_counts(previous.unwrap()))
        {
            if prev.is_some_and(|p| p.same_counts(total)) {
                None
            } else {
                last
            }
        } else if let Some(p) = prev.filter(|p| {
            total.input >= p.input
                && total.cached >= p.cached
                && total.output >= p.output
                && total.reasoning >= p.reasoning
        }) {
            let cw = match (total.cache_write, p.cache_write) {
                (Some(tcw), Some(pcw)) => Some(tcw.saturating_sub(pcw)),
                _ => Some(last.and_then(|l| l.cache_write).unwrap_or(0)),
            };
            Some(CodexTotals {
                input: total.input - p.input,
                cached: total.cached - p.cached,
                cache_write: cw,
                output: total.output - p.output,
                reasoning: total.reasoning - p.reasoning,
            })
        } else {
            last
        };

    if switching {
        ctx.other_total = previous;
    }
    ctx.record = Some(usage_record);
    ctx.total = Some(total);
    if delta.is_some_and(|dl| dl.input.saturating_add(dl.output) > 0) && last.is_some() {
        ctx.unpaired = last;
    } else {
        ctx.unpaired = None;
    }

    let raw_model = non_empty_str(payload.model.as_ref()).or(ctx.model.as_deref());
    let has_override = payload.model_provider.is_some();
    let is_openai = if has_override {
        payload.model_provider.as_ref().and_then(Value::as_str) == Some("openai")
    } else {
        ctx.model_provider_is_openai
    };
    let public_model = if is_openai {
        public_model_id(RuntimeId::Codex, raw_model)
    } else if !has_override && ctx.account_linked_custom_provider {
        raw_model
            .filter(|m| is_usage_model_id(RuntimeId::Codex, m) && price_for(m).is_some())
            .map(str::to_owned)
    } else {
        None
    };
    let legacy_model = normalize_model(raw_model);
    let model = public_model.clone().unwrap_or(legacy_model);
    let turn = non_empty_str(payload.turn_id.as_ref())
        .map(str::to_owned)
        .or_else(|| ctx.turn.clone());

    let delta_total = delta.map_or(0, |dl| dl.input.saturating_add(dl.output));
    let first_count = if usage_record || delta_total > 0 { ctx.first_count.take() } else { None };
    if delta.is_none() || delta_total == 0 {
        if let (true, Some(pending), Some(prev_tot), Some(last_tot), Some(sp)) = (
            usage_record,
            ctx.pending_speed.as_ref(),
            previous,
            last,
            speed,
        ) {
            if non_empty_str(payload.turn_id.as_ref()) == Some(pending.turn.as_str())
                && thread == pending.event.thread
                && model == pending.event.model
                && public_model == pending.event.public_model
                && prev_tot.same_counts(total)
                && last_tot.same_counts(pending.last)
            {
                let mut corrected = pending.event.clone();
                corrected.speed = Some(sp);
                result.speed_correction = Some(corrected);
            }
        }
        return result;
    }

    ctx.pending_speed = None;
    // This Codex records every request, so an earlier count of the same turn that no record
    // matches is not a request of this file. An older Codex wrote no records, but it wrote
    // earlier turns.
    result.previous_is_carried_over = usage_record
        && match first_count {
            Some(CodexFirstCount::BeforeAnyTurn) => true,
            Some(CodexFirstCount::InTurn(first)) => first.is_some() && first == turn,
            None => false,
        };
    if !usage_record && !ctx.has_usage {
        // The history of a subagent can bring its turn along, but the subagent's own turns start with a task.
        let in_history = ctx.starts_with_history && !ctx.task_started;
        ctx.first_count = Some(if ctx.turn_started && !in_history {
            CodexFirstCount::InTurn(turn.clone())
        } else {
            CodexFirstCount::BeforeAnyTurn
        });
    }
    ctx.has_usage = true;
    let delta = delta.unwrap();
    let same_request = last.is_some_and(|l| l.same_counts(delta));
    let observed_speed = if same_request { speed } else { None };
    let cached = delta.cached.min(delta.input);
    let cache_write = delta.cache_write.unwrap_or(0).min(delta.input - cached);
    let dedup_key = thread.as_ref().map(|t| {
        format!(
            "codex:{}",
            json!([t, ts, total.input, total.cached, total.output, total.reasoning])
        )
    });

    let event = UsageEvent {
        runtime: RuntimeId::Codex,
        dedup_key: dedup_key.clone(),
        ts,
        model,
        public_model,
        project: ctx.cwd.clone().unwrap_or_else(|| "unknown".to_owned()),
        thread,
        request_message: None,
        account: ctx.account.clone().unwrap_or_else(|| "unknown".to_owned()),
        input: delta.input - cached - cache_write,
        cache_read: cached,
        cache_write_5m: cache_write,
        cache_write_1h: 0,
        output: delta.output,
        reasoning: delta.reasoning,
        speed: observed_speed,
    };

    if !usage_record && same_request {
        if let (Some(turn_id), Some(last_tot), true) = (turn, last, dedup_key.is_some()) {
            ctx.pending_speed = Some(CodexPendingSpeed {
                turn: turn_id,
                last: last_tot,
                event: event.clone(),
            });
        }
    }
    result.usage = Some(event);
    result
}

// ---------------------------------------------------------------------------
// 6. Bounded Line Streaming & Incremental (mtime, size) File Cache
// ---------------------------------------------------------------------------

fn is_zst_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("zst"))
}

fn is_codex_log_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".jsonl") || lower.ends_with(".jsonl.zst")
}

fn codex_rollout_stem(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".jsonl.zst") {
        Some(name[..name.len() - ".jsonl.zst".len()].to_owned())
    } else if lower.ends_with(".jsonl") {
        Some(name[..name.len() - ".jsonl".len()].to_owned())
    } else {
        None
    }
}

fn stream_jsonl_reader<R, F>(
    reader_src: R,
    max_line_bytes: usize,
    max_total_bytes: Option<u64>,
    mut on_line: F,
) -> std::io::Result<u64>
where
    R: Read,
    F: FnMut(&str),
{
    let mut reader = BufReader::with_capacity(64 * 1024, reader_src);
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut skipping = false;
    let mut total_bytes: u64 = 0;

    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            break;
        }
        let chunk_len = chunk.len();
        total_bytes = total_bytes.saturating_add(chunk_len as u64);
        if max_total_bytes.is_some_and(|limit| total_bytes > limit) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "archive exceeded decompressed byte cap",
            ));
        }
        let mut pos = 0usize;

        while pos < chunk_len {
            let slice = &chunk[pos..chunk_len];
            let nl = slice.iter().position(|&b| b == b'\n');
            if skipping {
                match nl {
                    Some(idx) => {
                        skipping = false;
                        pos += idx + 1;
                    }
                    None => {
                        pos = chunk_len;
                    }
                }
                continue;
            }
            match nl {
                Some(idx) => {
                    let seg = &slice[..idx];
                    if buf.len() + seg.len() <= max_line_bytes {
                        if buf.is_empty() {
                            let line = String::from_utf8_lossy(seg);
                            let line = line.strip_suffix('\r').unwrap_or(&line);
                            if !line.is_empty() {
                                on_line(line);
                            }
                        } else {
                            buf.extend_from_slice(seg);
                            let line = String::from_utf8_lossy(&buf);
                            let line = line.strip_suffix('\r').unwrap_or(&line);
                            if !line.is_empty() {
                                on_line(line);
                            }
                        }
                    }
                    buf.clear();
                    if buf.capacity() > 64 * 1024 {
                        buf.shrink_to(4096);
                    }
                    pos += idx + 1;
                }
                None => {
                    if buf.len() + slice.len() > max_line_bytes {
                        buf.clear();
                        skipping = true;
                    } else {
                        buf.extend_from_slice(slice);
                    }
                    pos = chunk_len;
                }
            }
        }
        reader.consume(chunk_len);
    }

    // Consume trailing final line if complete JSON and within limit.
    if !skipping && !buf.is_empty() && buf.len() <= max_line_bytes {
        let line = String::from_utf8_lossy(&buf);
        let line = line.strip_suffix('\r').unwrap_or(&line);
        if !line.is_empty() {
            on_line(line);
        }
    }
    Ok(total_bytes)
}

/// Streams a JSONL (or `.jsonl.zst`) file line-by-line with a hard cap on single-line buffer size so
/// whole files are never loaded into RAM and oversized lines are skipped without unbounded allocation.
fn stream_jsonl_file<F>(path: &Path, max_line_bytes: usize, on_line: F) -> std::io::Result<u64>
where
    F: FnMut(&str),
{
    let file = File::open(path)?;
    if is_zst_path(path) {
        let decoder = zstd::stream::read::Decoder::new(file)?;
        return stream_jsonl_reader(decoder, max_line_bytes, Some(MAX_ZST_DECOMPRESSED_BYTES), on_line);
    }
    stream_jsonl_reader(file, max_line_bytes, None, on_line)
}

/// A root that nobody created yet is empty, but one that cannot be read hides usage.
fn is_unreadable_root(root: &Path) -> bool {
    fs::read_dir(root).is_err_and(|err| err.kind() != std::io::ErrorKind::NotFound)
}

fn collect_jsonl_files(root: &Path, include_zst: bool, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_jsonl_files(&path, include_zst, out);
        } else if ft.is_file() {
            let matches = if include_zst {
                is_codex_log_file(&path)
            } else {
                path.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
            };
            if matches {
                out.push(path);
            }
        }
    }
}

fn now_epoch_ns() -> i128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as i128)
}

fn is_file_older_than_cutoff(mtime_ns: i128, now_ns: i128) -> bool {
    if mtime_ns <= 0 || now_ns <= 0 {
        return false;
    }
    let max_age_ns: i128 = USAGE_FILE_MAX_AGE_DAYS * 86_400 * 1_000_000_000;
    now_ns.saturating_sub(mtime_ns) > max_age_ns
}

fn file_mtime_size(path: &Path) -> Option<(i128, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i128);
    Some((mtime_ns, meta.len()))
}

#[derive(Debug, Clone)]
struct CachedFileEntry {
    runtime: RuntimeId,
    mtime_ns: i128,
    size: u64,
    events: Vec<UsageEvent>,
    session_owners: Vec<(String, String)>,
    codex_accounts: Vec<String>,
    rate_limits: Vec<RateLimitObservation>,
}

/// Official ACP / live turn usage recorded by `bosund` itself (persisted in `usage.sqlite`
/// and deduplicated against scanned Antigravity conversation DBs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedTurnUsage {
    pub runtime: RuntimeId,
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    pub model: Option<String>,
    pub ts_ms: i64,
    /// Input tokens (uncached by default; set `input_includes_cached: true` if inclusive).
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub input_includes_cached: bool,
}

impl From<PersistedTurnUsage> for RecordedTurnUsage {
    fn from(row: PersistedTurnUsage) -> Self {
        Self {
            runtime: row.runtime,
            thread_id: row.thread_id,
            native_session_id: row.native_session_id,
            model: row.model,
            ts_ms: row.ts_ms,
            input_tokens: row.input_tokens,
            output_tokens: row.output_tokens,
            cached_tokens: row.cached_tokens,
            cache_write_tokens: row.cache_write_tokens,
            input_includes_cached: row.input_includes_cached,
        }
    }
}

impl RecordedTurnUsage {
    pub fn to_persisted(&self) -> PersistedTurnUsage {
        PersistedTurnUsage {
            runtime: self.runtime,
            thread_id: self.thread_id.clone(),
            native_session_id: self.native_session_id.clone(),
            model: self.model.clone(),
            ts_ms: self.ts_ms,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cached_tokens: self.cached_tokens,
            cache_write_tokens: self.cache_write_tokens,
            input_includes_cached: self.input_includes_cached,
        }
    }
}

/// Thread-safe in-memory ledger of ACP/live turn usage recorded by `bosund` (hydrated from `usage.sqlite`).
#[derive(Debug, Default)]
pub struct TurnUsageLedger {
    records: Mutex<Vec<RecordedTurnUsage>>,
}

impl TurnUsageLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_records(entries: Vec<RecordedTurnUsage>) -> Self {
        let valid: Vec<RecordedTurnUsage> = entries
            .into_iter()
            .filter(|entry| {
                entry.ts_ms > 0
                    && entry.ts_ms <= MAX_SAFE_TIMESTAMP_MS
                    && (entry.input_tokens > 0
                        || entry.output_tokens > 0
                        || entry.cached_tokens > 0
                        || entry.cache_write_tokens > 0)
            })
            .collect();
        Self {
            records: Mutex::new(valid),
        }
    }

    pub fn record(&self, entry: RecordedTurnUsage) {
        if entry.ts_ms <= 0
            || entry.ts_ms > MAX_SAFE_TIMESTAMP_MS
            || (entry.input_tokens == 0
                && entry.output_tokens == 0
                && entry.cached_tokens == 0
                && entry.cache_write_tokens == 0)
        {
            return;
        }
        let mut guard = self.records.lock().unwrap();
        guard.push(entry);
    }

    pub fn snapshot(&self) -> Vec<RecordedTurnUsage> {
        self.records.lock().unwrap().clone()
    }
}

/// Wire-compatible per-runtime `turnUsage` entry accepted by `readRuntimeSummaries`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeTurnUsageEntry {
    /// Empty string `""` denotes the daily total across all threads.
    pub thread: String,
    pub day: String,
    pub at: i64,
    pub input: u64,
    pub output: u64,
    pub cached: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DayZone {
    Local,
    Utc,
    FixedOffsetSecs(i32),
}

impl DayZone {
    pub fn day_of(self, epoch_ms: i64) -> String {
        use std::cell::RefCell;
        use std::time::Instant;
        thread_local! {
            static LAST_DAY: RefCell<Option<(DayZone, i64, i64, Option<Instant>, String)>> = const { RefCell::new(None) };
        }
        if let Some(hit) = LAST_DAY.with(|cell| {
            let guard = cell.borrow();
            if let Some((z, start, end, exp, ref s)) = *guard {
                if z == self
                    && epoch_ms >= start
                    && epoch_ms < end
                    && exp.is_none_or(|t| Instant::now() < t)
                {
                    return Some(s.clone());
                }
            }
            None
        }) {
            return hit;
        }
        let utc = DateTime::<Utc>::from_timestamp_millis(epoch_ms)
            .unwrap_or_else(|| DateTime::<Utc>::from_timestamp(0, 0).unwrap());
        let (day, start, end, exp) = match self {
            DayZone::Local => {
                // 15-minute bucket bounds stay strictly within any DST boundary (30m/60m steps);
                // short 5s wall-clock TTL ensures mid-process system TZ changes propagate promptly.
                let bucket_ms = 900_000i64;
                let start = epoch_ms.div_euclid(bucket_ms) * bucket_ms;
                let end = start.saturating_add(bucket_ms);
                (
                    utc.with_timezone(&Local).format("%Y-%m-%d").to_string(),
                    start,
                    end,
                    Some(Instant::now() + Duration::from_secs(5)),
                )
            }
            DayZone::Utc => {
                let day_ms = 86_400_000i64;
                let start = epoch_ms.div_euclid(day_ms) * day_ms;
                let end = start.saturating_add(day_ms);
                (utc.format("%Y-%m-%d").to_string(), start, end, None)
            }
            DayZone::FixedOffsetSecs(secs) => {
                let offset = FixedOffset::east_opt(secs)
                    .unwrap_or_else(|| FixedOffset::east_opt(0).unwrap());
                let off_ms = i64::from(offset.local_minus_utc()) * 1000;
                let day_ms = 86_400_000i64;
                let local_ms = epoch_ms.saturating_add(off_ms);
                let start = local_ms.div_euclid(day_ms) * day_ms - off_ms;
                let end = start.saturating_add(day_ms);
                (
                    offset
                        .from_utc_datetime(&utc.naive_utc())
                        .format("%Y-%m-%d")
                        .to_string(),
                    start,
                    end,
                    None,
                )
            }
        };
        LAST_DAY.with(|cell| {
            *cell.borrow_mut() = Some((self, start, end, exp, day.clone()));
        });
        day
    }
}

/// Default local usage roots for V1's 3 active runtimes (`claude`, `codex`, `agy`).
#[derive(Debug, Clone, Default)]
pub struct UsageScanRoots {
    pub claude_projects: Vec<PathBuf>,
    pub codex_sessions: Vec<PathBuf>,
    pub agy_conversations: Vec<PathBuf>,
}

impl UsageScanRoots {
    pub fn default_from_env() -> Self {
        let home = user_home();
        let claude_projects = match env::var("CLAUDE_CONFIG_DIR")
            .ok()
            .filter(|s| !s.is_empty())
        {
            Some(dir) => vec![PathBuf::from(dir).join("projects")],
            None => vec![
                home.join(".claude").join("projects"),
                home.join(".config").join("claude").join("projects"),
            ],
        };
        let codex_home = env::var("CODEX_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"));

        let mut agy_conversations: Vec<PathBuf> = Vec::new();
        if let Some(raw) = env::var("ANTIGRAVITY_DATA_DIR")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            let expanded = if let Some(rest) = raw.strip_prefix("~/") {
                home.join(rest)
            } else if raw == "~" {
                home.clone()
            } else {
                PathBuf::from(raw)
            };
            if expanded.file_name().and_then(|n| n.to_str()) == Some("conversations") {
                agy_conversations.push(expanded);
            } else {
                agy_conversations.push(expanded.join("conversations"));
                agy_conversations.push(expanded);
            }
        }
        for name in ["antigravity", "antigravity-cli", "antigravity-ide"] {
            let dir = home.join(".gemini").join(name).join("conversations");
            if !agy_conversations.contains(&dir) {
                agy_conversations.push(dir);
            }
        }

        Self {
            claude_projects,
            codex_sessions: vec![
                codex_home.join("sessions"),
                codex_home.join("archived_sessions"),
            ],
            agy_conversations,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageScanStats {
    /// Agents whose log folder exists but cannot be read.
    pub unreadable_roots: usize,
    pub files: usize,
    pub parsed_files: usize,
    pub cached_files: usize,
    pub bytes_read: u64,
    pub events: usize,
    pub duplicates: usize,
}

/// Incremental file-cached scanner for Claude and Codex local JSONL session logs.
#[derive(Debug)]
pub struct UsageHistoryScanner {
    cache: HashMap<PathBuf, CachedFileEntry>,
    max_line_bytes: usize,
}

impl Default for UsageHistoryScanner {
    fn default() -> Self {
        Self::new()
    }
}

impl UsageHistoryScanner {
    pub fn new() -> Self {
        Self {
            cache: HashMap::new(),
            max_line_bytes: MAX_USAGE_LINE_BYTES,
        }
    }

    pub fn with_max_line_bytes(max_line_bytes: usize) -> Self {
        Self {
            cache: HashMap::new(),
            max_line_bytes: max_line_bytes.max(1),
        }
    }

    pub fn cached_file_count(&self) -> usize {
        self.cache.len()
    }

    /// Scans `roots`, skipping unchanged files via `(mtime, size)` cache, deduplicating cross-file
    /// messages, resolving Claude `?session:<id>` accounts, and returning deduplicated events plus
    /// the freshest rate-limit observations found in logs.
    pub fn scan(
        &mut self,
        roots: &UsageScanRoots,
        enabled_runtimes: Option<&[RuntimeId]>,
    ) -> (Vec<UsageEvent>, Vec<RateLimitObservation>, UsageScanStats) {
        let mut stats = UsageScanStats::default();
        let mut ordered_paths: Vec<(RuntimeId, PathBuf)> = Vec::new();
        let mut active_paths: HashSet<PathBuf> = HashSet::new();

        let runtime_enabled = |rt: RuntimeId| {
            enabled_runtimes.is_none_or(|list| list.contains(&rt))
        };

        if runtime_enabled(RuntimeId::Claude) {
            let mut claude_paths = Vec::new();
            for root in &roots.claude_projects {
                collect_jsonl_files(root, false, &mut claude_paths);
            }
            // Parent session files before subagent files so `session-owner` resolves first.
            claude_paths.sort_by(|a, b| {
                a.components()
                    .count()
                    .cmp(&b.components().count())
                    .then_with(|| a.cmp(b))
            });
            for p in claude_paths {
                active_paths.insert(p.clone());
                ordered_paths.push((RuntimeId::Claude, p));
            }
        }

        if runtime_enabled(RuntimeId::Codex) {
            let mut codex_paths = Vec::new();
            for root in &roots.codex_sessions {
                collect_jsonl_files(root, true, &mut codex_paths);
            }
            codex_paths.sort_by(|a, b| {
                a.components()
                    .count()
                    .cmp(&b.components().count())
                    .then_with(|| a.cmp(b))
            });
            for p in codex_paths {
                active_paths.insert(p.clone());
                ordered_paths.push((RuntimeId::Codex, p));
            }
        }

        if runtime_enabled(RuntimeId::Agy) {
            let mut agy_paths = Vec::new();
            for root in &roots.agy_conversations {
                collect_agy_db_files(root, &mut agy_paths);
            }
            agy_paths.sort();
            agy_paths.dedup();
            for p in agy_paths {
                active_paths.insert(p.clone());
                ordered_paths.push((RuntimeId::Agy, p));
            }
        }

        // Prune removed files from cache for enabled runtimes.
        self.cache.retain(|path, entry| {
            !runtime_enabled(entry.runtime) || active_paths.contains(path)
        });

        let now_ns = now_epoch_ns();
        let mut to_parse: Vec<(RuntimeId, PathBuf, i128, u64)> = Vec::new();
        for (runtime, path) in &ordered_paths {
            let Some((cutoff_mtime_ns, stamp_mtime_ns, stamp_size)) =
                usage_source_file_stamp(*runtime, path)
            else {
                continue;
            };
            if is_file_older_than_cutoff(cutoff_mtime_ns, now_ns) {
                continue;
            }
            stats.files += 1;
            let hit = self.cache.get(path).is_some_and(|e| {
                e.runtime == *runtime && e.mtime_ns == stamp_mtime_ns && e.size == stamp_size
            });
            if hit {
                stats.cached_files += 1;
                continue;
            }
            stats.parsed_files += 1;
            to_parse.push((*runtime, path.clone(), stamp_mtime_ns, stamp_size));
        }

        let max_line_bytes = self.max_line_bytes;
        if to_parse.len() <= 1 {
            for (runtime, path, mtime_ns, size) in to_parse {
                let (entry, bytes) =
                    parse_single_file_stateless(runtime, &path, mtime_ns, size, max_line_bytes);
                stats.bytes_read += bytes;
                self.cache.insert(path, entry);
            }
        } else {
            let workers = to_parse.len().min(USAGE_SCAN_WORKERS);
            let cursor = AtomicUsize::new(0);
            let parsed_batches: Vec<Vec<(PathBuf, CachedFileEntry, u64)>> =
                std::thread::scope(|scope| {
                    let mut handles = Vec::with_capacity(workers);
                    for _ in 0..workers {
                        handles.push(scope.spawn(|| {
                            let mut local = Vec::new();
                            loop {
                                let idx = cursor.fetch_add(1, Ordering::Relaxed);
                                if idx >= to_parse.len() {
                                    break;
                                }
                                let (runtime, ref path, mtime_ns, size) = to_parse[idx];
                                let (entry, bytes) = parse_single_file_stateless(
                                    runtime,
                                    path,
                                    mtime_ns,
                                    size,
                                    max_line_bytes,
                                );
                                local.push((path.clone(), entry, bytes));
                            }
                            local
                        }));
                    }
                    handles
                        .into_iter()
                        .map(|h| h.join().unwrap_or_default())
                        .collect()
                });
            for batch in parsed_batches {
                for (path, entry, bytes) in batch {
                    stats.bytes_read += bytes;
                    self.cache.insert(path, entry);
                }
            }
        }

        // Gather session owners & verified Codex accounts across all scanned files.
        let mut session_owners: HashMap<String, String> = HashMap::new();
        let mut codex_accounts: HashSet<String> = HashSet::new();
        let mut latest_limits: HashMap<(String, String), RateLimitObservation> = HashMap::new();

        for (_, path) in &ordered_paths {
            let Some(entry) = self.cache.get(path) else {
                continue;
            };
            for (sid, acct) in &entry.session_owners {
                session_owners.insert(sid.clone(), acct.clone());
            }
            for acct in &entry.codex_accounts {
                codex_accounts.insert(acct.clone());
            }
            for obs in &entry.rate_limits {
                let key = (
                    obs.account.clone(),
                    obs.native.clone().unwrap_or_else(|| "unknown".to_owned()),
                );
                let accept = latest_limits
                    .get(&key)
                    .is_none_or(|prev| accepts_rate_limit_observation(prev, obs));
                if accept {
                    latest_limits.insert(key, obs.clone());
                }
            }
        }

        // Deduplicate events across files in deterministic order and resolve accounts.
        let mut seen_keys: HashMap<String, usize> = HashMap::new();
        let mut events: Vec<UsageEvent> = Vec::new();
        for (_, path) in &ordered_paths {
            let Some(entry) = self.cache.get(path) else {
                continue;
            };
            for raw_ev in &entry.events {
                let seen = raw_ev.dedup_key.as_ref().and_then(|key| seen_keys.get(key).copied());
                if let Some(kept) = seen {
                    stats.duplicates += 1;
                    if raw_ev.tokens() <= events[kept].tokens() {
                        continue;
                    }
                } else if let Some(ref key) = raw_ev.dedup_key {
                    seen_keys.insert(key.clone(), events.len());
                }
                let mut ev = raw_ev.clone();
                if ev.runtime == RuntimeId::Claude {
                    if let Some(sid) = ev.account.strip_prefix("?session:") {
                        ev.account = session_owners
                            .get(sid)
                            .cloned()
                            .unwrap_or_else(|| "unknown".to_owned());
                    }
                } else if ev.runtime == RuntimeId::Codex && !codex_accounts.contains(&ev.account) {
                    ev.account = "unknown".to_owned();
                }
                if let Some(kept) = seen {
                    events[kept] = ev;
                } else {
                    stats.events += 1;
                    events.push(ev);
                }
            }
        }

        let rate_limits: Vec<RateLimitObservation> = latest_limits.into_values().collect();
        (events, rate_limits, stats)
    }

}

fn parse_single_file_stateless(
    runtime: RuntimeId,
    path: &Path,
    mtime_ns: i128,
    size: u64,
    max_line_bytes: usize,
) -> (CachedFileEntry, u64) {
    if runtime == RuntimeId::Agy {
        let (events, bytes) = scan_agy_conversation_db(path).unwrap_or_default();
        return (
            CachedFileEntry {
                runtime,
                mtime_ns,
                size,
                events,
                session_owners: Vec::new(),
                codex_accounts: Vec::new(),
                rate_limits: Vec::new(),
            },
            bytes,
        );
    }

    let mut events: Vec<UsageEvent> = Vec::new();
    let mut session_owners: Vec<(String, String)> = Vec::new();
    let mut codex_accounts: Vec<String> = Vec::new();
    let mut rate_limits: Vec<RateLimitObservation> = Vec::new();
    let mut claude_ctx = ClaudeFileContext::default();
    let mut codex_ctx = CodexFileContext::default();

    let stream_res = stream_jsonl_file(path, max_line_bytes, |line| {
        let parsed = match runtime {
            RuntimeId::Claude => parse_claude_line(line, &mut claude_ctx),
            RuntimeId::Codex => parse_codex_line(line, &mut codex_ctx),
            _ => ParsedLine::default(),
        };
        if let Some(owner) = parsed.session_owner {
            session_owners.push(owner);
        }
        if let Some(acct) = parsed.codex_account {
            codex_accounts.push(acct);
        }
        if parsed.previous_is_carried_over {
            events.pop();
        }
        if let Some(ev) = parsed.usage {
            events.push(ev);
        }
        if let Some(corr) = parsed.speed_correction {
            // Apply speed correction onto the matching preceding event in this file.
            if let Some(ref key) = corr.dedup_key {
                if let Some(prev) = events
                    .iter_mut()
                    .rev()
                    .find(|e| e.dedup_key.as_deref() == Some(key.as_str()))
                {
                    if prev.speed.is_none() {
                        prev.speed = corr.speed;
                    } else if prev.speed != corr.speed {
                        prev.speed = None;
                    }
                }
            }
        }
        rate_limits.extend(parsed.rate_limits);
    });

    // Discard partial output if decompression/reading failed (e.g., corrupt or rotating archive).
    let bytes = match stream_res {
        Ok(b) => b,
        Err(_) => {
            events.clear();
            session_owners.clear();
            codex_accounts.clear();
            rate_limits.clear();
            0
        }
    };

    (
        CachedFileEntry {
            runtime,
            mtime_ns,
            size,
            events,
            session_owners,
            codex_accounts,
            rate_limits,
        },
        bytes,
    )
}

/// Collects non-symlink `*.db` conversation databases directly inside `root` (matching legacy
/// `agyConversations` layout and skipping `-wal`/`-shm` sidecars).
fn collect_agy_db_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if path.extension().and_then(|e| e.to_str()) == Some("db") {
            out.push(path);
        }
    }
}

/// Computes `(cutoff_mtime_ns, stamp_mtime_ns, stamp_size)` for any usage source file.
/// For Antigravity `.db` files, mixes the optional `-wal` sidecar's `(mtime, size)` into the
/// cache stamp so WAL appends and checkpoints immediately invalidate that single DB's cache entry.
/// Raise the version in the stamp when `.db` files must be read again but session logs need not.
fn usage_source_file_stamp(runtime: RuntimeId, path: &Path) -> Option<(i128, i128, u64)> {
    let (mtime_ns, size) = file_mtime_size(path)?;
    if runtime != RuntimeId::Agy {
        return Some((mtime_ns, mtime_ns, size));
    }
    let mut wal_os = path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_meta = file_mtime_size(Path::new(&wal_os));
    let cutoff_mtime_ns = wal_meta.map_or(mtime_ns, |(wm, _)| mtime_ns.max(wm));
    let (wal_present, wal_mtime, wal_size) = match wal_meta {
        Some((wm, ws)) => (1u8, wm, ws),
        None => (0u8, 0i128, 0u64),
    };
    let digest = sha256_parts(&[
        b"bosun.agy.db.stamp.v2\0",
        &mtime_ns.to_le_bytes(),
        &size.to_le_bytes(),
        &[wal_present],
        &wal_mtime.to_le_bytes(),
        &wal_size.to_le_bytes(),
    ]);
    let stamp_mtime_i64 = i64::from_le_bytes(digest[0..8].try_into().unwrap());
    let stamp_size = u64::from_le_bytes(digest[8..16].try_into().unwrap()) & (i64::MAX as u64);
    Some((cutoff_mtime_ns, stamp_mtime_i64 as i128, stamp_size))
}

struct ProtoFields<'a> {
    numbers: Vec<(u32, u64)>,
    blobs: Vec<(u32, &'a [u8])>,
}

impl<'a> ProtoFields<'a> {
    fn number(&self, key: u32) -> Option<u64> {
        self.numbers
            .iter()
            .rev()
            .find_map(|&(k, v)| (k == key).then_some(v))
    }

    fn blob(&self, key: u32) -> Option<&'a [u8]> {
        self.blobs
            .iter()
            .rev()
            .find_map(|&(k, v)| (k == key).then_some(v))
    }
}

/// Minimal, panic-free protobuf wire decoder for reading ONLY selected integer and length-delimited
/// fields. Unknown wire fields are skipped; malformed payloads return `Err(())` so a single corrupt
/// row never invalidates the rest of the database.
fn decode_proto_fields(bytes: &[u8]) -> Result<ProtoFields<'_>, ()> {
    let mut offset = 0usize;
    let mut numbers: Vec<(u32, u64)> = Vec::new();
    let mut blobs: Vec<(u32, &[u8])> = Vec::new();

    let read_varint = |off: &mut usize| -> Result<u64, ()> {
        let mut value: u64 = 0;
        let mut shift: u32 = 0;
        for _ in 0..10 {
            if *off >= bytes.len() {
                return Err(());
            }
            let b = bytes[*off];
            *off += 1;
            if shift == 63 && (b & 0x7f) > 1 {
                return Err(());
            }
            value |= ((b & 0x7f) as u64) << shift;
            if b < 0x80 {
                return Ok(value);
            }
            shift += 7;
        }
        Err(())
    };

    while offset < bytes.len() {
        let tag = read_varint(&mut offset)?;
        if tag == 0 || tag > u32::MAX as u64 {
            return Err(());
        }
        let key = (tag >> 3) as u32;
        if key == 0 {
            return Err(());
        }
        match tag & 7 {
            0 => {
                let v = read_varint(&mut offset)?;
                numbers.push((key, v));
            }
            1 => {
                offset = offset.checked_add(8).ok_or(())?;
                if offset > bytes.len() {
                    return Err(());
                }
            }
            2 => {
                let size_u64 = read_varint(&mut offset)?;
                let size = usize::try_from(size_u64).map_err(|_| ())?;
                let end = offset.checked_add(size).ok_or(())?;
                if end > bytes.len() {
                    return Err(());
                }
                blobs.push((key, &bytes[offset..end]));
                offset = end;
            }
            5 => {
                offset = offset.checked_add(4).ok_or(())?;
                if offset > bytes.len() {
                    return Err(());
                }
            }
            _ => return Err(()),
        }
    }
    Ok(ProtoFields { numbers, blobs })
}

fn encode_sqlite_file_uri(path: &Path, has_wal: bool) -> String {
    let raw = path.to_string_lossy();
    let mut uri = String::with_capacity(raw.len() + 24);
    uri.push_str("file:");
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => {
                uri.push(b as char);
            }
            _ => {
                use std::fmt::Write as _;
                let _ = write!(uri, "%{b:02X}");
            }
        }
    }
    uri.push_str(if has_wal { "?mode=ro" } else { "?immutable=1" });
    uri
}

/// Antigravity splits the output into 9 = thinking and 10 = visible response. A split that does not
/// add up to the output is from another layout, so it is not used.
fn agy_reasoning_tokens(usage: &ProtoFields<'_>, output: u64) -> u64 {
    let thinking = usage.number(9).unwrap_or(0);
    let response = usage.number(10).unwrap_or(0);
    if thinking.checked_add(response) == Some(output) { thinking } else { 0 }
}

/// Strictly read-only scanner for one Antigravity conversation SQLite database.
///
/// Opens with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_URI`, `query_only=ON`, `trusted_schema=OFF`,
/// `busy_timeout=0` (and `?immutable=1` when no `-wal` sidecar exists) so it NEVER creates
/// sidecars or blocks live Antigravity writers, and queries ONLY token/model/timestamp counters
/// from `steps.metadata` and `gen_metadata.data` (never transcript or tool payload text).
fn scan_agy_conversation_db(path: &Path) -> Option<(Vec<UsageEvent>, u64)> {
    let mut wal_os = path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_meta = fs::metadata(Path::new(&wal_os)).ok();
    let has_wal = wal_meta.is_some();
    let bytes_read = fs::metadata(path).map(|m| m.len()).unwrap_or(0)
        .saturating_add(wal_meta.map(|m| m.len()).unwrap_or(0));

    let uri = encode_sqlite_file_uri(path, has_wal);
    let flags = SqliteOpenFlags::SQLITE_OPEN_READ_ONLY
        | SqliteOpenFlags::SQLITE_OPEN_URI
        | SqliteOpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = SqliteConnection::open_with_flags(&uri, flags) else {
        return None;
    };
    if conn
        .execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=0;")
        .and_then(|()| conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(())))
        .is_err()
    {
        return None;
    }

    let has_table = |name: &str| -> bool {
        conn.query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
            [name],
            |_| Ok(()),
        )
        .is_ok()
    };
    if !has_table("steps") {
        return Some((Vec::new(), bytes_read));
    }

    let mut models: HashMap<String, String> = HashMap::new();
    if has_table("gen_metadata") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT data FROM gen_metadata WHERE length(data) BETWEEN 1 AND 8388608",
        ) {
            if let Ok(mut rows) = stmt.query([]) {
                while let Ok(Some(row)) = rows.next() {
                    let Ok(blob) = row.get::<_, Vec<u8>>(0) else {
                        continue;
                    };
                    let Ok(outer) = decode_proto_fields(&blob) else {
                        continue;
                    };
                    let Some(gen_bytes) = outer.blob(1) else {
                        continue;
                    };
                    let Ok(generation) = decode_proto_fields(gen_bytes) else {
                        continue;
                    };
                    let Some(meta4_bytes) = generation.blob(4) else {
                        continue;
                    };
                    let Ok(meta4) = decode_proto_fields(meta4_bytes) else {
                        continue;
                    };
                    let Some(req_bytes) = meta4.blob(7) else {
                        continue;
                    };
                    let Some(label_bytes) = generation.blob(19) else {
                        continue;
                    };
                    if req_bytes.is_empty()
                        || req_bytes.len() > 128
                        || label_bytes.is_empty()
                        || label_bytes.len() > 96
                    {
                        continue;
                    }
                    if let (Ok(req_id), Ok(label)) = (
                        std::str::from_utf8(req_bytes),
                        std::str::from_utf8(label_bytes),
                    ) {
                        models.insert(req_id.to_owned(), label.to_owned());
                    }
                }
            }
        }
    }

    let session_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut events: Vec<UsageEvent> = Vec::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT metadata FROM steps WHERE length(metadata) BETWEEN 1 AND 1048576")
    {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(row)) = rows.next() {
                let Ok(blob) = row.get::<_, Vec<u8>>(0) else {
                    continue;
                };
                let Ok(step) = decode_proto_fields(&blob) else {
                    continue;
                };
                let (Some(ts_bytes), Some(usage_bytes)) = (step.blob(1), step.blob(9)) else {
                    continue;
                };
                let (Ok(ts_fields), Ok(usage_fields)) = (
                    decode_proto_fields(ts_bytes),
                    decode_proto_fields(usage_bytes),
                ) else {
                    continue;
                };
                let Some(ts_secs) = ts_fields.number(1) else {
                    continue;
                };
                let Some(ts_ms) = i64::try_from(ts_secs)
                    .ok()
                    .and_then(|s| s.checked_mul(1000))
                else {
                    continue;
                };
                if ts_ms <= 0 || ts_ms > MAX_SAFE_TIMESTAMP_MS {
                    continue;
                }
                let Some(req_bytes) = usage_fields.blob(7).or_else(|| usage_fields.blob(8)) else {
                    continue;
                };
                if req_bytes.is_empty() || req_bytes.len() > 128 {
                    continue;
                }
                let Ok(req_id) = std::str::from_utf8(req_bytes) else {
                    continue;
                };
                // `steps.metadata` field 9: 2 = uncached prompt tokens, 3 = output (includes
                // reasoning), 5 = cache read (additional to uncached input).
                let input = usage_fields.number(2).unwrap_or(0);
                let output = usage_fields.number(3).unwrap_or(0);
                let cache_read = usage_fields.number(5).unwrap_or(0);
                let reasoning = agy_reasoning_tokens(&usage_fields, output);
                if input.saturating_add(output).saturating_add(cache_read) == 0 {
                    continue;
                }
                let raw_model = models.get(req_id).map(String::as_str);
                let pub_model = public_model_id(RuntimeId::Agy, raw_model);
                let norm_model = pub_model
                    .clone()
                    .unwrap_or_else(|| normalize_model(raw_model));
                events.push(UsageEvent {
                    runtime: RuntimeId::Agy,
                    dedup_key: Some(format!("agy:{req_id}")),
                    ts: ts_ms,
                    model: norm_model,
                    public_model: pub_model,
                    project: "unknown".to_owned(),
                    thread: session_stem.clone(),
                    request_message: None,
                    account: "unknown".to_owned(),
                    input,
                    cache_read,
                    cache_write_5m: 0,
                    cache_write_1h: 0,
                    output,
                    reasoning,
                    speed: None,
                });
            }
        }
    }

    Some((events, bytes_read))
}

/// Drops live `RecordedTurnUsage` rows for `agy` sessions already covered by an Antigravity
/// conversation DB scan so turns executed inside Bosun are never double-counted.
fn filter_uncovered_recorded_turns(
    turns: &[RecordedTurnUsage],
    covered_agy_sessions: &HashMap<String, i64>,
) -> Vec<RecordedTurnUsage> {
    turns
        .iter()
        .filter(|turn| {
            if turn.runtime != RuntimeId::Agy {
                return true;
            }
            let Some(ref sid) = turn.native_session_id else {
                return true;
            };
            !covered_agy_sessions
                .get(sid)
                .is_some_and(|&max_ts| max_ts >= turn.ts_ms.saturating_sub(60_000))
        })
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// 7. Wire-Compatible Usage Summary Schema (matches packages/identity/src/usage-summary.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    pub day: String,
    pub runtime: RuntimeId,
    pub model: String,
    pub project: String,
    pub account: String,
    /// Uncached input tokens.
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// Output tokens including reasoning.
    pub output: u64,
    pub reasoning: u64,
    pub requests: u64,
    pub cost_usd: f64,
    /// All zero in a row that an older version cached.
    #[serde(default)]
    pub cost_by_type: CostByType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_extra_usd: Option<f64>,
    pub unpriced_requests: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHourRow {
    pub hour: i64,
    pub runtime: RuntimeId,
    pub model: String,
    pub project: String,
    pub thread: Option<String>,
    pub account: String,
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub reasoning: u64,
    pub requests: u64,
    pub cost_usd: f64,
    /// All zero in a row that an older version cached.
    #[serde(default)]
    pub cost_by_type: CostByType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_extra_usd: Option<f64>,
    pub unpriced_requests: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUsageCalendar {
    pub from: String,
    pub rows: Vec<UsageRow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUsagePublicModels {
    pub days: Vec<UsageRow>,
    pub hours: Vec<UsageHourRow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUsageExtended {
    pub from: String,
    pub hour_from: i64,
    pub hour_through: i64,
    pub rows: Vec<UsageHourRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hours_incomplete: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUsageHistory {
    pub at: i64,
    pub from: String,
    pub through: String,
    pub rows: Vec<UsageRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar: Option<LocalUsageCalendar>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_models: Option<LocalUsagePublicModels>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extended: Option<LocalUsageExtended>,
}

/// Exact wire type for `inventory.usage.accounts[*].windows[*]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryAccountWindow {
    pub window: LimitWindowKind,
    pub remaining: Option<f64>,
    pub reset_at: Option<i64>,
    pub observed_at: i64,
    pub limited: bool,
}

/// Exact wire type for `inventory.usage.accounts[*]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryAccount {
    pub runtime: RuntimeId,
    pub id: String,
    pub windows: Vec<UsageSummaryAccountWindow>,
}

/// Exact wire type for `inventory.usage.history.days[*]` / `extended.days[*]` / `calendar.days[*]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryDay {
    pub day: String,
    pub runtime: RuntimeId,
    pub account: Option<String>,
    /// Inclusive input (`uncached + cacheRead + cacheWrite`).
    pub input: u64,
    pub output: u64,
    pub requests: u64,
    pub unpriced: u64,
    pub cost_usd: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_extra_usd: Option<f64>,
}

/// Exact wire type for `inventory.usage.extended.hours[*]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryHour {
    pub hour: i64,
    pub runtime: RuntimeId,
    pub account: Option<String>,
    pub input: u64,
    pub output: u64,
    pub requests: u64,
    pub unpriced: u64,
    pub cost_usd: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_extra_usd: Option<f64>,
}

/// Exact wire type for `inventory.usage.modelBreakdown.days[*]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelDayBucket {
    pub day: String,
    pub runtime: RuntimeId,
    pub account: Option<String>,
    pub model: String,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// The row's part of `costUsd` of its bucket. `null` when none of its requests has a price.
    #[serde(default)]
    pub cost_usd: Option<f64>,
    /// The parts of `cost_usd`, left out when they are not known for all of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_by_type: Option<CostByType>,
}

/// Exact wire type for `inventory.usage.modelBreakdown.hours[*]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelHourBucket {
    pub hour: i64,
    pub runtime: RuntimeId,
    pub account: Option<String>,
    pub model: String,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_by_type: Option<CostByType>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelBreakdown {
    pub days: Vec<UsageModelDayBucket>,
    pub hours: Vec<UsageModelHourBucket>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryHistory {
    pub at: i64,
    pub from: String,
    pub through: String,
    pub folded_accounts: bool,
    pub days: Vec<UsageSummaryDay>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryExtension {
    pub from: String,
    pub days: Vec<UsageSummaryDay>,
    pub hour_from: i64,
    pub hour_through: i64,
    pub hours: Vec<UsageSummaryHour>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hours_incomplete: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryCalendar {
    pub from: String,
    pub days: Vec<UsageSummaryDay>,
}

/// Exact `inventory.usage` object accepted by `readUsageSummary(inventory.usage, inventory.at)`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub v: u8,
    pub accounts: Vec<UsageSummaryAccount>,
    /// Account-key-scoped physical log-source IDs (`logsrc_*`) per runtime for duplicate-writer
    /// detection on the same host without collapsing genuinely distinct physical log stores.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub sources: BTreeMap<RuntimeId, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<UsageSummaryHistory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extended: Option<UsageSummaryExtension>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar: Option<UsageSummaryCalendar>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_breakdown: Option<UsageModelBreakdown>,
    /// Independent non-quota runtime counters (`agy`), merged transparently by `readUsageSummary`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native: Option<Box<UsageSummary>>,
    /// The same for runtimes that earlier clients don't know. They drop a whole part with one of these in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more: Option<Box<UsageSummary>>,
}

pub fn is_valid_day(day: &str) -> bool {
    if day.len() != 10 {
        return false;
    }
    let b = day.as_bytes();
    if b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok()
}

pub fn shift_usage_day(day: &str, offset_days: i64) -> Option<String> {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    let shifted = date + ChronoDuration::days(offset_days);
    Some(shifted.format("%Y-%m-%d").to_string())
}

fn is_quota_runtime(runtime: RuntimeId) -> bool {
    matches!(runtime, RuntimeId::Claude | RuntimeId::Codex)
}

fn is_codex_account_wide_native(native: &str) -> bool {
    let trimmed = native.strip_prefix("codex:").unwrap_or(native);
    matches!(trimmed, "primary" | "secondary")
}

/// Exact match to `summarizeWindows` in `apps/bosund/src/inventory/usage-summary.ts`.
pub fn summarize_windows(scoped: &[RateLimitState]) -> Vec<UsageSummaryAccountWindow> {
    let mut out = Vec::new();
    for window in LIMIT_WINDOW_ORDER {
        let entries: Vec<&RateLimitState> =
            scoped.iter().filter(|l| l.window == window).collect();
        let account_wide: Vec<&RateLimitState> = entries
            .iter()
            .copied()
            .filter(|entry| match entry.runtime {
                RuntimeId::Claude => {
                    entry.native == "five_hour" || entry.native == "seven_day"
                }
                RuntimeId::Codex => is_codex_account_wide_native(&entry.native),
                _ => true,
            })
            .collect();

        // Deduplicate `codex:primary` with `primary`, picking freshest (preferring live probe on tie).
        let mut deduped_by_key: HashMap<String, &RateLimitState> = HashMap::new();
        for entry in account_wide {
            let key = if entry.runtime == RuntimeId::Codex {
                entry
                    .native
                    .strip_prefix("codex:")
                    .unwrap_or(&entry.native)
                    .to_owned()
            } else {
                entry.native.clone()
            };
            let replace = match deduped_by_key.get(&key) {
                None => true,
                Some(prev) => {
                    entry.at > prev.at
                        || (entry.at == prev.at && entry.source.rank() > prev.source.rank())
                }
            };
            if replace {
                deduped_by_key.insert(key, entry);
            }
        }
        let deduped: Vec<&RateLimitState> = deduped_by_key.into_values().collect();
        // When both a session-log bucket (e.g. `codex:primary` with 10080m) and a live probe
        // bucket (e.g. `codex:secondary` with 10080m) describe the same canonical window, select
        // the freshest observation (preferring live `Probe` over stale `Log` on ties).
        let measured = deduped.into_iter().max_by(|a, b| {
            a.at.cmp(&b.at)
                .then_with(|| a.source.rank().cmp(&b.source.rank()))
        });
        let limit = measured.or_else(|| {
            entries
                .iter()
                .copied()
                .filter(|e| e.limited)
                .fold(None::<&RateLimitState>, |latest, next| match latest {
                    None => Some(next),
                    Some(cur) => {
                        let next_r = next.reset_at.unwrap_or(i64::MAX);
                        let cur_r = cur.reset_at.unwrap_or(i64::MAX);
                        if next_r > cur_r {
                            Some(next)
                        } else {
                            Some(cur)
                        }
                    }
                })
        });
        let Some(limit) = limit else {
            continue;
        };
        let remaining = measured
            .and_then(|m| m.utilization)
            .filter(|u| u.is_finite() && (0.0..=1.0).contains(u))
            .map(|u| (1.0 - u).clamp(0.0, 1.0));
        if remaining.is_some() || limit.limited {
            out.push(UsageSummaryAccountWindow {
                window,
                remaining,
                reset_at: limit.reset_at,
                observed_at: limit.at,
                limited: limit.limited,
            });
        }
    }
    out
}

fn rounded_premium(premium: f64, cost: f64) -> f64 {
    let bound = premium.min(cost).max(0.0);
    if !bound.is_finite() || bound == 0.0 {
        return 0.0;
    }
    let scaled = (bound * 1_000_000.0).floor();
    let candidate = scaled / 1_000_000.0;
    if candidate <= bound {
        candidate
    } else {
        ((scaled - 1.0).max(0.0)) / 1_000_000.0
    }
}

fn compare_model_bucket_fields(
    a_input: u64,
    a_output: u64,
    a_rt: RuntimeId,
    a_acct: Option<&str>,
    a_model: &str,
    b_input: u64,
    b_output: u64,
    b_rt: RuntimeId,
    b_acct: Option<&str>,
    b_model: &str,
) -> std::cmp::Ordering {
    b_input
        .cmp(&a_input)
        .then_with(|| b_output.cmp(&a_output))
        .then_with(|| a_rt.as_str().cmp(b_rt.as_str()))
        .then_with(|| a_acct.unwrap_or("").cmp(b_acct.unwrap_or("")))
        .then_with(|| a_model.cmp(b_model))
}

/// Converts raw deduplicated `UsageEvent`s + recorded ACP `RecordedTurnUsage`s into a
/// `LocalUsageHistory` covering the 14-day legacy window, 90-day extended window, 24-hour
/// hourly window, 371-day calendar window, and verified `publicModels` breakdown.
pub fn build_local_usage_history(
    events: &[UsageEvent],
    recorded_turns: &[RecordedTurnUsage],
    at_ms: i64,
    zone: DayZone,
) -> LocalUsageHistory {
    let through = zone.day_of(at_ms);
    let from = shift_usage_day(&through, 1 - USAGE_DAYS).unwrap_or_else(|| through.clone());
    let extended_from =
        shift_usage_day(&through, 1 - USAGE_EXTENDED_DAYS).unwrap_or_else(|| from.clone());
    let calendar_from =
        shift_usage_day(&through, 1 - USAGE_CALENDAR_DAYS).unwrap_or_else(|| extended_from.clone());
    let hour_through = (at_ms / USAGE_HOUR_MS) * USAGE_HOUR_MS;
    let hour_from = hour_through - (USAGE_HOURS - 1) * USAGE_HOUR_MS;

    // Convert RecordedTurnUsage (for `agy` and any explicit live turn records) into UsageEvents.
    let mut all_events: Vec<UsageEvent> = events.to_vec();
    for turn in recorded_turns {
        let (uncached_input, cache_read, cache_write) = if turn.input_includes_cached {
            let cr = turn.cached_tokens.min(turn.input_tokens);
            let cw = turn
                .cache_write_tokens
                .min(turn.input_tokens.saturating_sub(cr));
            (turn.input_tokens - cr - cw, cr, cw)
        } else {
            (
                turn.input_tokens,
                turn.cached_tokens,
                turn.cache_write_tokens,
            )
        };
        let pub_model = public_model_id(turn.runtime, turn.model.as_deref());
        let norm_model = pub_model
            .clone()
            .unwrap_or_else(|| normalize_model(turn.model.as_deref()));
        all_events.push(UsageEvent {
            runtime: turn.runtime,
            dedup_key: None,
            ts: turn.ts_ms,
            model: norm_model,
            public_model: pub_model,
            project: "unknown".to_owned(),
            thread: Some(turn.thread_id.clone()).filter(|s| !s.is_empty()),
            request_message: None,
            account: "unknown".to_owned(),
            input: uncached_input,
            cache_read,
            cache_write_5m: cache_write,
            cache_write_1h: 0,
            output: turn.output_tokens,
            reasoning: 0,
            speed: None,
        });
    }

    #[derive(Hash, PartialEq, Eq, PartialOrd, Ord)]
    struct DayKey {
        day: String,
        runtime: RuntimeId,
        model: String,
        project: String,
        account: String,
    }
    #[derive(Hash, PartialEq, Eq, PartialOrd, Ord)]
    struct HourKey {
        hour: i64,
        runtime: RuntimeId,
        model: String,
        project: String,
        thread: Option<String>,
        account: String,
    }

    let mut recent_days: BTreeMap<DayKey, UsageRow> = BTreeMap::new();
    let mut calendar_days: BTreeMap<DayKey, UsageRow> = BTreeMap::new();
    let mut recent_hours: BTreeMap<HourKey, UsageHourRow> = BTreeMap::new();
    let mut pub_days: BTreeMap<DayKey, UsageRow> = BTreeMap::new();
    let mut pub_hours: BTreeMap<HourKey, UsageHourRow> = BTreeMap::new();

    for ev in &all_events {
        if ev.ts <= 0 || ev.ts > MAX_SAFE_TIMESTAMP_MS {
            continue;
        }
        let day = zone.day_of(ev.ts);
        if day < calendar_from || day > through {
            continue;
        }
        let req_tokens = RequestTokens {
            input: ev.input,
            cache_read: ev.cache_read,
            cache_write_5m: ev.cache_write_5m,
            cache_write_1h: ev.cache_write_1h,
            output: ev.output,
            fast: ev.speed == Some(RequestSpeed::Fast),
        };
        let long = is_long_context(&ev.model, &req_tokens);
        let measured = measured_request_cost(&ev.model, &req_tokens, ev.speed, long);
        let cost = measured.cost_usd.unwrap_or(0.0);
        let unpriced = if measured.cost_usd.is_none() { 1 } else { 0 };
        let cw_total = ev.cache_write_5m.saturating_add(ev.cache_write_1h);

        let accum_day = |map: &mut BTreeMap<DayKey, UsageRow>, model_name: String| {
            let key = DayKey {
                day: day.clone(),
                runtime: ev.runtime,
                model: model_name.clone(),
                project: ev.project.clone(),
                account: ev.account.clone(),
            };
            let entry = map.entry(key).or_insert_with(|| UsageRow {
                day: day.clone(),
                runtime: ev.runtime,
                model: model_name,
                project: ev.project.clone(),
                account: ev.account.clone(),
                input: 0,
                cache_read: 0,
                cache_write: 0,
                output: 0,
                reasoning: 0,
                requests: 0,
                cost_usd: 0.0,
                cost_by_type: CostByType::default(),
                fast_extra_usd: None,
                unpriced_requests: 0,
            });
            entry.input = entry.input.saturating_add(ev.input);
            entry.cache_read = entry.cache_read.saturating_add(ev.cache_read);
            entry.cache_write = entry.cache_write.saturating_add(cw_total);
            entry.output = entry.output.saturating_add(ev.output);
            entry.reasoning = entry.reasoning.saturating_add(ev.reasoning);
            entry.requests = entry.requests.saturating_add(1);
            entry.cost_usd += cost;
            entry.cost_by_type.add(measured.by_type);
            if let Some(prem) = measured.fast_extra_usd {
                entry.fast_extra_usd = Some(entry.fast_extra_usd.unwrap_or(0.0) + prem);
            }
            entry.unpriced_requests = entry.unpriced_requests.saturating_add(unpriced);
        };

        if day >= extended_from {
            accum_day(&mut recent_days, ev.model.clone());
            if let Some(ref pub_m) = ev.public_model {
                accum_day(&mut pub_days, pub_m.clone());
            }
        } else {
            accum_day(&mut calendar_days, ev.model.clone());
        }

        let hour = (ev.ts / USAGE_HOUR_MS) * USAGE_HOUR_MS;
        if hour >= hour_from && hour <= hour_through {
            let accum_hour = |map: &mut BTreeMap<HourKey, UsageHourRow>, model_name: String| {
                let key = HourKey {
                    hour,
                    runtime: ev.runtime,
                    model: model_name.clone(),
                    project: ev.project.clone(),
                    thread: ev.thread.clone(),
                    account: ev.account.clone(),
                };
                let entry = map.entry(key).or_insert_with(|| UsageHourRow {
                    hour,
                    runtime: ev.runtime,
                    model: model_name,
                    project: ev.project.clone(),
                    thread: ev.thread.clone(),
                    account: ev.account.clone(),
                    input: 0,
                    cache_read: 0,
                    cache_write: 0,
                    output: 0,
                    reasoning: 0,
                    requests: 0,
                    cost_usd: 0.0,
                    cost_by_type: CostByType::default(),
                    fast_extra_usd: None,
                    unpriced_requests: 0,
                });
                entry.input = entry.input.saturating_add(ev.input);
                entry.cache_read = entry.cache_read.saturating_add(ev.cache_read);
                entry.cache_write = entry.cache_write.saturating_add(cw_total);
                entry.output = entry.output.saturating_add(ev.output);
                entry.reasoning = entry.reasoning.saturating_add(ev.reasoning);
                entry.requests = entry.requests.saturating_add(1);
                entry.cost_usd += cost;
                entry.cost_by_type.add(measured.by_type);
                if let Some(prem) = measured.fast_extra_usd {
                    entry.fast_extra_usd = Some(entry.fast_extra_usd.unwrap_or(0.0) + prem);
                }
                entry.unpriced_requests = entry.unpriced_requests.saturating_add(unpriced);
            };

            accum_hour(&mut recent_hours, ev.model.clone());
            if let Some(ref pub_m) = ev.public_model {
                accum_hour(&mut pub_hours, pub_m.clone());
            }
        }
    }

    let cal_rows: Vec<UsageRow> = calendar_days.into_values().collect();
    LocalUsageHistory {
        at: at_ms,
        from,
        through,
        rows: recent_days.into_values().collect(),
        calendar: Some(LocalUsageCalendar {
            from: calendar_from,
            rows: cal_rows,
        }),
        public_models: Some(LocalUsagePublicModels {
            days: pub_days.into_values().collect(),
            hours: pub_hours.into_values().collect(),
        }),
        extended: Some(LocalUsageExtended {
            from: extended_from,
            hour_from,
            hour_through,
            rows: recent_hours.into_values().collect(),
            hours_incomplete: None,
        }),
    }
}

/// Builds per-runtime `turnUsage` arrays accepted by `readRuntimeSummaries`
/// (up to 128 recent `(thread, day)` rows + up to 90 recent `("", day)` daily totals per runtime).
pub fn build_runtime_turn_usage(
    recorded_turns: &[RecordedTurnUsage],
    zone: DayZone,
) -> HashMap<RuntimeId, Vec<RuntimeTurnUsageEntry>> {
    let mut by_rt_thread_day: HashMap<(RuntimeId, String, String), (i64, u64, u64, u64)> =
        HashMap::new();

    for turn in recorded_turns {
        if turn.ts_ms <= 0 || turn.ts_ms > MAX_SAFE_TIMESTAMP_MS {
            continue;
        }
        let thread = sanitize_turn_thread_id(&turn.thread_id);
        let day = zone.day_of(turn.ts_ms);
        let inclusive_input = if turn.input_includes_cached {
            turn.input_tokens
        } else {
            turn.input_tokens
                .saturating_add(turn.cached_tokens)
                .saturating_add(turn.cache_write_tokens)
        };
        let entry = by_rt_thread_day
            .entry((turn.runtime, thread, day))
            .or_insert((0, 0, 0, 0));
        entry.0 = entry.0.max(turn.ts_ms);
        entry.1 = entry.1.saturating_add(inclusive_input);
        entry.2 = entry.2.saturating_add(turn.output_tokens);
        entry.3 = entry.3.saturating_add(turn.cached_tokens);
    }

    let mut out: HashMap<RuntimeId, Vec<RuntimeTurnUsageEntry>> = HashMap::new();
    for rt in RuntimeId::ALL {
        let mut thread_rows: Vec<RuntimeTurnUsageEntry> = by_rt_thread_day
            .iter()
            .filter(|((r, t, _), _)| *r == rt && !t.is_empty())
            .map(|((_, thread, day), &(at, input, output, cached))| RuntimeTurnUsageEntry {
                thread: thread.clone(),
                day: day.clone(),
                at,
                input,
                output,
                cached,
            })
            .collect();
        if thread_rows.is_empty()
            && !by_rt_thread_day
                .keys()
                .any(|(r, _, _)| *r == rt)
        {
            continue;
        }
        thread_rows.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.thread.cmp(&b.thread)));
        thread_rows.truncate(MAX_TURN_USAGE_THREAD_ROWS);

        let mut day_totals: BTreeMap<String, (i64, u64, u64, u64)> = BTreeMap::new();
        for ((r, _, day), &(at, input, output, cached)) in &by_rt_thread_day {
            if *r != rt {
                continue;
            }
            let entry = day_totals.entry(day.clone()).or_insert((0, 0, 0, 0));
            entry.0 = entry.0.max(at);
            entry.1 = entry.1.saturating_add(input);
            entry.2 = entry.2.saturating_add(output);
            entry.3 = entry.3.saturating_add(cached);
        }
        let mut day_rows: Vec<RuntimeTurnUsageEntry> = day_totals
            .into_iter()
            .rev()
            .take(MAX_TURN_USAGE_DAY_ROWS)
            .map(|(day, (at, input, output, cached))| RuntimeTurnUsageEntry {
                thread: String::new(),
                day,
                at,
                input,
                output,
                cached,
            })
            .collect();

        thread_rows.append(&mut day_rows);
        thread_rows.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.thread.cmp(&a.thread)));
        out.insert(rt, thread_rows);
    }
    out
}

fn sanitize_turn_thread_id(raw: &str) -> String {
    let valid = raw.len() <= 128
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if valid {
        raw.to_owned()
    } else {
        String::new()
    }
}

/// Builds the exact `UsageSummary` projection accepted by `readUsageSummary`, matching
/// `apps/bosund/src/inventory/usage-summary.ts` (`summarizeUsage`).
pub fn summarize_usage(
    history: Option<&LocalUsageHistory>,
    active_accounts: &HashMap<RuntimeId, String>,
    observations: &[RateLimitState],
    now_ms: i64,
    account_key_secret: &[u8],
    fold_history_accounts: bool,
    disabled_runtimes: &[RuntimeId],
) -> UsageSummary {
    let mut accounts: Vec<UsageSummaryAccount> = Vec::new();
    let mut days: Vec<UsageSummaryDay> = Vec::new();
    let mut prior_days: Vec<UsageSummaryDay> = Vec::new();
    let mut hours: Vec<UsageSummaryHour> = Vec::new();
    let mut model_days: Vec<UsageModelDayBucket> = Vec::new();
    let mut model_hours: Vec<UsageModelHourBucket> = Vec::new();
    let mut folded_accounts = false;

    for runtime in RuntimeId::ALL {
        if disabled_runtimes.contains(&runtime) {
            continue;
        }
        let visible = history;
        let recent: Vec<&UsageRow> = visible
            .map(|h| h.rows.iter().filter(|r| r.runtime == runtime).collect())
            .unwrap_or_default();
        let prior: Vec<&UsageRow> = visible
            .and_then(|h| h.calendar.as_ref())
            .map(|c| c.rows.iter().filter(|r| r.runtime == runtime).collect())
            .unwrap_or_default();
        let hourly: Vec<&UsageHourRow> = visible
            .and_then(|h| h.extended.as_ref())
            .map(|e| e.rows.iter().filter(|r| r.runtime == runtime).collect())
            .unwrap_or_default();

        let mut rt_obs: Vec<RateLimitState> = observations
            .iter()
            .filter(|o| {
                o.runtime == runtime
                    && o.at > 0
                    && o.at <= now_ms
                    && runtime_limit_is_current(o.reset_at, Some(o.at), now_ms)
            })
            .cloned()
            .collect();
        rt_obs.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.account.cmp(&b.account)));

        let mut ordered_ids: Vec<String> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        if is_quota_runtime(runtime) {
            let mut push_id = |id: &str| {
                if is_local_account_id(id) && seen_ids.insert(id.to_owned()) {
                    ordered_ids.push(id.to_owned());
                }
            };
            if let Some(active) = active_accounts.get(&runtime) {
                push_id(active);
            }
            for o in &rt_obs {
                push_id(&o.account);
            }
            for r in hourly.iter().rev() {
                push_id(&r.account);
            }
            for r in recent.iter().rev() {
                push_id(&r.account);
            }
            for r in prior.iter().rev() {
                push_id(&r.account);
            }
        }

        let any_local_in_history = recent.iter().any(|r| is_local_account_id(&r.account))
            || hourly.iter().any(|r| is_local_account_id(&r.account))
            || prior.iter().any(|r| is_local_account_id(&r.account));
        if ordered_ids.len() > USAGE_ACCOUNTS_PER_RUNTIME
            || (fold_history_accounts && any_local_in_history)
        {
            folded_accounts = true;
        }

        let mut aliases: HashMap<String, String> = HashMap::new();
        for id in ordered_ids.into_iter().take(USAGE_ACCOUNTS_PER_RUNTIME) {
            let alias = runtime_quota_account_alias(account_key_secret, runtime, &id);
            aliases.insert(id.clone(), alias.clone());
            let acct_obs: Vec<RateLimitState> = rt_obs
                .iter()
                .filter(|o| o.account == id)
                .cloned()
                .collect();
            accounts.push(UsageSummaryAccount {
                runtime,
                id: alias,
                windows: summarize_windows(&acct_obs),
            });
        }

        days.extend(roll_up_days(
            &recent,
            runtime,
            &aliases,
            fold_history_accounts,
            true,
        ));
        prior_days.extend(roll_up_days(
            &prior,
            runtime,
            &aliases,
            fold_history_accounts,
            false,
        ));
        hours.extend(roll_up_hours(
            &hourly,
            runtime,
            &aliases,
            fold_history_accounts,
        ));

        if let Some(pub_models) = visible.and_then(|h| h.public_models.as_ref()) {
            let h = visible.unwrap();
            let from_bound = h
                .extended
                .as_ref()
                .map_or(h.from.as_str(), |e| e.from.as_str());
            let report_days: Vec<&UsageRow> = pub_models
                .days
                .iter()
                .filter(|r| r.runtime == runtime && r.day.as_str() >= from_bound)
                .collect();
            let report_hours: Vec<&UsageHourRow> = if h.extended.is_some() {
                pub_models
                    .hours
                    .iter()
                    .filter(|r| r.runtime == runtime)
                    .collect()
            } else {
                Vec::new()
            };
            model_days.extend(roll_up_model_days(
                &report_days,
                runtime,
                &aliases,
                fold_history_accounts,
            ));
            model_hours.extend(roll_up_model_hours(
                &report_hours,
                runtime,
                &aliases,
                fold_history_accounts,
            ));
        }
    }

    let extension = history.and_then(|h| h.extended.as_ref());
    let calendar = match (history.and_then(|h| h.calendar.as_ref()), extension) {
        (Some(cal), Some(_)) => Some(UsageSummaryCalendar {
            from: cal.from.clone(),
            days: prior_days,
        }),
        _ => None,
    };
    let summary_history = history.map(|h| UsageSummaryHistory {
        at: h.at,
        from: h.from.clone(),
        through: h.through.clone(),
        folded_accounts,
        days: days
            .iter()
            .filter(|d| d.day >= h.from)
            .cloned()
            .collect(),
    });
    let summary_extended = extension.map(|ext| UsageSummaryExtension {
        from: ext.from.clone(),
        days,
        hour_from: ext.hour_from,
        hour_through: ext.hour_through,
        hours,
        hours_incomplete: ext.hours_incomplete.filter(|&v| v),
    });

    let model_breakdown = if !model_days.is_empty() || !model_hours.is_empty() {
        model_days.sort_by(|a, b| {
            b.day.cmp(&a.day).then_with(|| {
                compare_model_bucket_fields(
                    a.input,
                    a.output,
                    a.runtime,
                    a.account.as_deref(),
                    &a.model,
                    b.input,
                    b.output,
                    b.runtime,
                    b.account.as_deref(),
                    &b.model,
                )
            })
        });
        model_days.truncate(USAGE_MODEL_DAY_ROWS);
        model_hours.sort_by(|a, b| {
            b.hour.cmp(&a.hour).then_with(|| {
                compare_model_bucket_fields(
                    a.input,
                    a.output,
                    a.runtime,
                    a.account.as_deref(),
                    &a.model,
                    b.input,
                    b.output,
                    b.runtime,
                    b.account.as_deref(),
                    &b.model,
                )
            })
        });
        model_hours.truncate(USAGE_MODEL_HOUR_ROWS);
        Some(UsageModelBreakdown {
            days: model_days,
            hours: model_hours,
        })
    } else {
        None
    };

    UsageSummary {
        v: 1,
        accounts,
        sources: BTreeMap::new(),
        history: summary_history,
        extended: summary_extended,
        calendar,
        model_breakdown,
        native: None,
        more: None,
    }
}

fn roll_up_days(
    rows: &[&UsageRow],
    runtime: RuntimeId,
    aliases: &HashMap<String, String>,
    fold: bool,
    keep_premium: bool,
) -> Vec<UsageSummaryDay> {
    let mut buckets: BTreeMap<(String, Option<String>), UsageSummaryDay> = BTreeMap::new();
    for row in rows {
        if row.requests == 0 {
            continue;
        }
        let account = if fold {
            None
        } else {
            aliases.get(&row.account).cloned()
        };
        let key = (row.day.clone(), account.clone());
        let sum = buckets.entry(key).or_insert_with(|| UsageSummaryDay {
            day: row.day.clone(),
            runtime,
            account,
            input: 0,
            output: 0,
            requests: 0,
            unpriced: 0,
            cost_usd: 0.0,
            fast_extra_usd: None,
        });
        let inclusive_in = row
            .input
            .saturating_add(row.cache_read)
            .saturating_add(row.cache_write);
        sum.input = sum.input.saturating_add(inclusive_in);
        sum.output = sum.output.saturating_add(row.output);
        sum.requests = sum.requests.saturating_add(row.requests);
        sum.unpriced = sum.unpriced.saturating_add(row.unpriced_requests);
        sum.cost_usd += row.cost_usd;
        if keep_premium {
            if let Some(prem) = row.fast_extra_usd {
                sum.fast_extra_usd = Some(sum.fast_extra_usd.unwrap_or(0.0) + prem);
            }
        }
    }
    buckets
        .into_values()
        .map(|mut row| {
            if row.unpriced >= row.requests {
                row.unpriced = row.requests;
                row.cost_usd = 0.0;
                row.fast_extra_usd = None;
            } else if let Some(prem) = row.fast_extra_usd {
                row.fast_extra_usd = Some(rounded_premium(prem, row.cost_usd));
            }
            row
        })
        .collect()
}

fn roll_up_hours(
    rows: &[&UsageHourRow],
    runtime: RuntimeId,
    aliases: &HashMap<String, String>,
    fold: bool,
) -> Vec<UsageSummaryHour> {
    let mut buckets: BTreeMap<(i64, Option<String>), UsageSummaryHour> = BTreeMap::new();
    for row in rows {
        if row.requests == 0 {
            continue;
        }
        let account = if fold {
            None
        } else {
            aliases.get(&row.account).cloned()
        };
        let key = (row.hour, account.clone());
        let sum = buckets.entry(key).or_insert_with(|| UsageSummaryHour {
            hour: row.hour,
            runtime,
            account,
            input: 0,
            output: 0,
            requests: 0,
            unpriced: 0,
            cost_usd: 0.0,
            fast_extra_usd: None,
        });
        let inclusive_in = row
            .input
            .saturating_add(row.cache_read)
            .saturating_add(row.cache_write);
        sum.input = sum.input.saturating_add(inclusive_in);
        sum.output = sum.output.saturating_add(row.output);
        sum.requests = sum.requests.saturating_add(row.requests);
        sum.unpriced = sum.unpriced.saturating_add(row.unpriced_requests);
        sum.cost_usd += row.cost_usd;
        if let Some(prem) = row.fast_extra_usd {
            sum.fast_extra_usd = Some(sum.fast_extra_usd.unwrap_or(0.0) + prem);
        }
    }
    buckets
        .into_values()
        .map(|mut row| {
            if row.unpriced >= row.requests {
                row.unpriced = row.requests;
                row.cost_usd = 0.0;
                row.fast_extra_usd = None;
            } else if let Some(prem) = row.fast_extra_usd {
                row.fast_extra_usd = Some(rounded_premium(prem, row.cost_usd));
            }
            row
        })
        .collect()
}

fn roll_up_model_days(
    rows: &[&UsageRow],
    runtime: RuntimeId,
    aliases: &HashMap<String, String>,
    fold: bool,
) -> Vec<UsageModelDayBucket> {
    let mut buckets: BTreeMap<(String, Option<String>, String), UsageModelDayBucket> =
        BTreeMap::new();
    for row in rows {
        let inclusive_in = row
            .input
            .saturating_add(row.cache_read)
            .saturating_add(row.cache_write);
        if !is_usage_model_id(runtime, &row.model)
            || inclusive_in.saturating_add(row.output) == 0
        {
            continue;
        }
        let account = if fold {
            None
        } else {
            aliases.get(&row.account).cloned()
        };
        let key = (row.day.clone(), account.clone(), row.model.clone());
        let sum = buckets.entry(key).or_insert_with(|| UsageModelDayBucket {
            day: row.day.clone(),
            runtime,
            account,
            model: row.model.clone(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            cost_usd: None,
            cost_by_type: None,
        });
        sum.input = sum.input.saturating_add(inclusive_in);
        sum.output = sum.output.saturating_add(row.output);
        sum.cache_read = sum.cache_read.saturating_add(row.cache_read);
        sum.cache_write = sum.cache_write.saturating_add(row.cache_write);
        if row.unpriced_requests < row.requests {
            sum.cost_usd = Some(sum.cost_usd.unwrap_or(0.0) + row.cost_usd);
            sum.cost_by_type.get_or_insert_default().add(row.cost_by_type);
        }
    }
    buckets
        .into_values()
        .map(|mut row| {
            // Rows of a log that is gone can come from a version that did not keep the parts.
            row.cost_by_type = row
                .cost_by_type
                .filter(|parts| (parts.total() - row.cost_usd.unwrap_or(0.0)).abs() < 1e-6)
                .map(|parts| parts.map(rounded_usd));
            row.cost_usd = row.cost_usd.map(rounded_usd);
            row
        })
        .collect()
}

fn roll_up_model_hours(
    rows: &[&UsageHourRow],
    runtime: RuntimeId,
    aliases: &HashMap<String, String>,
    fold: bool,
) -> Vec<UsageModelHourBucket> {
    let mut buckets: BTreeMap<(i64, Option<String>, String), UsageModelHourBucket> = BTreeMap::new();
    for row in rows {
        let inclusive_in = row
            .input
            .saturating_add(row.cache_read)
            .saturating_add(row.cache_write);
        if !is_usage_model_id(runtime, &row.model)
            || inclusive_in.saturating_add(row.output) == 0
        {
            continue;
        }
        let account = if fold {
            None
        } else {
            aliases.get(&row.account).cloned()
        };
        let key = (row.hour, account.clone(), row.model.clone());
        let sum = buckets.entry(key).or_insert_with(|| UsageModelHourBucket {
            hour: row.hour,
            runtime,
            account,
            model: row.model.clone(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            cost_usd: None,
            cost_by_type: None,
        });
        sum.input = sum.input.saturating_add(inclusive_in);
        sum.output = sum.output.saturating_add(row.output);
        sum.cache_read = sum.cache_read.saturating_add(row.cache_read);
        sum.cache_write = sum.cache_write.saturating_add(row.cache_write);
        if row.unpriced_requests < row.requests {
            sum.cost_usd = Some(sum.cost_usd.unwrap_or(0.0) + row.cost_usd);
            sum.cost_by_type.get_or_insert_default().add(row.cost_by_type);
        }
    }
    buckets
        .into_values()
        .map(|mut row| {
            // Rows of a log that is gone can come from a version that did not keep the parts.
            row.cost_by_type = row
                .cost_by_type
                .filter(|parts| (parts.total() - row.cost_usd.unwrap_or(0.0)).abs() < 1e-6)
                .map(|parts| parts.map(rounded_usd));
            row.cost_usd = row.cost_usd.map(rounded_usd);
            row
        })
        .collect()
}

/// The part of the report that a runtime's rows go into.
fn usage_part(runtime: RuntimeId) -> u8 {
    match runtime {
        RuntimeId::Claude | RuntimeId::Codex => 0,
        RuntimeId::Agy => 1,
        RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => 2,
    }
}

/// Splits non-quota runtime rows into `usage.native` and `usage.more` so v1 and newer clients both
/// validate cleanly via `readUsageSummary` (matches `usageForDiscovery` in TS).
pub fn usage_for_discovery(report: UsageSummary) -> UsageSummary {
    let has = |part: u8| {
        let is = |runtime: RuntimeId| usage_part(runtime) == part;
        report.history.as_ref().is_some_and(|h| h.days.iter().any(|r| is(r.runtime)))
            || report.extended.as_ref().is_some_and(|e| {
                e.days.iter().any(|r| is(r.runtime)) || e.hours.iter().any(|r| is(r.runtime))
            })
            || report.calendar.as_ref().is_some_and(|c| c.days.iter().any(|r| is(r.runtime)))
    };
    let (has_native, has_more) = (has(1), has(2));
    if report.history.is_none() || !(has_native || has_more) {
        return report;
    }

    let select = |part: u8| -> UsageSummary {
        let keep = |rt: RuntimeId| usage_part(rt) == part;
        let sources: BTreeMap<RuntimeId, String> = report
            .sources
            .iter()
            .filter(|(&rt, _)| keep(rt))
            .map(|(&rt, id)| (rt, id.clone()))
            .collect();
        UsageSummary {
            v: 1,
            accounts: if part > 0 {
                Vec::new()
            } else {
                report.accounts.clone()
            },
            sources,
            history: report.history.as_ref().map(|h| UsageSummaryHistory {
                at: h.at,
                from: h.from.clone(),
                through: h.through.clone(),
                folded_accounts: h.folded_accounts,
                days: h
                    .days
                    .iter()
                    .filter(|r| keep(r.runtime))
                    .cloned()
                    .collect(),
            }),
            extended: report.extended.as_ref().map(|e| UsageSummaryExtension {
                from: e.from.clone(),
                days: e
                    .days
                    .iter()
                    .filter(|r| keep(r.runtime))
                    .cloned()
                    .collect(),
                hour_from: e.hour_from,
                hour_through: e.hour_through,
                hours: e
                    .hours
                    .iter()
                    .filter(|r| keep(r.runtime))
                    .cloned()
                    .collect(),
                hours_incomplete: e.hours_incomplete,
            }),
            calendar: report.calendar.as_ref().map(|c| UsageSummaryCalendar {
                from: c.from.clone(),
                days: c
                    .days
                    .iter()
                    .filter(|r| keep(r.runtime))
                    .cloned()
                    .collect(),
            }),
            model_breakdown: report.model_breakdown.as_ref().and_then(|mb| {
                let d: Vec<UsageModelDayBucket> = mb
                    .days
                    .iter()
                    .filter(|r| keep(r.runtime))
                    .cloned()
                    .collect();
                let h: Vec<UsageModelHourBucket> = mb
                    .hours
                    .iter()
                    .filter(|r| keep(r.runtime))
                    .cloned()
                    .collect();
                if d.is_empty() && h.is_empty() {
                    None
                } else {
                    Some(UsageModelBreakdown { days: d, hours: h })
                }
            }),
            native: None,
            more: None,
        }
    };

    let mut primary = select(0);
    primary.native = has_native.then(|| Box::new(select(1)));
    primary.more = has_more.then(|| Box::new(select(2)));
    primary
}

/// Strips optional `fastExtraUsd` fields for budget fitting.
pub fn without_usage_premiums(mut usage: UsageSummary) -> UsageSummary {
    if let Some(ref mut h) = usage.history {
        for d in &mut h.days {
            d.fast_extra_usd = None;
        }
    }
    if let Some(ref mut e) = usage.extended {
        for d in &mut e.days {
            d.fast_extra_usd = None;
        }
        for h in &mut e.hours {
            h.fast_extra_usd = None;
        }
    }
    usage
}

/// Fits a deterministic prefix of `modelBreakdown` rows (`hours` first, then `days`) into
/// `available_bytes` (matching `fitUsageModelBreakdown`).
pub fn fit_usage_model_breakdown(
    breakdown: &UsageModelBreakdown,
    available_bytes: usize,
) -> Option<UsageModelBreakdown> {
    let overhead = serde_json::to_vec(&json!({ "modelBreakdown": { "days": [], "hours": [] } }))
        .ok()?
        .len()
        .saturating_sub(1);
    if available_bytes < overhead {
        return None;
    }
    let mut remaining = available_bytes - overhead;

    let mut hours = Vec::new();
    for row in &breakdown.hours {
        let len = serde_json::to_vec(row).ok()?.len() + usize::from(!hours.is_empty());
        if len > remaining {
            break;
        }
        remaining -= len;
        hours.push(row.clone());
    }

    let mut days = Vec::new();
    if hours.len() == breakdown.hours.len() {
        for row in &breakdown.days {
            let len = serde_json::to_vec(row).ok()?.len() + usize::from(!days.is_empty());
            if len > remaining {
                break;
            }
            remaining -= len;
            days.push(row.clone());
        }
    }

    if hours.is_empty() && days.is_empty() {
        None
    } else {
        Some(UsageModelBreakdown { days, hours })
    }
}

// ---------------------------------------------------------------------------
// 8. Top-Level V1 Usage History Scan (`scan_v1_usage_history`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct V1UsageScanInput<'a> {
    pub roots: &'a UsageScanRoots,
    pub recorded_turns: &'a [RecordedTurnUsage],
    pub active_accounts: &'a HashMap<RuntimeId, String>,
    pub live_rate_limits: &'a [RateLimitState],
    pub account_key_secret: &'a [u8],
    pub now_ms: i64,
    pub zone: DayZone,
    pub fold_history_accounts: bool,
    pub disabled_runtimes: &'a [RuntimeId],
}

#[derive(Debug, Clone)]
pub struct V1UsageScanOutput {
    pub stats: UsageScanStats,
    pub local_history: LocalUsageHistory,
    /// Exact `inventory.usage` object accepted by `readUsageSummary(inventory.usage, inventory.at)`.
    pub inventory_usage: UsageSummary,
    /// Per-runtime `turnUsage` arrays accepted by `readRuntimeSummaries`.
    pub runtime_turn_usage: HashMap<RuntimeId, Vec<RuntimeTurnUsageEntry>>,
    /// Rate-limit observations recovered from Codex session logs during scan.
    pub log_rate_limits: Vec<RateLimitObservation>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundLiveLimits {
    /// Verified local provider account ID (`acct_*`) that issued `limits`, or `None` when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub limits: Vec<RuntimeLimitSummary>,
}

/// Computes a stable physical identifier for a daemon's own state home (used only when an enabled
/// runtime reports recorded turns without an existing on-disk log directory). Never logged.
pub fn compute_ledger_source_key(
    bosun_home: &Path,
    runtime: RuntimeId,
    host_id_override: Option<&str>,
) -> Option<String> {
    let host_id = host_id_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| local_host_machine_id())?;
    let home_id = physical_root_identity(bosun_home)?;
    Some(format!("host:{host_id}|ledger:{}:{home_id}", runtime.as_str()))
}

#[derive(Debug, Clone)]
pub struct CachedLocalUsageScan {
    pub stats: UsageScanStats,
    pub local_history: LocalUsageHistory,
    pub log_rate_limits: Vec<RateLimitObservation>,
    pub runtime_turn_usage: HashMap<RuntimeId, Vec<RuntimeTurnUsageEntry>>,
    /// Secret-independent physical log-source keys per runtime (never published raw on the wire).
    pub source_keys: BTreeMap<RuntimeId, String>,
    pub scanned_at_ms: i64,
}

/// Projects a secret-independent `CachedLocalUsageScan` (plus freshest active accounts & live
/// limits bound to their issuing provider accounts) into a wire-ready `UsageSummary` keyed
/// strictly to `account_key_secret`.
///
/// Refuses zero/empty secrets (`None`) so wrong/zero-key aliases are never published. Never
/// fabricates, guesses, or cross-attributes live limits to another account when `bound.account_id`
/// is missing or differs from the currently active account on disk.
#[allow(clippy::too_many_arguments)]
pub fn project_usage_summary_for_secret(
    scan: Option<&CachedLocalUsageScan>,
    active_accounts: &HashMap<RuntimeId, String>,
    live_limits: &HashMap<RuntimeId, BoundLiveLimits>,
    account_key_secret: &[u8],
    now_ms: i64,
    fold_history_accounts: bool,
    disabled_runtimes: &[RuntimeId],
) -> Option<UsageSummary> {
    if !is_valid_account_key_secret(account_key_secret) {
        return None;
    }

    let visible_active_accounts: HashMap<RuntimeId, String> = active_accounts
        .iter()
        .filter(|(&rt, acct)| !disabled_runtimes.contains(&rt) && is_local_account_id(acct))
        .map(|(&rt, acct)| (rt, acct.clone()))
        .collect();

    let mut book = RateLimitBook::new();
    if let Some(cached) = scan {
        for obs in &cached.log_rate_limits {
            if !disabled_runtimes.contains(&obs.runtime) && is_local_account_id(&obs.account) {
                book.observe(obs);
            }
        }
    }
    for rt in [RuntimeId::Codex, RuntimeId::Claude] {
        if disabled_runtimes.contains(&rt) {
            continue;
        }
        let Some(bound) = live_limits.get(&rt).filter(|b| !b.limits.is_empty()) else {
            continue;
        };
        // Bind live limits strictly to the provider account that issued them; never stamp
        // unattributed limits onto whichever active account currently sits on disk.
        let Some(acct) = bound
            .account_id
            .as_deref()
            .filter(|id| is_local_account_id(id))
        else {
            continue;
        };
        for state in runtime_limits_to_rate_limit_states(rt, acct, &bound.limits, now_ms) {
            book.observe(&RateLimitObservation {
                account: state.account,
                runtime: state.runtime,
                native: Some(state.native),
                status: state.status,
                utilization: state.utilization,
                reset_at: state.reset_at,
                window_minutes: state.window_minutes,
                source: state.source,
                at: state.at,
            });
        }
    }
    let merged_limits = book.list(now_ms);

    if scan.is_none() {
        let has_current_verified_window = merged_limits.iter().any(|o| {
            is_quota_runtime(o.runtime)
                && !disabled_runtimes.contains(&o.runtime)
                && is_local_account_id(&o.account)
                && o.at > 0
                && o.at <= now_ms
                && runtime_limit_is_current(o.reset_at, Some(o.at), now_ms)
                && (o.utilization.is_some() || o.limited)
        });
        if !has_current_verified_window {
            return None;
        }
    }

    let mut summary = summarize_usage(
        scan.map(|s| &s.local_history),
        &visible_active_accounts,
        &merged_limits,
        now_ms,
        account_key_secret,
        fold_history_accounts,
        disabled_runtimes,
    );
    if let Some(cached) = scan {
        for (&rt, physical_key) in &cached.source_keys {
            if !disabled_runtimes.contains(&rt) {
                summary.sources.insert(
                    rt,
                    runtime_usage_log_source_id(account_key_secret, rt, physical_key),
                );
            }
        }
    }
    Some(usage_for_discovery(summary))
}

/// Scans Claude & Codex JSONL logs incrementally via `scanner`, merges official ACP turn usage
/// (`agy` and live turns), computes API-equivalent USD costs (keeping unpriced models!), and
/// builds both `inventory.usage` (ready for `readUsageSummary`) and per-runtime `turnUsage`.
pub fn scan_v1_usage_history(
    scanner: &mut UsageHistoryScanner,
    input: &V1UsageScanInput<'_>,
) -> V1UsageScanOutput {
    let enabled: Vec<RuntimeId> = RuntimeId::ALL
        .into_iter()
        .filter(|rt| !input.disabled_runtimes.contains(rt))
        .collect();
    let (events, log_rate_limits, stats) = scanner.scan(input.roots, Some(&enabled));

    let visible_turns: Vec<RecordedTurnUsage> = input
        .recorded_turns
        .iter()
        .filter(|t| !input.disabled_runtimes.contains(&t.runtime))
        .cloned()
        .collect();

    let mut covered_agy_sessions: HashMap<String, i64> = HashMap::new();
    for ev in &events {
        if ev.runtime == RuntimeId::Agy {
            if let Some(ref sid) = ev.thread {
                covered_agy_sessions
                    .entry(sid.clone())
                    .and_modify(|ts| *ts = (*ts).max(ev.ts))
                    .or_insert(ev.ts);
            }
        }
    }
    let uncovered_turns = filter_uncovered_recorded_turns(&visible_turns, &covered_agy_sessions);

    let local_history =
        build_local_usage_history(&events, &uncovered_turns, input.now_ms, input.zone);

    // Merge live rate limits with session-log observations into a RateLimitBook.
    let mut book = RateLimitBook::new();
    for obs in &log_rate_limits {
        book.observe(obs);
    }
    for state in input.live_rate_limits {
        let resolved_account = if is_local_account_id(&state.account) {
            Some(state.account.clone())
        } else {
            resolve_fallback_account_id(state.runtime, input.active_accounts)
        };
        let Some(acct) = resolved_account else {
            continue;
        };
        book.observe(&RateLimitObservation {
            account: acct,
            runtime: state.runtime,
            native: Some(state.native.clone()),
            status: state.status,
            utilization: state.utilization,
            reset_at: state.reset_at,
            window_minutes: state.window_minutes,
            source: state.source,
            at: state.at,
        });
    }
    let merged_limits = book.list(input.now_ms);

    let mut summary = summarize_usage(
        Some(&local_history),
        input.active_accounts,
        &merged_limits,
        input.now_ms,
        input.account_key_secret,
        input.fold_history_accounts,
        input.disabled_runtimes,
    );
    if is_valid_account_key_secret(input.account_key_secret) {
        for (rt, physical_key) in compute_runtime_log_source_keys(input.roots, &enabled, None) {
            summary.sources.insert(
                rt,
                runtime_usage_log_source_id(input.account_key_secret, rt, &physical_key),
            );
        }
    }
    let inventory_usage = usage_for_discovery(summary);

    // `turnUsage` carries ACP/recorded turn usage for non-history runtimes (`agy`) plus any
    // explicitly recorded runtime turns not covered by local JSONL logs.
    let agy_turns: Vec<RecordedTurnUsage> = visible_turns
        .iter()
        .filter(|t| t.runtime.speaks_acp())
        .cloned()
        .collect();
    let runtime_turn_usage = build_runtime_turn_usage(&agy_turns, input.zone);

    V1UsageScanOutput {
        stats,
        local_history,
        inventory_usage,
        runtime_turn_usage,
        log_rate_limits,
    }
}

fn resolve_fallback_account_id(
    runtime: RuntimeId,
    active_accounts: &HashMap<RuntimeId, String>,
) -> Option<String> {
    active_accounts
        .get(&runtime)
        .filter(|id| is_local_account_id(id))
        .cloned()
}

/// Stable cache key identifying the schema version, the prices and the timezone mapping of a `DayZone`.
pub fn day_zone_cache_key(zone: DayZone) -> String {
    static VERSION: OnceLock<String> = OnceLock::new();
    let version = VERSION.get_or_init(|| {
        let digest = sha256_parts(&[format!("{PRICES:?}").as_bytes()]);
        format!("{USAGE_CACHE_SCHEMA_VERSION}-{:02x}{:02x}{:02x}{:02x}", digest[0], digest[1], digest[2], digest[3])
    });
    match zone {
        DayZone::Utc => format!("{version}:utc"),
        DayZone::FixedOffsetSecs(secs) => format!("{version}:fixed:{secs}"),
        DayZone::Local => {
            let tz_env = env::var("TZ").unwrap_or_default();
            let jan = DateTime::<Utc>::from_timestamp(1_767_225_600, 0)
                .map(|t| t.with_timezone(&Local).offset().local_minus_utc())
                .unwrap_or(0);
            let jul = DateTime::<Utc>::from_timestamp(1_782_864_000, 0)
                .map(|t| t.with_timezone(&Local).offset().local_minus_utc())
                .unwrap_or(0);
            format!("{version}:local:{jan}:{jul}:{tz_env}")
        }
    }
}

fn usage_cache_has_claims(zone_key: &str) -> bool {
    zone_key
        .strip_prefix('v')
        .and_then(|rest| rest.split(['-', ':']).next()?.parse::<u32>().ok())
        .is_some_and(|version| version >= USAGE_CACHE_FIRST_WITH_CLAIMS)
}

/// Compact per-file aggregated summary stored in SQLite (`usage_file_cache`) so scanning thousands
/// of Codex `.jsonl.zst` archives uses minimal RSS and avoids re-decompressing unchanged archives.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactFileUsageSummary {
    day_rows: Vec<UsageRow>,
    pub_day_rows: Vec<UsageRow>,
    hour_rows: Vec<UsageHourRow>,
    pub_hour_rows: Vec<UsageHourRow>,
    rate_limits: Vec<RateLimitObservation>,
    session_owners: Vec<(String, String)>,
    codex_accounts: Vec<String>,
    events: usize,
    duplicates: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_event_ts_ms: Option<i64>,
}

#[derive(Clone, Hash, PartialEq, Eq, PartialOrd, Ord)]
struct CompactDayKey {
    day: String,
    runtime: RuntimeId,
    model: String,
    project: String,
    account: String,
}

#[derive(Clone, Hash, PartialEq, Eq, PartialOrd, Ord)]
struct CompactHourKey {
    hour: i64,
    runtime: RuntimeId,
    model: String,
    project: String,
    thread: Option<String>,
    account: String,
}

fn dedup_key_fingerprint(key: &str) -> [u8; 16] {
    let digest = sha256_parts(&[key.as_bytes()]);
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

fn usage_file_id(path: &str) -> i64 {
    let digest = sha256_parts(&[path.as_bytes()]);
    i64::from_le_bytes(digest[..8].try_into().unwrap())
}

/// Takes requests with the size of this file's copy, and says which of them this file counts.
type ClaimRequests<'a> = dyn Fn(&[([u8; 16], u64)]) -> Vec<bool> + 'a;

/// Streaming single-file accumulator that folds each parsed JSONL line directly into tiny
/// day/hour buckets without ever materializing a full-file `Vec<UsageEvent>` in memory.
struct CompactFileUsageAccumulator<'a> {
    /// Says which requests no other file counts already: a resumed or forked session copies them.
    claim: &'a ClaimRequests<'a>,
    waiting: Vec<(Option<[u8; 16]>, UsageEvent)>,
    zone: DayZone,
    hour_retain_since_ms: i64,
    /// Where a request waits. Codex requests do not wait for the end of the file.
    seen_keys: HashMap<[u8; 16], usize>,
    day_map: BTreeMap<CompactDayKey, UsageRow>,
    pub_day_map: BTreeMap<CompactDayKey, UsageRow>,
    hour_map: BTreeMap<CompactHourKey, UsageHourRow>,
    pub_hour_map: BTreeMap<CompactHourKey, UsageHourRow>,
    latest_rl: HashMap<(String, String), RateLimitObservation>,
    session_owners: HashMap<String, String>,
    codex_accounts: HashSet<String>,
    pending_event: Option<UsageEvent>,
    events: usize,
    duplicates: usize,
    max_event_ts_ms: Option<i64>,
}

impl<'a> CompactFileUsageAccumulator<'a> {
    fn new(zone: DayZone, hour_retain_since_ms: i64, claim: &'a ClaimRequests<'a>) -> Self {
        Self {
            claim,
            waiting: Vec::new(),
            zone,
            hour_retain_since_ms,
            seen_keys: HashMap::new(),
            day_map: BTreeMap::new(),
            pub_day_map: BTreeMap::new(),
            hour_map: BTreeMap::new(),
            pub_hour_map: BTreeMap::new(),
            latest_rl: HashMap::new(),
            session_owners: HashMap::new(),
            codex_accounts: HashSet::new(),
            pending_event: None,
            events: 0,
            duplicates: 0,
            max_event_ts_ms: None,
        }
    }

    fn push_parsed(&mut self, parsed: ParsedLine) {
        if let Some((sid, acct)) = parsed.session_owner {
            self.session_owners.insert(sid, acct);
        }
        if let Some(acct) = parsed.codex_account {
            self.codex_accounts.insert(acct);
        }
        for obs in parsed.rate_limits {
            let key = (
                obs.account.clone(),
                obs.native.clone().unwrap_or_else(|| "unknown".to_owned()),
            );
            let accept = self
                .latest_rl
                .get(&key)
                .is_none_or(|prev| accepts_rate_limit_observation(prev, &obs));
            if accept {
                self.latest_rl.insert(key, obs);
            }
        }
        if parsed.previous_is_carried_over && self.pending_event.take().is_some() {
            self.duplicates += 1;
        }
        if let Some(ev) = parsed.usage {
            match self.pending_event.as_mut() {
                // Claude repeats a message for each of its blocks. An early one can miss output.
                Some(prev) if ev.dedup_key.is_some() && prev.dedup_key == ev.dedup_key => {
                    self.duplicates += 1;
                    if ev.tokens() > prev.tokens() {
                        *prev = ev;
                    }
                }
                _ => {
                    if let Some(prev) = self.pending_event.replace(ev) {
                        self.fold_event(prev);
                    }
                }
            }
        }
        if let Some(corr) = parsed.speed_correction {
            if let Some(ref key) = corr.dedup_key {
                if let Some(ref mut prev) = self.pending_event {
                    if prev.dedup_key.as_deref() == Some(key.as_str()) {
                        if prev.speed.is_none() {
                            prev.speed = corr.speed;
                        } else if prev.speed != corr.speed {
                            prev.speed = None;
                        }
                    }
                }
            }
        }
    }

    fn fold_event(&mut self, ev: UsageEvent) {
        let key = ev.dedup_key.as_deref().map(dedup_key_fingerprint);
        // Only Claude writes incomplete copies, so its requests wait for the largest one.
        let waits = ev.runtime == RuntimeId::Claude;
        if let Some(key) = key {
            if let Some(at) = self.seen_keys.insert(key, self.waiting.len()) {
                self.duplicates += 1;
                self.seen_keys.insert(key, at);
                if waits && ev.tokens() > self.waiting[at].1.tokens() {
                    self.waiting[at].1 = ev;
                }
                return;
            }
        }
        self.waiting.push((key, ev));
        if !waits && self.waiting.len() >= USAGE_CLAIM_BATCH {
            self.settle();
        }
    }

    fn settle(&mut self) {
        let waiting = std::mem::take(&mut self.waiting);
        let keys: Vec<([u8; 16], u64)> = waiting
            .iter()
            .filter_map(|(key, ev)| Some(((*key)?, if ev.runtime == RuntimeId::Claude { ev.tokens() } else { 0 })))
            .collect();
        let mut ours = (self.claim)(&keys).into_iter();
        for (key, ev) in waiting {
            if key.is_some() && ours.next() == Some(false) {
                self.duplicates += 1;
            } else {
                self.count_event(&ev);
            }
        }
    }

    fn count_event(&mut self, ev: &UsageEvent) {
        self.events += 1;
        if ev.ts <= 0 || ev.ts > MAX_SAFE_TIMESTAMP_MS {
            return;
        }
        self.max_event_ts_ms = Some(self.max_event_ts_ms.map_or(ev.ts, |prev| prev.max(ev.ts)));
        let day = self.zone.day_of(ev.ts);
        let req_tokens = RequestTokens {
            input: ev.input,
            cache_read: ev.cache_read,
            cache_write_5m: ev.cache_write_5m,
            cache_write_1h: ev.cache_write_1h,
            output: ev.output,
            fast: ev.speed == Some(RequestSpeed::Fast),
        };
        let long = is_long_context(&ev.model, &req_tokens);
        let measured = measured_request_cost(&ev.model, &req_tokens, ev.speed, long);
        let cost = measured.cost_usd.unwrap_or(0.0);
        let unpriced = if measured.cost_usd.is_none() { 1 } else { 0 };
        let cw_total = ev.cache_write_5m.saturating_add(ev.cache_write_1h);

        let accum_day = |map: &mut BTreeMap<CompactDayKey, UsageRow>, model_name: String| {
            let key = CompactDayKey {
                day: day.clone(),
                runtime: ev.runtime,
                model: model_name.clone(),
                project: ev.project.clone(),
                account: ev.account.clone(),
            };
            let slot = map.entry(key).or_insert_with(|| UsageRow {
                day: day.clone(),
                runtime: ev.runtime,
                model: model_name,
                project: ev.project.clone(),
                account: ev.account.clone(),
                input: 0,
                cache_read: 0,
                cache_write: 0,
                output: 0,
                reasoning: 0,
                requests: 0,
                cost_usd: 0.0,
                cost_by_type: CostByType::default(),
                fast_extra_usd: None,
                unpriced_requests: 0,
            });
            slot.input = slot.input.saturating_add(ev.input);
            slot.cache_read = slot.cache_read.saturating_add(ev.cache_read);
            slot.cache_write = slot.cache_write.saturating_add(cw_total);
            slot.output = slot.output.saturating_add(ev.output);
            slot.reasoning = slot.reasoning.saturating_add(ev.reasoning);
            slot.requests = slot.requests.saturating_add(1);
            slot.cost_usd += cost;
            slot.cost_by_type.add(measured.by_type);
            if let Some(prem) = measured.fast_extra_usd {
                slot.fast_extra_usd = Some(slot.fast_extra_usd.unwrap_or(0.0) + prem);
            }
            slot.unpriced_requests = slot.unpriced_requests.saturating_add(unpriced);
        };

        accum_day(&mut self.day_map, ev.model.clone());
        if let Some(ref pub_m) = ev.public_model {
            accum_day(&mut self.pub_day_map, pub_m.clone());
        }

        if ev.ts >= self.hour_retain_since_ms {
            let hour = (ev.ts / USAGE_HOUR_MS) * USAGE_HOUR_MS;
            let accum_hour =
                |map: &mut BTreeMap<CompactHourKey, UsageHourRow>, model_name: String| {
                    let key = CompactHourKey {
                        hour,
                        runtime: ev.runtime,
                        model: model_name.clone(),
                        project: ev.project.clone(),
                        thread: ev.thread.clone(),
                        account: ev.account.clone(),
                    };
                    let slot = map.entry(key).or_insert_with(|| UsageHourRow {
                        hour,
                        runtime: ev.runtime,
                        model: model_name,
                        project: ev.project.clone(),
                        thread: ev.thread.clone(),
                        account: ev.account.clone(),
                        input: 0,
                        cache_read: 0,
                        cache_write: 0,
                        output: 0,
                        reasoning: 0,
                        requests: 0,
                        cost_usd: 0.0,
                        cost_by_type: CostByType::default(),
                        fast_extra_usd: None,
                        unpriced_requests: 0,
                    });
                    slot.input = slot.input.saturating_add(ev.input);
                    slot.cache_read = slot.cache_read.saturating_add(ev.cache_read);
                    slot.cache_write = slot.cache_write.saturating_add(cw_total);
                    slot.output = slot.output.saturating_add(ev.output);
                    slot.reasoning = slot.reasoning.saturating_add(ev.reasoning);
                    slot.requests = slot.requests.saturating_add(1);
                    slot.cost_usd += cost;
                    slot.cost_by_type.add(measured.by_type);
                    if let Some(prem) = measured.fast_extra_usd {
                        slot.fast_extra_usd = Some(slot.fast_extra_usd.unwrap_or(0.0) + prem);
                    }
                    slot.unpriced_requests = slot.unpriced_requests.saturating_add(unpriced);
                };

            accum_hour(&mut self.hour_map, ev.model.clone());
            if let Some(ref pub_m) = ev.public_model {
                accum_hour(&mut self.pub_hour_map, pub_m.clone());
            }
        }
    }

    fn finish(mut self) -> CompactFileUsageSummary {
        if let Some(last) = self.pending_event.take() {
            self.fold_event(last);
        }
        self.settle();
        let mut session_owners: Vec<(String, String)> = self.session_owners.into_iter().collect();
        session_owners.sort();
        let mut codex_accounts: Vec<String> = self.codex_accounts.into_iter().collect();
        codex_accounts.sort();
        CompactFileUsageSummary {
            day_rows: self.day_map.into_values().collect(),
            pub_day_rows: self.pub_day_map.into_values().collect(),
            hour_rows: self.hour_map.into_values().collect(),
            pub_hour_rows: self.pub_hour_map.into_values().collect(),
            rate_limits: self.latest_rl.into_values().collect(),
            session_owners,
            codex_accounts,
            events: self.events,
            duplicates: self.duplicates,
            max_event_ts_ms: self.max_event_ts_ms,
        }
    }
}

/// `None` when the file cannot be read now, so that an earlier reading of it stays.
fn stream_fold_single_file_compact(
    runtime: RuntimeId,
    path: &Path,
    zone: DayZone,
    hour_retain_since_ms: i64,
    max_line_bytes: usize,
    claim: &ClaimRequests<'_>,
) -> Option<(CompactFileUsageSummary, u64)> {
    let mut acc = CompactFileUsageAccumulator::new(zone, hour_retain_since_ms, claim);
    if runtime == RuntimeId::Agy {
        let (events, bytes) = scan_agy_conversation_db(path)?;
        for ev in events {
            acc.fold_event(ev);
        }
        return Some((acc.finish(), bytes));
    }

    let mut claude_ctx = ClaudeFileContext::default();
    let mut codex_ctx = CodexFileContext::default();

    let bytes = stream_jsonl_file(path, max_line_bytes, |line| {
        let parsed = match runtime {
            RuntimeId::Claude => parse_claude_line(line, &mut claude_ctx),
            RuntimeId::Codex => parse_codex_line(line, &mut codex_ctx),
            _ => ParsedLine::default(),
        };
        acc.push_parsed(parsed);
    })
    .inspect_err(|err| debug!(runtime = runtime.as_str(), error = %err, "usage log not read"))
    .ok()?;
    Some((acc.finish(), bytes))
}

#[cfg(test)]
fn summarize_parsed_file_compact(
    entry: &CachedFileEntry,
    zone: DayZone,
    hour_retain_since_ms: i64,
) -> CompactFileUsageSummary {
    let mut seen_keys: HashSet<&str> = HashSet::new();
    let mut day_map: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
    let mut pub_day_map: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
    let mut hour_map: BTreeMap<CompactHourKey, UsageHourRow> = BTreeMap::new();
    let mut pub_hour_map: BTreeMap<CompactHourKey, UsageHourRow> = BTreeMap::new();
    let mut event_count = 0usize;
    let mut dup_count = 0usize;

    for ev in &entry.events {
        if let Some(ref key) = ev.dedup_key {
            if !seen_keys.insert(key.as_str()) {
                dup_count += 1;
                continue;
            }
        }
        event_count += 1;
        if ev.ts <= 0 || ev.ts > MAX_SAFE_TIMESTAMP_MS {
            continue;
        }
        let day = zone.day_of(ev.ts);
        let req_tokens = RequestTokens {
            input: ev.input,
            cache_read: ev.cache_read,
            cache_write_5m: ev.cache_write_5m,
            cache_write_1h: ev.cache_write_1h,
            output: ev.output,
            fast: ev.speed == Some(RequestSpeed::Fast),
        };
        let long = is_long_context(&ev.model, &req_tokens);
        let measured = measured_request_cost(&ev.model, &req_tokens, ev.speed, long);
        let cost = measured.cost_usd.unwrap_or(0.0);
        let unpriced = if measured.cost_usd.is_none() { 1 } else { 0 };
        let cw_total = ev.cache_write_5m.saturating_add(ev.cache_write_1h);

        let accum_day = |map: &mut BTreeMap<CompactDayKey, UsageRow>, model_name: String| {
            let key = CompactDayKey {
                day: day.clone(),
                runtime: ev.runtime,
                model: model_name.clone(),
                project: ev.project.clone(),
                account: ev.account.clone(),
            };
            let slot = map.entry(key).or_insert_with(|| UsageRow {
                day: day.clone(),
                runtime: ev.runtime,
                model: model_name,
                project: ev.project.clone(),
                account: ev.account.clone(),
                input: 0,
                cache_read: 0,
                cache_write: 0,
                output: 0,
                reasoning: 0,
                requests: 0,
                cost_usd: 0.0,
                cost_by_type: CostByType::default(),
                fast_extra_usd: None,
                unpriced_requests: 0,
            });
            slot.input = slot.input.saturating_add(ev.input);
            slot.cache_read = slot.cache_read.saturating_add(ev.cache_read);
            slot.cache_write = slot.cache_write.saturating_add(cw_total);
            slot.output = slot.output.saturating_add(ev.output);
            slot.reasoning = slot.reasoning.saturating_add(ev.reasoning);
            slot.requests = slot.requests.saturating_add(1);
            slot.cost_usd += cost;
            slot.cost_by_type.add(measured.by_type);
            if let Some(prem) = measured.fast_extra_usd {
                slot.fast_extra_usd = Some(slot.fast_extra_usd.unwrap_or(0.0) + prem);
            }
            slot.unpriced_requests = slot.unpriced_requests.saturating_add(unpriced);
        };

        accum_day(&mut day_map, ev.model.clone());
        if let Some(ref pub_m) = ev.public_model {
            accum_day(&mut pub_day_map, pub_m.clone());
        }

        if ev.ts >= hour_retain_since_ms {
            let hour = (ev.ts / USAGE_HOUR_MS) * USAGE_HOUR_MS;
            let accum_hour =
                |map: &mut BTreeMap<CompactHourKey, UsageHourRow>, model_name: String| {
                    let key = CompactHourKey {
                        hour,
                        runtime: ev.runtime,
                        model: model_name.clone(),
                        project: ev.project.clone(),
                        thread: ev.thread.clone(),
                        account: ev.account.clone(),
                    };
                    let slot = map.entry(key).or_insert_with(|| UsageHourRow {
                        hour,
                        runtime: ev.runtime,
                        model: model_name,
                        project: ev.project.clone(),
                        thread: ev.thread.clone(),
                        account: ev.account.clone(),
                        input: 0,
                        cache_read: 0,
                        cache_write: 0,
                        output: 0,
                        reasoning: 0,
                        requests: 0,
                        cost_usd: 0.0,
                        cost_by_type: CostByType::default(),
                        fast_extra_usd: None,
                        unpriced_requests: 0,
                    });
                    slot.input = slot.input.saturating_add(ev.input);
                    slot.cache_read = slot.cache_read.saturating_add(ev.cache_read);
                    slot.cache_write = slot.cache_write.saturating_add(cw_total);
                    slot.output = slot.output.saturating_add(ev.output);
                    slot.reasoning = slot.reasoning.saturating_add(ev.reasoning);
                    slot.requests = slot.requests.saturating_add(1);
                    slot.cost_usd += cost;
                    slot.cost_by_type.add(measured.by_type);
                    if let Some(prem) = measured.fast_extra_usd {
                        slot.fast_extra_usd = Some(slot.fast_extra_usd.unwrap_or(0.0) + prem);
                    }
                    slot.unpriced_requests = slot.unpriced_requests.saturating_add(unpriced);
                };

            accum_hour(&mut hour_map, ev.model.clone());
            if let Some(ref pub_m) = ev.public_model {
                accum_hour(&mut pub_hour_map, pub_m.clone());
            }
        }
    }

    // Keep only the freshest rate-limit observation per `(account, native)` within this file.
    let mut latest_rl: HashMap<(String, String), RateLimitObservation> = HashMap::new();
    for obs in &entry.rate_limits {
        let key = (
            obs.account.clone(),
            obs.native.clone().unwrap_or_else(|| "unknown".to_owned()),
        );
        let accept = latest_rl
            .get(&key)
            .is_none_or(|prev| accepts_rate_limit_observation(prev, obs));
        if accept {
            latest_rl.insert(key, obs.clone());
        }
    }

    CompactFileUsageSummary {
        day_rows: day_map.into_values().collect(),
        pub_day_rows: pub_day_map.into_values().collect(),
        hour_rows: hour_map.into_values().collect(),
        pub_hour_rows: pub_hour_map.into_values().collect(),
        rate_limits: latest_rl.into_values().collect(),
        session_owners: entry.session_owners.clone(),
        codex_accounts: entry.codex_accounts.clone(),
        events: event_count,
        duplicates: dup_count,
        max_event_ts_ms: entry.events.iter().map(|e| e.ts).max(),
    }
}

fn merge_usage_row_into(
    map: &mut BTreeMap<CompactDayKey, UsageRow>,
    row: &UsageRow,
    resolved_account: String,
) {
    let key = CompactDayKey {
        day: row.day.clone(),
        runtime: row.runtime,
        model: row.model.clone(),
        project: row.project.clone(),
        account: resolved_account.clone(),
    };
    let slot = map.entry(key).or_insert_with(|| UsageRow {
        day: row.day.clone(),
        runtime: row.runtime,
        model: row.model.clone(),
        project: row.project.clone(),
        account: resolved_account,
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        requests: 0,
        cost_usd: 0.0,
        cost_by_type: CostByType::default(),
        fast_extra_usd: None,
        unpriced_requests: 0,
    });
    slot.input = slot.input.saturating_add(row.input);
    slot.cache_read = slot.cache_read.saturating_add(row.cache_read);
    slot.cache_write = slot.cache_write.saturating_add(row.cache_write);
    slot.output = slot.output.saturating_add(row.output);
    slot.reasoning = slot.reasoning.saturating_add(row.reasoning);
    slot.requests = slot.requests.saturating_add(row.requests);
    slot.cost_usd += row.cost_usd;
    slot.cost_by_type.add(row.cost_by_type);
    if let Some(prem) = row.fast_extra_usd {
        slot.fast_extra_usd = Some(slot.fast_extra_usd.unwrap_or(0.0) + prem);
    }
    slot.unpriced_requests = slot.unpriced_requests.saturating_add(row.unpriced_requests);
}

fn merge_usage_hour_row_into(
    map: &mut BTreeMap<CompactHourKey, UsageHourRow>,
    row: &UsageHourRow,
    resolved_account: String,
) {
    let key = CompactHourKey {
        hour: row.hour,
        runtime: row.runtime,
        model: row.model.clone(),
        project: row.project.clone(),
        thread: row.thread.clone(),
        account: resolved_account.clone(),
    };
    let slot = map.entry(key).or_insert_with(|| UsageHourRow {
        hour: row.hour,
        runtime: row.runtime,
        model: row.model.clone(),
        project: row.project.clone(),
        thread: row.thread.clone(),
        account: resolved_account,
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        requests: 0,
        cost_usd: 0.0,
        cost_by_type: CostByType::default(),
        fast_extra_usd: None,
        unpriced_requests: 0,
    });
    slot.input = slot.input.saturating_add(row.input);
    slot.cache_read = slot.cache_read.saturating_add(row.cache_read);
    slot.cache_write = slot.cache_write.saturating_add(row.cache_write);
    slot.output = slot.output.saturating_add(row.output);
    slot.reasoning = slot.reasoning.saturating_add(row.reasoning);
    slot.requests = slot.requests.saturating_add(row.requests);
    slot.cost_usd += row.cost_usd;
    slot.cost_by_type.add(row.cost_by_type);
    if let Some(prem) = row.fast_extra_usd {
        slot.fast_extra_usd = Some(slot.fast_extra_usd.unwrap_or(0.0) + prem);
    }
    slot.unpriced_requests = slot.unpriced_requests.saturating_add(row.unpriced_requests);
}

/// Persistent SQLite-cached, bounded-batch, 4-worker parallel secret-independent local usage scan.
///
/// Scans Claude `*.jsonl`, Codex `*.jsonl` + `*.jsonl.zst`, and Antigravity conversation DBs
/// without ever requiring or baking in an account key secret; callers project per-session
/// `UsageSummary` records via `project_usage_summary_for_secret`.
pub fn scan_v1_local_usage_cached(
    roots: &UsageScanRoots,
    recorded_turns: &[RecordedTurnUsage],
    now_ms: i64,
    zone: DayZone,
    disabled_runtimes: &[RuntimeId],
    cache_store: &UsageStore,
) -> CachedLocalUsageScan {
    scan_v1_local_usage_cached_with_host_id(
        roots,
        recorded_turns,
        now_ms,
        zone,
        disabled_runtimes,
        cache_store,
        None,
    )
}

pub fn scan_v1_local_usage_cached_with_host_id(
    roots: &UsageScanRoots,
    recorded_turns: &[RecordedTurnUsage],
    now_ms: i64,
    zone: DayZone,
    disabled_runtimes: &[RuntimeId],
    cache_store: &UsageStore,
    host_id_override: Option<&str>,
) -> CachedLocalUsageScan {
    let enabled: Vec<RuntimeId> = RuntimeId::ALL
        .into_iter()
        .filter(|rt| !disabled_runtimes.contains(rt))
        .collect();
    let runtime_enabled = |rt: RuntimeId| enabled.contains(&rt);

    let mut ordered_paths: Vec<(RuntimeId, PathBuf)> = Vec::new();
    if runtime_enabled(RuntimeId::Claude) {
        let mut claude_paths = Vec::new();
        for root in &roots.claude_projects {
            collect_jsonl_files(root, false, &mut claude_paths);
        }
        claude_paths.sort_by(|a, b| {
            a.components()
                .count()
                .cmp(&b.components().count())
                .then_with(|| a.cmp(b))
        });
        for p in claude_paths {
            ordered_paths.push((RuntimeId::Claude, p));
        }
    }
    if runtime_enabled(RuntimeId::Codex) {
        let mut codex_paths = Vec::new();
        for root in &roots.codex_sessions {
            collect_jsonl_files(root, true, &mut codex_paths);
        }
        codex_paths.sort_by(|a, b| {
            a.components()
                .count()
                .cmp(&b.components().count())
                .then_with(|| a.cmp(b))
        });
        // If both a live `.jsonl` and an archived `.jsonl.zst` exist with the exact same rollout
        // stem, keep the live `.jsonl` and skip the duplicate archive.
        let live_stems: HashSet<String> = codex_paths
            .iter()
            .filter(|p| !is_zst_path(p))
            .filter_map(|p| codex_rollout_stem(p))
            .collect();
        for p in codex_paths {
            if is_zst_path(&p) {
                if let Some(stem) = codex_rollout_stem(&p) {
                    if live_stems.contains(&stem) {
                        continue;
                    }
                }
            }
            ordered_paths.push((RuntimeId::Codex, p));
        }
    }
    if runtime_enabled(RuntimeId::Agy) {
        let mut agy_paths = Vec::new();
        for root in &roots.agy_conversations {
            collect_agy_db_files(root, &mut agy_paths);
        }
        agy_paths.sort();
        agy_paths.dedup();
        for p in agy_paths {
            ordered_paths.push((RuntimeId::Agy, p));
        }
    }

    let zone_key = day_zone_cache_key(zone);
    let mut cached_meta = cache_store.load_usage_file_cache_meta().unwrap_or_default();

    let now_ns = now_epoch_ns();
    let mut stats = UsageScanStats::default();
    for (rt, rt_roots) in [(RuntimeId::Claude, &roots.claude_projects), (RuntimeId::Codex, &roots.codex_sessions)] {
        if runtime_enabled(rt) && rt_roots.iter().any(|root| is_unreadable_root(root)) {
            stats.unreadable_roots += 1;
        }
    }
    let mut active_path_strs: HashSet<String> = HashSet::new();
    let mut uncached: Vec<(RuntimeId, PathBuf, String, i128, u64)> = Vec::new();
    let mut active_files: HashMap<i64, (RuntimeId, PathBuf, String, i128, u64)> = HashMap::new();

    let mut active_files_hash: u64 = 0xcbf29ce484222325;
    let fnv_mix = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= u64::from(b);
            *h = h.wrapping_mul(0x100000001b3);
        }
    };

    for (runtime, path) in &ordered_paths {
        let Some((cutoff_mtime_ns, stamp_mtime_ns, stamp_size)) =
            usage_source_file_stamp(*runtime, path)
        else {
            continue;
        };
        if is_file_older_than_cutoff(cutoff_mtime_ns, now_ns) {
            continue;
        }
        let path_str = path.to_string_lossy().into_owned();
        let mtime_i64 = stamp_mtime_ns.clamp(i64::MIN as i128, i64::MAX as i128) as i64;
        fnv_mix(&mut active_files_hash, path_str.as_bytes());
        fnv_mix(&mut active_files_hash, &mtime_i64.to_le_bytes());
        fnv_mix(&mut active_files_hash, &stamp_size.to_le_bytes());
        active_path_strs.insert(path_str.clone());
        active_files.insert(
            usage_file_id(&path_str),
            (*runtime, path.clone(), path_str.clone(), stamp_mtime_ns, stamp_size),
        );
        stats.files += 1;

        let hit = cached_meta
            .get(&path_str)
            .is_some_and(|(zk, cm, cs)| *zk == zone_key && *cm == mtime_i64 && *cs == stamp_size);
        if hit {
            stats.cached_files += 1;
        } else {
            stats.parsed_files += 1;
            uncached.push((*runtime, path.clone(), path_str, stamp_mtime_ns, stamp_size));
        }
    }

    // Such a log may only have moved, and nothing says which requests its old numbers hold.
    let unclaimed: Vec<String> = cached_meta
        .iter()
        .filter(|(path, (zone, _, _))| !active_path_strs.contains(*path) && !usage_cache_has_claims(zone))
        .map(|(path, _)| path.clone())
        .collect();
    let _ = cache_store.remove_usage_file_cache(&unclaimed);
    cached_meta.retain(|path, _| !unclaimed.contains(path));

    let known_files: HashMap<i64, Option<String>> = cached_meta
        .keys()
        .map(|path| (usage_file_id(path), None))
        .chain(active_files.iter().map(|(id, file)| (*id, Some(file.2.clone()))))
        .collect();
    // Files that lost a request to a larger copy. They are read again without it.
    let robbed: Mutex<HashSet<i64>> = Mutex::new(HashSet::new());

    // Retain hourly buckets for any events within 72 hours of `now_ms` so cached recent files
    // always cover the 24-hour hourly view while old archives remain tiny (~200 bytes JSON).
    let hour_retain_since_ms = now_ms.saturating_sub(72 * USAGE_HOUR_MS);

    // Parse uncached files in bounded parallel batches of 64 across up to 4 worker threads,
    // persisting compact per-file summaries to SQLite and immediately dropping raw UsageEvents!
    let mut queue = uncached.clone();
    while !queue.is_empty() {
        for chunk in queue.chunks(USAGE_SCAN_BATCH_SIZE) {
            let workers = chunk.len().min(USAGE_SCAN_WORKERS).max(1);
            let cursor = AtomicUsize::new(0);
            let batch_results: Vec<Vec<(String, RuntimeId, i64, u64, String, u64)>> =
                std::thread::scope(|scope| {
                    let mut handles = Vec::with_capacity(workers);
                    for _ in 0..workers {
                        handles.push(scope.spawn(|| {
                            let mut local = Vec::new();
                            loop {
                                let idx = cursor.fetch_add(1, Ordering::Relaxed);
                                if idx >= chunk.len() {
                                    break;
                                }
                                let (runtime, ref path, ref path_str, mtime_ns, size) = chunk[idx];
                                let claim = |requests: &[([u8; 16], u64)]| {
                                    if runtime == RuntimeId::Agy || requests.is_empty() {
                                        return Vec::new();
                                    }
                                    let (ours, losers) = cache_store
                                        .claim_usage_requests(usage_file_id(path_str), requests, &known_files)
                                        .unwrap_or_default();
                                    robbed.lock().unwrap().extend(losers);
                                    ours
                                };
                                let Some((compact, bytes)) = stream_fold_single_file_compact(
                                    runtime,
                                    path,
                                    zone,
                                    hour_retain_since_ms,
                                    MAX_USAGE_LINE_BYTES,
                                    &claim,
                                ) else {
                                    continue;
                                };
                                if let Ok(summary_json) = serde_json::to_string(&compact) {
                                    let mtime_i64 =
                                        mtime_ns.clamp(i64::MIN as i128, i64::MAX as i128) as i64;
                                    local.push((
                                        path_str.clone(),
                                        runtime,
                                        mtime_i64,
                                        size,
                                        summary_json,
                                        bytes,
                                    ));
                                }
                            }
                            local
                        }));
                    }
                    handles
                        .into_iter()
                        .map(|h| h.join().unwrap_or_default())
                        .collect()
                });

            let mut db_rows: Vec<(String, RuntimeId, i64, u64, &str, String)> = Vec::new();
            for worker_out in batch_results {
                for (path_str, runtime, mtime_i64, size, summary_json, bytes) in worker_out {
                    stats.bytes_read += bytes;
                    let is_robbed = robbed.lock().unwrap().contains(&usage_file_id(&path_str));
                    let mtime_i64 = if is_robbed { USAGE_CACHE_READ_AGAIN } else { mtime_i64 };
                    db_rows.push((path_str, runtime, mtime_i64, size, &zone_key, summary_json));
                }
            }
            let _ = cache_store.upsert_usage_file_cache_batch(&db_rows);
        }
        // This ends: a request only ever moves to a larger copy.
        queue = std::mem::take(&mut *robbed.lock().unwrap())
            .into_iter()
            .filter_map(|id| active_files.get(&id).cloned())
            .collect();
    }

    let through = zone.day_of(now_ms);
    let from = shift_usage_day(&through, 1 - USAGE_DAYS).unwrap_or_else(|| through.clone());
    let extended_from =
        shift_usage_day(&through, 1 - USAGE_EXTENDED_DAYS).unwrap_or_else(|| from.clone());
    let calendar_from = shift_usage_day(&through, 1 - USAGE_CALENDAR_DAYS)
        .unwrap_or_else(|| extended_from.clone());
    let hour_through = (now_ms / USAGE_HOUR_MS) * USAGE_HOUR_MS;
    let hour_from = hour_through - (USAGE_HOURS - 1) * USAGE_HOUR_MS;

    #[derive(Clone, PartialEq, Eq)]
    struct WarmAggKey {
        store_id: u64,
        store_gen: u64,
        zone_key: String,
        through: String,
        hour_through: i64,
        enabled_mask: u8,
        active_files_hash: u64,
        active_file_count: usize,
    }
    #[derive(Clone)]
    struct WarmAggValue {
        events: usize,
        duplicates: usize,
        latest_limits: HashMap<(String, String), RateLimitObservation>,
        covered_agy_sessions: HashMap<String, i64>,
        recent_days: BTreeMap<CompactDayKey, UsageRow>,
        calendar_days: BTreeMap<CompactDayKey, UsageRow>,
        recent_hours: BTreeMap<CompactHourKey, UsageHourRow>,
        pub_days: BTreeMap<CompactDayKey, UsageRow>,
        pub_hours: BTreeMap<CompactHourKey, UsageHourRow>,
    }
    static WARM_USAGE_AGG_CACHE: OnceLock<Mutex<Vec<(WarmAggKey, WarmAggValue)>>> = OnceLock::new();

    let enabled_mask: u8 = enabled.iter().fold(0u8, |acc, rt| {
        acc | match rt {
            RuntimeId::Claude => 1,
            RuntimeId::Codex => 2,
            RuntimeId::Agy => 4,
            RuntimeId::Grok => 8,
            RuntimeId::Dsh => 16,
            RuntimeId::Devin => 32,
        }
    });

    let (store_id, pre_gen) = cache_store.usage_file_cache_version();
    let warm_key = WarmAggKey {
        store_id,
        store_gen: pre_gen,
        zone_key: zone_key.clone(),
        through: through.clone(),
        hour_through,
        enabled_mask,
        active_files_hash,
        active_file_count: active_path_strs.len(),
    };

    let warm_hit = if uncached.is_empty() {
        WARM_USAGE_AGG_CACHE
            .get_or_init(|| Mutex::new(Vec::new()))
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| k == &warm_key)
            .map(|(_, v)| v.clone())
    } else {
        None
    };

    let (
        latest_limits,
        covered_agy_sessions,
        mut recent_days,
        mut calendar_days,
        mut recent_hours,
        mut pub_days,
        mut pub_hours,
    ) = if let Some(hit) = warm_hit {
        stats.events += hit.events;
        stats.duplicates += hit.duplicates;
        (
            hit.latest_limits,
            hit.covered_agy_sessions,
            hit.recent_days,
            hit.calendar_days,
            hit.recent_hours,
            hit.pub_days,
            hit.pub_hours,
        )
    } else {
        // Agents delete old logs, but what was used stays used.
        let is_past = |(path, (_, mtime_ns, _)): &(&String, &(String, i64, u64))| {
            let is_agy = path.ends_with(".db");
            !active_path_strs.contains(*path) && if is_agy { runtime_enabled(RuntimeId::Agy) } else { is_file_older_than_cutoff(i128::from(*mtime_ns), now_ns) }
        };
        let past: Vec<String> = cached_meta.iter().filter(is_past).map(|(path, _)| path.clone()).collect();
        let _ = cache_store.remove_usage_file_cache(&past);
        let (gen_store_id, gen_before) = cache_store.usage_file_cache_version();

        // Single streaming pass over SQLite cache: gather session owners, verified Codex accounts,
        // rate limits, AND pre-aggregate compact day/hour rows by raw account (addition is
        // associative & commutative, so resolving accounts across the tiny pre-aggregated maps
        // afterwards is 100% identical while cutting SQLite reads & JSON parses in HALF!).
        let mut session_owners: HashMap<String, String> = HashMap::new();
        let mut codex_accounts: HashSet<String> = HashSet::new();
        let mut latest_limits: HashMap<(String, String), RateLimitObservation> = HashMap::new();
        let mut covered_agy_sessions: HashMap<String, i64> = HashMap::new();
        let mut raw_recent_days: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
        let mut raw_calendar_days: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
        let mut raw_recent_hours: BTreeMap<CompactHourKey, UsageHourRow> = BTreeMap::new();
        let mut raw_pub_days: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
        let mut raw_pub_hours: BTreeMap<CompactHourKey, UsageHourRow> = BTreeMap::new();
        let mut agg_events: usize = 0;
        let mut agg_duplicates: usize = 0;

        let _ = cache_store.for_each_usage_file_cache(|path, row_zone, rt, summary_json| {
            // A deleted log cannot be read again for another time zone or newer prices.
            if !runtime_enabled(rt) || (row_zone != zone_key && active_path_strs.contains(path)) {
                return;
            }
            let Ok(compact) = serde_json::from_str::<CompactFileUsageSummary>(summary_json) else {
                return;
            };
            agg_events += compact.events;
            agg_duplicates += compact.duplicates;
            for (sid, acct) in compact.session_owners {
                session_owners.insert(sid, acct);
            }
            for acct in compact.codex_accounts {
                codex_accounts.insert(acct);
            }
            for obs in compact.rate_limits {
                let key = (
                    obs.account.clone(),
                    obs.native.clone().unwrap_or_else(|| "unknown".to_owned()),
                );
                let accept = latest_limits
                    .get(&key)
                    .is_none_or(|prev| accepts_rate_limit_observation(prev, &obs));
                if accept {
                    latest_limits.insert(key, obs);
                }
            }
            if rt == RuntimeId::Agy {
                if let (Some(stem), Some(max_ts)) = (
                    Path::new(path)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .filter(|s| !s.is_empty()),
                    compact.max_event_ts_ms,
                ) {
                    covered_agy_sessions
                        .entry(stem.to_owned())
                        .and_modify(|prev| *prev = (*prev).max(max_ts))
                        .or_insert(max_ts);
                }
            }
            for row in &compact.day_rows {
                if row.day < calendar_from || row.day > through {
                    continue;
                }
                if row.day >= extended_from {
                    merge_usage_row_into(&mut raw_recent_days, row, row.account.clone());
                } else {
                    merge_usage_row_into(&mut raw_calendar_days, row, row.account.clone());
                }
            }
            for row in &compact.pub_day_rows {
                if row.day < extended_from || row.day > through {
                    continue;
                }
                merge_usage_row_into(&mut raw_pub_days, row, row.account.clone());
            }
            for row in &compact.hour_rows {
                if row.hour < hour_from || row.hour > hour_through {
                    continue;
                }
                merge_usage_hour_row_into(&mut raw_recent_hours, row, row.account.clone());
            }
            for row in &compact.pub_hour_rows {
                if row.hour < hour_from || row.hour > hour_through {
                    continue;
                }
                merge_usage_hour_row_into(&mut raw_pub_hours, row, row.account.clone());
            }
        });

        let resolve_account = |rt: RuntimeId, raw_acct: &str| -> String {
            if rt == RuntimeId::Claude {
                if let Some(sid) = raw_acct.strip_prefix("?session:") {
                    return session_owners
                        .get(sid)
                        .cloned()
                        .unwrap_or_else(|| "unknown".to_owned());
                }
            } else if rt == RuntimeId::Codex && !codex_accounts.contains(raw_acct) {
                return "unknown".to_owned();
            }
            raw_acct.to_owned()
        };

        let mut recent_days: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
        let mut calendar_days: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
        let mut recent_hours: BTreeMap<CompactHourKey, UsageHourRow> = BTreeMap::new();
        let mut pub_days: BTreeMap<CompactDayKey, UsageRow> = BTreeMap::new();
        let mut pub_hours: BTreeMap<CompactHourKey, UsageHourRow> = BTreeMap::new();

        for row in raw_recent_days.values() {
            let acct = resolve_account(row.runtime, &row.account);
            merge_usage_row_into(&mut recent_days, row, acct);
        }
        for row in raw_calendar_days.values() {
            let acct = resolve_account(row.runtime, &row.account);
            merge_usage_row_into(&mut calendar_days, row, acct);
        }
        for row in raw_pub_days.values() {
            let acct = resolve_account(row.runtime, &row.account);
            merge_usage_row_into(&mut pub_days, row, acct);
        }
        for row in raw_recent_hours.values() {
            let acct = resolve_account(row.runtime, &row.account);
            merge_usage_hour_row_into(&mut recent_hours, row, acct);
        }
        for row in raw_pub_hours.values() {
            let acct = resolve_account(row.runtime, &row.account);
            merge_usage_hour_row_into(&mut pub_hours, row, acct);
        }

        stats.events += agg_events;
        stats.duplicates += agg_duplicates;

        let (post_id, post_gen) = cache_store.usage_file_cache_version();
        // Only populate warm cache if no concurrent mutation invalidated our snapshot mid-read.
        if post_id == gen_store_id && post_gen == gen_before {
            let store_key = WarmAggKey {
                store_id: post_id,
                store_gen: post_gen,
                zone_key: zone_key.clone(),
                through: through.clone(),
                hour_through,
                enabled_mask,
                active_files_hash,
                active_file_count: active_path_strs.len(),
            };
            let store_val = WarmAggValue {
                events: agg_events,
                duplicates: agg_duplicates,
                latest_limits: latest_limits.clone(),
                covered_agy_sessions: covered_agy_sessions.clone(),
                recent_days: recent_days.clone(),
                calendar_days: calendar_days.clone(),
                recent_hours: recent_hours.clone(),
                pub_days: pub_days.clone(),
                pub_hours: pub_hours.clone(),
            };
            let mut cache = WARM_USAGE_AGG_CACHE
                .get_or_init(|| Mutex::new(Vec::new()))
                .lock()
                .unwrap();
            cache.retain(|(k, _)| k.store_id != post_id);
            if cache.len() >= 4 {
                cache.remove(0);
            }
            cache.push((store_key, store_val));
        }

        (
            latest_limits,
            covered_agy_sessions,
            recent_days,
            calendar_days,
            recent_hours,
            pub_days,
            pub_hours,
        )
    };

    // Fold official ACP / live recorded turns that are NOT already covered by scanned Antigravity DBs.
    let visible_turns: Vec<RecordedTurnUsage> = recorded_turns
        .iter()
        .filter(|t| !disabled_runtimes.contains(&t.runtime))
        .cloned()
        .collect();
    let uncovered_turns = filter_uncovered_recorded_turns(&visible_turns, &covered_agy_sessions);
    if !uncovered_turns.is_empty() {
        let turns_hist = build_local_usage_history(&[], &uncovered_turns, now_ms, zone);
        for row in &turns_hist.rows {
            merge_usage_row_into(&mut recent_days, row, row.account.clone());
        }
        if let Some(cal) = &turns_hist.calendar {
            for row in &cal.rows {
                merge_usage_row_into(&mut calendar_days, row, row.account.clone());
            }
        }
        if let Some(pm) = &turns_hist.public_models {
            for row in &pm.days {
                merge_usage_row_into(&mut pub_days, row, row.account.clone());
            }
            for row in &pm.hours {
                merge_usage_hour_row_into(&mut pub_hours, row, row.account.clone());
            }
        }
        if let Some(ext) = &turns_hist.extended {
            for row in &ext.rows {
                merge_usage_hour_row_into(&mut recent_hours, row, row.account.clone());
            }
        }
    }

    let local_history = LocalUsageHistory {
        at: now_ms,
        from,
        through,
        rows: recent_days.into_values().collect(),
        calendar: Some(LocalUsageCalendar {
            from: calendar_from,
            rows: calendar_days.into_values().collect(),
        }),
        public_models: Some(LocalUsagePublicModels {
            days: pub_days.into_values().collect(),
            hours: pub_hours.into_values().collect(),
        }),
        extended: Some(LocalUsageExtended {
            from: extended_from,
            hour_from,
            hour_through,
            rows: recent_hours.into_values().collect(),
            hours_incomplete: None,
        }),
    };

    let log_rate_limits: Vec<RateLimitObservation> = latest_limits.into_values().collect();
    let agy_turns: Vec<RecordedTurnUsage> = visible_turns
        .iter()
        .filter(|t| t.runtime.speaks_acp())
        .cloned()
        .collect();
    let runtime_turn_usage = build_runtime_turn_usage(&agy_turns, zone);
    let source_keys = compute_runtime_log_source_keys(roots, &enabled, host_id_override);

    CachedLocalUsageScan {
        stats,
        local_history,
        log_rate_limits,
        runtime_turn_usage,
        source_keys,
        scanned_at_ms: now_ms,
    }
}

/// Persistent SQLite-cached, bounded-batch, 4-worker parallel V1 usage history scanner.
///
/// Scans Claude `*.jsonl` and Codex `*.jsonl` + `*.jsonl.zst` archives (skipping files older than
/// 380 days), caches compact per-file aggregates in `cache_store` (`usage_file_cache`), never holds
/// raw `Vec<UsageEvent>` across batches in RAM, and merges fresh live `Probe` rate limits so
/// `inventory.usage.accounts` matches `inventory.runtimes[].limits`.
pub fn scan_v1_usage_history_cached(
    input: &V1UsageScanInput<'_>,
    cache_store: &UsageStore,
) -> V1UsageScanOutput {
    let cached = scan_v1_local_usage_cached(
        input.roots,
        input.recorded_turns,
        input.now_ms,
        input.zone,
        input.disabled_runtimes,
        cache_store,
    );

    let mut book = RateLimitBook::new();
    for obs in &cached.log_rate_limits {
        book.observe(obs);
    }
    for state in input.live_rate_limits {
        let resolved_account = if is_local_account_id(&state.account) {
            Some(state.account.clone())
        } else {
            resolve_fallback_account_id(state.runtime, input.active_accounts)
        };
        let Some(acct) = resolved_account else {
            continue;
        };
        book.observe(&RateLimitObservation {
            account: acct,
            runtime: state.runtime,
            native: Some(state.native.clone()),
            status: state.status,
            utilization: state.utilization,
            reset_at: state.reset_at,
            window_minutes: state.window_minutes,
            source: state.source,
            at: state.at,
        });
    }
    let merged_limits = book.list(input.now_ms);

    let mut summary = summarize_usage(
        Some(&cached.local_history),
        input.active_accounts,
        &merged_limits,
        input.now_ms,
        input.account_key_secret,
        input.fold_history_accounts,
        input.disabled_runtimes,
    );
    if is_valid_account_key_secret(input.account_key_secret) {
        for (&rt, physical_key) in &cached.source_keys {
            if !input.disabled_runtimes.contains(&rt) {
                summary.sources.insert(
                    rt,
                    runtime_usage_log_source_id(input.account_key_secret, rt, physical_key),
                );
            }
        }
    }
    let inventory_usage = usage_for_discovery(summary);

    V1UsageScanOutput {
        stats: cached.stats,
        local_history: cached.local_history,
        inventory_usage,
        runtime_turn_usage: cached.runtime_turn_usage,
        log_rate_limits: cached.log_rate_limits,
    }
}

/// Decodes the active Codex `acct_*` identifier from `~/.codex/auth.json` JWT claims
/// (`https://api.openai.com/auth` -> `chatgpt_user_id` + `chatgpt_account_id`).
///
/// Read-only; NEVER logs or returns raw tokens.
pub fn parse_codex_account_from_auth_json(raw: &[u8]) -> Option<String> {
    let root: Value = serde_json::from_slice(raw).ok()?;
    let tokens = root.get("tokens").and_then(Value::as_object)?;
    let fallback_workspace = tokens
        .get("account_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    for token_key in ["id_token", "access_token"] {
        let Some(jwt) = tokens.get(token_key).and_then(Value::as_str) else {
            continue;
        };
        let mut parts = jwt.split('.');
        let _header = parts.next()?;
        let payload_b64 = parts.next()?.trim_end_matches('=');
        let Ok(payload_bytes) = URL_SAFE_NO_PAD.decode(payload_b64) else {
            continue;
        };
        let Ok(payload) = serde_json::from_slice::<Value>(&payload_bytes) else {
            continue;
        };
        let auth_claim = payload
            .get("https://api.openai.com/auth")
            .and_then(Value::as_object);
        let user_id = auth_claim
            .and_then(|a| {
                a.get("chatgpt_user_id")
                    .or_else(|| a.get("user_id"))
                    .and_then(Value::as_str)
            })
            .filter(|s| !s.is_empty());
        let workspace_id = auth_claim
            .and_then(|a| a.get("chatgpt_account_id").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .or(fallback_workspace);
        if let (Some(u), Some(w)) = (user_id, workspace_id) {
            return Some(account_id(RuntimeId::Codex, &codex_account_key(u, w)));
        }
    }
    None
}

// Do not log or serialize identity metadata. Only the UUID-derived account id
// belongs in the quota cache. The email is a local consistency check, not an id.
#[derive(PartialEq, Eq)]
struct ClaudeIdentity {
    id: String,
    email: Option<String>,
}

pub(crate) fn claude_metadata_path(home: &Path) -> PathBuf {
    env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.to_owned())
        .join(".claude.json")
}

/// The claude.ai account that Claude Code recorded for itself.
pub(crate) fn claude_account_on_disk(path: &Path) -> Option<String> {
    read_claude_identity(path).map(|identity| identity.id)
}

fn read_claude_identity(path: &Path) -> Option<ClaudeIdentity> {
    const LIMIT: u64 = 2 * 1024 * 1024;
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path).ok()?.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT {
        return None;
    }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let account = value.get("oauthAccount")?;
    let uuid = account.get("accountUuid")?.as_str()?.trim();
    if uuid.is_empty() {
        return None;
    }
    Some(ClaudeIdentity {
        id: account_id(RuntimeId::Claude, &claude_account_key(uuid)),
        email: account.get("emailAddress").and_then(Value::as_str)
            .map(str::trim).filter(|v| !v.is_empty()).map(str::to_ascii_lowercase),
    })
}

/// Reads active local Claude & Codex account IDs from their documented local config files
/// (read-only, bounded size, NEVER logs tokens, NEVER reads Antigravity credential files).
pub fn read_local_active_accounts_from_disk() -> HashMap<RuntimeId, String> {
    read_local_active_accounts_from_disk_filtered(None)
}

pub fn read_local_active_accounts_from_disk_filtered(
    allowed: Option<&[RuntimeId]>,
) -> HashMap<RuntimeId, String> {
    let mut out = HashMap::new();
    let home = user_home();
    let permits = |rt: RuntimeId| allowed.map_or(true, |list| list.contains(&rt));

    // 1. Codex: `$CODEX_HOME/auth.json` or `~/.codex/auth.json`
    if permits(RuntimeId::Codex) {
        let codex_home = env::var("CODEX_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"));
        let codex_auth = codex_home.join("auth.json");
        if let Ok(meta) = fs::metadata(&codex_auth) {
            if meta.is_file() && meta.len() <= 256 * 1024 {
                if let Ok(bytes) = fs::read(&codex_auth) {
                    if let Some(acct) = parse_codex_account_from_auth_json(&bytes) {
                        out.insert(RuntimeId::Codex, acct);
                    }
                }
            }
        }
    }

    if permits(RuntimeId::Claude) {
        if let Some(local) = read_claude_identity(&claude_metadata_path(&home)) {
            out.insert(RuntimeId::Claude, local.id);
        }
    }

    out
}

/// Converts cached live `RuntimeLimitSummary` entries from `UsageStore` into `RateLimitState`s
/// with `source: RateLimitSource::Probe` and canonical native window keys matching session logs.
pub fn runtime_limits_to_rate_limit_states(
    runtime: RuntimeId,
    account: &str,
    limits: &[RuntimeLimitSummary],
    fallback_at_ms: i64,
) -> Vec<RateLimitState> {
    let mut out = Vec::with_capacity(limits.len());
    for lim in limits {
        let utilization = lim
            .remaining
            .filter(|r| r.is_finite())
            .map(|r| (1.0 - r).clamp(0.0, 1.0));
        if utilization.is_none() && !lim.limited {
            continue;
        }
        let (native, window_minutes) = match (runtime, lim.window) {
            (RuntimeId::Codex, LimitWindowKind::FiveHour) => ("codex:primary", Some(300)),
            (RuntimeId::Codex, LimitWindowKind::Weekly) => ("codex:secondary", Some(10_080)),
            (RuntimeId::Codex, LimitWindowKind::Primary) => ("codex:primary", None),
            (RuntimeId::Codex, LimitWindowKind::Secondary) => ("codex:secondary", None),
            (RuntimeId::Codex, LimitWindowKind::Unknown) => ("codex:unknown", None),
            (RuntimeId::Claude, LimitWindowKind::FiveHour) => ("five_hour", Some(300)),
            (RuntimeId::Claude, LimitWindowKind::Weekly) => ("seven_day", Some(10_080)),
            (RuntimeId::Claude, LimitWindowKind::Primary) => ("five_hour", None),
            (RuntimeId::Claude, LimitWindowKind::Secondary) => ("seven_day", None),
            (RuntimeId::Claude, LimitWindowKind::Unknown) => ("unknown", None),
            (RuntimeId::Agy, LimitWindowKind::FiveHour) => ("5h", Some(300)),
            (RuntimeId::Agy, LimitWindowKind::Weekly) => ("weekly", Some(10_080)),
            _ => ("unknown", None),
        };
        let status = if lim.limited || utilization.is_some_and(|u| u >= 1.0) {
            RateLimitStatus::Rejected
        } else if utilization.is_some_and(|u| u >= 0.85) {
            RateLimitStatus::AllowedWarning
        } else {
            RateLimitStatus::Allowed
        };
        let at = lim
            .observed_at
            .filter(|&t| t > 0 && t <= MAX_SAFE_TIMESTAMP_MS)
            .unwrap_or(fallback_at_ms);
        out.push(RateLimitState {
            account: account.to_owned(),
            runtime,
            window: lim.window,
            native: native.to_owned(),
            status,
            utilization,
            reset_at: lim.reset_at,
            window_minutes,
            limited: lim.limited,
            source: RateLimitSource::Probe,
            at,
        });
    }
    out
}

/// Fast in-place sync of freshly probed `RuntimeLimitSummary` windows onto a cached `UsageSummary`
/// so `inventory.usage.accounts[].windows` always matches `inventory.runtimes[].limits`.
pub fn overlay_live_limits_on_usage_summary(
    summary: &mut UsageSummary,
    runtime: RuntimeId,
    active_account_id: Option<&str>,
    limits: &[RuntimeLimitSummary],
    account_key_secret: &[u8],
    now_ms: i64,
) {
    if !is_quota_runtime(runtime)
        || limits.is_empty()
        || !is_valid_account_key_secret(account_key_secret)
    {
        return;
    }
    let fresh_windows: Vec<UsageSummaryAccountWindow> = limits
        .iter()
        .filter(|lim| {
            let obs_at = lim.observed_at.unwrap_or(now_ms);
            obs_at > 0
                && obs_at <= now_ms + USAGE_CLOCK_SKEW_MS
                && runtime_limit_is_current(lim.reset_at, Some(obs_at), now_ms)
                && (lim.remaining.is_some() || lim.limited)
        })
        .map(|lim| UsageSummaryAccountWindow {
            window: lim.window,
            remaining: lim.remaining.map(|r| r.clamp(0.0, 1.0)),
            reset_at: lim.reset_at,
            observed_at: lim.observed_at.unwrap_or(now_ms),
            limited: lim.limited,
        })
        .collect();
    if fresh_windows.is_empty() {
        return;
    }

    let Some(alias) = active_account_id
        .filter(|id| is_local_account_id(id))
        .map(|id| runtime_quota_account_alias(account_key_secret, runtime, id))
    else {
        return;
    };

    let target_idx = summary
        .accounts
        .iter()
        .position(|a| a.runtime == runtime && a.id == alias);

    let idx = match target_idx {
        Some(idx) => idx,
        None => {
            summary.accounts.push(UsageSummaryAccount {
                runtime,
                id: alias,
                windows: Vec::new(),
            });
            summary.accounts.len() - 1
        }
    };

    {
        let acct = &mut summary.accounts[idx];
        for live in &fresh_windows {
            if let Some(existing) = acct.windows.iter_mut().find(|w| w.window == live.window) {
                if live.observed_at >= existing.observed_at {
                    *existing = live.clone();
                }
            } else {
                acct.windows.push(live.clone());
            }
        }
        acct.windows.sort_by_key(|w| {
            LIMIT_WINDOW_ORDER
                .iter()
                .position(|k| *k == w.window)
                .unwrap_or(LIMIT_WINDOW_ORDER.len())
        });
    }
    // Keep the actively live-probed account first among its runtime's entries so popovers
    // and summary readers never pick a stale historical log account ahead of it.
    if let Some(first_for_rt) = summary.accounts.iter().position(|a| a.runtime == runtime) {
        if first_for_rt != idx {
            let entry = summary.accounts.remove(idx);
            summary.accounts.insert(first_for_rt, entry);
        }
    }
}

// ---------------------------------------------------------------------------
// 9. Custom HTTP Usage Sources (`UsageSourceStore` in `<bosun_home>/usage-sources.json`)
// ---------------------------------------------------------------------------

/// Wire-compatible `UsageSourceReport` accepted by `readMachineSettings` in
/// `packages/protocol/src/machine-settings.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSourceReport {
    pub id: String,
    pub runtime: String,
    pub host: String,
    pub values: BTreeMap<String, f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddUsageSourceInput {
    pub url: String,
    pub runtime: String,
    #[serde(default)]
    pub header: Option<String>,
    #[serde(default)]
    pub key: String,
    pub fields: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UsageSourceAction {
    Refresh { source_id: String, expires_at: i64 },
    Remove { source_id: String, expires_at: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredUsageSource {
    id: String,
    runtime: String,
    url: String,
    host: String,
    header: String,
    key: String,
    fields: BTreeMap<String, String>,
    private_url: bool,
    generation: String,
    next_refresh_at: i64,
    report: UsageSourceReport,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageSourcesFile {
    version: u32,
    sources: Vec<StoredUsageSource>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedHttpUrl {
    scheme: &'static str, // "https" or "http"
    host: String,         // hostname or hostname:port
    hostname: String,     // bare host (or [::1])
    port: u16,
    path_and_query: String,
    has_query: bool,
    href: String,
}

fn is_valid_source_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_valid_usage_source_runtime(rt: &str) -> bool {
    rt == "all" || rt.parse::<RuntimeId>().is_ok()
}

fn is_valid_header_name(header: &str) -> bool {
    let bytes = header.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
    {
        return false;
    }
    let lower = header.to_ascii_lowercase();
    if lower.starts_with("proxy-") {
        return false;
    }
    !matches!(
        lower.as_str(),
        "host"
            | "connection"
            | "content-length"
            | "transfer-encoding"
            | "upgrade"
            | "te"
            | "trailer"
            | "cookie"
    )
}

fn is_valid_header_key(key: &str) -> bool {
    key.len() <= 8192 && key.bytes().all(|b| (0x20..=0x7e).contains(&b))
}

fn is_valid_field_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 128 {
        return false;
    }
    let parts: Vec<&str> = path.split('.').collect();
    if parts.is_empty() || parts.len() > 10 {
        return false;
    }
    parts.iter().all(|seg| {
        !seg.is_empty()
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

fn parse_and_validate_usage_url(raw: &str) -> Result<ParsedHttpUrl, UsageSourceError> {
    let invalid = || UsageSourceError::Invalid("Invalid usage source configuration".into());
    if raw.is_empty()
        || raw.len() > 2048
        || raw
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || b == b'#' || b == b'\\')
    {
        return Err(invalid());
    }
    let (scheme, rest, default_port) = if let Some(r) = raw.strip_prefix("https://") {
        ("https", r, 443u16)
    } else if let Some(r) = raw.strip_prefix("http://") {
        ("http", r, 80u16)
    } else {
        return Err(invalid());
    };

    let auth_end = rest
        .find(|c| c == '/' || c == '?')
        .unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty() || authority.contains('@') {
        return Err(invalid());
    }
    let (hostname_raw, port_opt) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let close = after_bracket.find(']').ok_or_else(invalid)?;
        let h = &authority[..=close + 1];
        let rem = &authority[close + 2..];
        if rem.is_empty() {
            (h, None)
        } else if let Some(p) = rem.strip_prefix(':') {
            let port: u16 = p.parse().map_err(|_| invalid())?;
            if port == 0 {
                return Err(invalid());
            }
            (h, Some(port))
        } else {
            return Err(invalid());
        }
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if h.contains(':') {
            return Err(invalid());
        }
        let port: u16 = p.parse().map_err(|_| invalid())?;
        if port == 0 {
            return Err(invalid());
        }
        (h, Some(port))
    } else {
        (authority, None)
    };

    let hostname = hostname_raw.to_ascii_lowercase();
    if hostname.is_empty() || hostname.len() > 253 {
        return Err(invalid());
    }
    if hostname != "[::1]"
        && !hostname
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return Err(invalid());
    }

    let is_loopback = matches!(hostname.as_str(), "127.0.0.1" | "[::1]" | "localhost");
    if scheme == "http" && !is_loopback {
        return Err(invalid());
    }

    let port = port_opt.unwrap_or(default_port);
    let host = match port_opt {
        Some(p) if p != default_port => format!("{hostname}:{p}"),
        _ => hostname.clone(),
    };
    if host.len() > 260 {
        return Err(invalid());
    }

    let tail = &rest[auth_end..];
    let path_and_query = if tail.is_empty() {
        "/".to_owned()
    } else if tail.starts_with('?') {
        format!("/{tail}")
    } else {
        tail.to_owned()
    };
    let has_query = path_and_query.contains('?');
    let href = format!("{scheme}://{host}{path_and_query}");

    Ok(ParsedHttpUrl {
        scheme,
        host,
        hostname,
        port,
        path_and_query,
        has_query,
        href,
    })
}

/// Extracts mapped numeric metrics from a parsed JSON response body (exact match to `http-usage.ts`).
pub fn extract_usage_source_values(
    json: &Value,
    fields: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, f64>, String> {
    let mut values = BTreeMap::new();
    for (name, path) in fields {
        let mut current = Some(json);
        for part in path.split('.') {
            current = current.and_then(|v| v.as_object()).and_then(|o| o.get(part));
        }
        let num = match current {
            Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()),
            Some(Value::String(s)) if name == "reset" => parse_rfc3339_ms(s).map(|ms| ms as f64),
            _ => None,
        };
        let Some(n) = num else {
            return Err("映射字段缺失或不是数字".to_owned());
        };
        values.insert(name.clone(), n);
    }
    Ok(values)
}

fn sanitize_usage_source_error(err: &str, timed_out: bool) -> String {
    let known = err == "响应为空"
        || err == "响应过大"
        || err == "响应不是 JSON"
        || err == "映射字段缺失或不是数字"
        || (err.len() == 8
            && err.starts_with("HTTP ")
            && err[5..].bytes().all(|b| b.is_ascii_digit()));
    if known {
        err.to_owned()
    } else if timed_out {
        "请求超时".to_owned()
    } else {
        "无法读取用量来源".to_owned()
    }
}

/// Performs a single HTTP GET (no redirects, <= 64 KiB body, 7s timeout).
/// Uses pure-tokio HTTP/1.1 for loopback `http://` and `curl -K -` (stdin config so secrets
/// never appear in process argv) for `https://`.
async fn fetch_usage_source_json(
    parsed: &ParsedHttpUrl,
    header_name: &str,
    key: &str,
    timeout_secs: u64,
) -> Result<Value, String> {
    let timeout = Duration::from_secs(timeout_secs.max(1));
    let raw_bytes = match tokio::time::timeout(
        timeout,
        fetch_usage_source_bytes(parsed, header_name, key, timeout_secs),
    )
    .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => return Err(sanitize_usage_source_error(&err, false)),
        Err(_) => return Err("请求超时".to_owned()),
    };
    if raw_bytes.is_empty() {
        return Err("响应为空".to_owned());
    }
    if raw_bytes.len() > MAX_USAGE_SOURCE_RESPONSE_BYTES {
        return Err("响应过大".to_owned());
    }
    serde_json::from_slice::<Value>(&raw_bytes).map_err(|_| "响应不是 JSON".to_owned())
}

async fn fetch_usage_source_bytes(
    parsed: &ParsedHttpUrl,
    header_name: &str,
    key: &str,
    timeout_secs: u64,
) -> Result<Vec<u8>, String> {
    if parsed.scheme == "http" {
        return fetch_loopback_http1(parsed, header_name, key).await;
    }
    fetch_https_via_curl(parsed, header_name, key, timeout_secs).await
}

async fn fetch_loopback_http1(
    parsed: &ParsedHttpUrl,
    header_name: &str,
    key: &str,
) -> Result<Vec<u8>, String> {
    let addr = if parsed.hostname == "[::1]" {
        format!("[::1]:{}", parsed.port)
    } else {
        format!("{}:{}", parsed.hostname, parsed.port)
    };
    let mut stream = TcpStream::connect(&addr)
        .await
        .map_err(|_| "无法读取用量来源".to_owned())?;

    let mut req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\nConnection: close\r\n",
        parsed.path_and_query, parsed.host
    );
    if !key.is_empty() {
        req.push_str(&format!("{header_name}: {key}\r\n"));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|_| "无法读取用量来源".to_owned())?;

    // Read headers + up to MAX_USAGE_SOURCE_RESPONSE_BYTES + 16 KiB header allowance.
    let mut buf = Vec::with_capacity(4096);
    let max_wire = MAX_USAGE_SOURCE_RESPONSE_BYTES + 16_384;
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|_| "无法读取用量来源".to_owned())?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > max_wire {
            return Err("响应过大".to_owned());
        }
    }

    parse_http1_response(&buf)
}

fn parse_http1_response(buf: &[u8]) -> Result<Vec<u8>, String> {
    let Some(header_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("无法读取用量来源".to_owned());
    };
    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| "无法读取用量来源".to_owned())?;
    let mut lines = header_str.split("\r\n");
    let status_line = lines.next().ok_or_else(|| "无法读取用量来源".to_owned())?;
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "无法读取用量来源".to_owned())?;
    if !(200..300).contains(&status_code) {
        return Err(format!("HTTP {status_code:03}"));
    }
    let is_chunked = lines.any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let raw_body = &buf[header_end + 4..];
    let body = if is_chunked {
        decode_http_chunked(raw_body)?
    } else {
        raw_body.to_vec()
    };
    if body.len() > MAX_USAGE_SOURCE_RESPONSE_BYTES {
        return Err("响应过大".to_owned());
    }
    Ok(body)
}

fn decode_http_chunked(mut input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") else {
            return Err("无法读取用量来源".to_owned());
        };
        let size_str = std::str::from_utf8(&input[..crlf])
            .map_err(|_| "无法读取用量来源".to_owned())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|_| "无法读取用量来源".to_owned())?;
        input = &input[crlf + 2..];
        if size == 0 {
            break;
        }
        if out.len().saturating_add(size) > MAX_USAGE_SOURCE_RESPONSE_BYTES {
            return Err("响应过大".to_owned());
        }
        if input.len() < size + 2 {
            return Err("无法读取用量来源".to_owned());
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size + 2..];
    }
    Ok(out)
}

pub(crate) fn escape_curl_config_value(val: &str) -> String {
    let mut out = String::with_capacity(val.len() + 2);
    out.push('"');
    for ch in val.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

async fn fetch_https_via_curl(
    parsed: &ParsedHttpUrl,
    header_name: &str,
    key: &str,
    timeout_secs: u64,
) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("curl");
    cmd.args([
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--max-time",
        &timeout_secs.max(1).to_string(),
        "--max-filesize",
        &MAX_USAGE_SOURCE_RESPONSE_BYTES.to_string(),
        "--write-out",
        "\n%{http_code}",
        "-K",
        "-",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|_| "无法读取用量来源".to_owned())?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法读取用量来源".to_owned())?;
    let mut cfg = format!(
        "url = {}\nheader = \"Accept: application/json\"\n",
        escape_curl_config_value(&parsed.href)
    );
    if !key.is_empty() {
        let hdr = format!("{header_name}: {key}");
        cfg.push_str(&format!("header = {}\n", escape_curl_config_value(&hdr)));
    }
    stdin
        .write_all(cfg.as_bytes())
        .await
        .map_err(|_| "无法读取用量来源".to_owned())?;
    drop(stdin);

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取用量来源".to_owned())?;
    let mut raw = Vec::with_capacity(4096);
    let mut buf = [0u8; 4096];
    loop {
        let n = stdout
            .read(&mut buf)
            .await
            .map_err(|_| "无法读取用量来源".to_owned())?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        if raw.len() > MAX_USAGE_SOURCE_RESPONSE_BYTES + 32 {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err("响应过大".to_owned());
        }
    }
    let status = child
        .wait()
        .await
        .map_err(|_| "无法读取用量来源".to_owned())?;
    if !status.success() {
        if status.code() == Some(63) {
            return Err("响应过大".to_owned());
        }
        return Err("无法读取用量来源".to_owned());
    }

    let Some(last_nl) = raw.iter().rposition(|&b| b == b'\n') else {
        return Err("无法读取用量来源".to_owned());
    };
    let code_str = std::str::from_utf8(&raw[last_nl + 1..])
        .map_err(|_| "无法读取用量来源".to_owned())?
        .trim();
    let http_code: u16 = code_str
        .parse()
        .map_err(|_| "无法读取用量来源".to_owned())?;
    if !(200..300).contains(&http_code) {
        return Err(format!("HTTP {http_code:03}"));
    }
    let body = raw[..last_nl].to_vec();
    if body.len() > MAX_USAGE_SOURCE_RESPONSE_BYTES {
        return Err("响应过大".to_owned());
    }
    Ok(body)
}

/// Persistent store for custom HTTP usage sources in `<bosun_home>/usage-sources.json` (mode `0600`).
pub struct UsageSourceStore {
    path: PathBuf,
    interval_ms: i64,
    inner: Mutex<Vec<StoredUsageSource>>,
}

impl UsageSourceStore {
    pub fn open(bosun_home: &Path) -> Result<Self, UsageSourceError> {
        Self::open_with_interval(bosun_home, DEFAULT_USAGE_SOURCE_INTERVAL_MS)
    }

    pub fn open_with_interval(
        bosun_home: &Path,
        interval_ms: i64,
    ) -> Result<Self, UsageSourceError> {
        create_private_dir(bosun_home)
            .map_err(|e| UsageSourceError::Io(e.to_string()))?;
        let path = bosun_home.join("usage-sources.json");
        let sources = if path.exists() {
            let raw = fs::read_to_string(&path)
                .map_err(|e| UsageSourceError::Io(e.to_string()))?;
            let parsed: UsageSourcesFile = serde_json::from_str(&raw).unwrap_or_default();
            parsed.sources
        } else {
            Vec::new()
        };
        Ok(Self {
            path,
            interval_ms: interval_ms.max(1),
            inner: Mutex::new(sources),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Returns `UsageSourceReport` objects sorted by `id` (accepted by `readMachineSettings`).
    /// Never exposes secret keys or full private URLs.
    pub fn reports(&self) -> Vec<UsageSourceReport> {
        let guard = self.inner.lock().unwrap();
        let mut out: Vec<UsageSourceReport> = guard.iter().map(|s| s.report.clone()).collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    /// Validates and persists a new custom HTTP usage source (`machine_usage_source_add`).
    /// Idempotent when `id` already exists; enforces max 16 sources (`too_large`).
    pub fn add_source(
        &self,
        id: &str,
        input: AddUsageSourceInput,
    ) -> Result<UsageSourceReport, UsageSourceError> {
        let invalid = || UsageSourceError::Invalid("Invalid usage source configuration".into());
        if !is_valid_source_id(id) || !is_valid_usage_source_runtime(&input.runtime) {
            return Err(invalid());
        }
        let parsed_url = parse_and_validate_usage_url(&input.url)?;
        let header = input
            .header
            .as_deref()
            .filter(|h| !h.is_empty())
            .unwrap_or("Authorization")
            .to_owned();
        if !is_valid_header_name(&header) || !is_valid_header_key(&input.key) {
            return Err(invalid());
        }
        if input.fields.is_empty() {
            return Err(invalid());
        }
        for (metric, path) in &input.fields {
            if !USAGE_SOURCE_METRICS.contains(&metric.as_str()) || !is_valid_field_path(path) {
                return Err(invalid());
            }
        }

        let mut guard = self.inner.lock().unwrap();
        if let Some(existing) = guard.iter().find(|s| s.id == id) {
            return Ok(existing.report.clone());
        }
        if guard.len() >= MAX_USAGE_SOURCES {
            return Err(UsageSourceError::TooLarge(
                "Usage source limit reached".into(),
            ));
        }

        let report = UsageSourceReport {
            id: id.to_owned(),
            runtime: input.runtime.clone(),
            host: parsed_url.host.clone(),
            values: BTreeMap::new(),
            at: None,
            error: None,
        };
        guard.push(StoredUsageSource {
            id: id.to_owned(),
            runtime: input.runtime,
            url: parsed_url.href,
            host: parsed_url.host,
            header,
            key: input.key,
            fields: input.fields,
            private_url: parsed_url.has_query,
            generation: uuid_v4(),
            next_refresh_at: 0,
            report: report.clone(),
        });
        guard.sort_by(|a, b| a.id.cmp(&b.id));
        self.save_locked(&guard)?;
        Ok(report)
    }

    /// Removes a usage source (`machine_usage_source_remove`).
    pub fn remove_source(&self, source_id: &str) -> Result<(), UsageSourceError> {
        let mut guard = self.inner.lock().unwrap();
        let Some(pos) = guard.iter().position(|s| s.id == source_id) else {
            return Err(UsageSourceError::Invalid(
                "Invalid usage source configuration".into(),
            ));
        };
        guard.remove(pos);
        self.save_locked(&guard)?;
        Ok(())
    }

    /// Refreshes a single custom HTTP usage source (`machine_usage_source_refresh`).
    /// Retains last successful `values`/`at` if the refresh fails.
    pub async fn refresh_source(
        &self,
        source_id: &str,
        now_ms: i64,
        disabled_runtimes: &[String],
    ) -> Result<UsageSourceReport, UsageSourceError> {
        self.refresh_source_with_fetcher(source_id, now_ms, disabled_runtimes, |url, header, key| async move {
            let parsed = parse_and_validate_usage_url(&url)
                .map_err(|_| "无法读取用量来源".to_owned())?;
            fetch_usage_source_json(&parsed, &header, &key, USAGE_SOURCE_TIMEOUT_SECS).await
        })
        .await
    }

    /// Refreshes a single source with a custom async fetcher (used by tests & HTTP transport).
    pub async fn refresh_source_with_fetcher<F, Fut>(
        &self,
        source_id: &str,
        now_ms: i64,
        disabled_runtimes: &[String],
        fetcher: F,
    ) -> Result<UsageSourceReport, UsageSourceError>
    where
        F: FnOnce(String, String, String) -> Fut,
        Fut: std::future::Future<Output = Result<Value, String>>,
    {
        let snapshot = {
            let guard = self.inner.lock().unwrap();
            let Some(src) = guard.iter().find(|s| s.id == source_id) else {
                return Err(UsageSourceError::Invalid(
                    "Invalid usage source configuration".into(),
                ));
            };
            if disabled_runtimes.iter().any(|d| d == &src.runtime) {
                return Err(UsageSourceError::Unavailable("Runtime disabled".into()));
            }
            src.clone()
        };

        let fetched = fetcher(
            snapshot.url.clone(),
            snapshot.header.clone(),
            snapshot.key.clone(),
        )
        .await;

        let mut guard = self.inner.lock().unwrap();
        let Some(entry) = guard
            .iter_mut()
            .find(|s| s.id == source_id && s.generation == snapshot.generation)
        else {
            // Source was removed or replaced while request was in flight: never publish stale data.
            return Ok(snapshot.report);
        };

        entry.next_refresh_at = now_ms.saturating_add(self.interval_ms);
        match fetched.and_then(|json| extract_usage_source_values(&json, &entry.fields)) {
            Ok(values) => {
                entry.report.values = values;
                entry.report.at = Some(now_ms);
                entry.report.error = None;
            }
            Err(err) => {
                entry.report.error = Some(sanitize_usage_source_error(&err, err == "请求超时"));
            }
        }
        let updated = entry.report.clone();
        self.save_locked(&guard)?;
        Ok(updated)
    }

    /// Refreshes all due sources (`next_refresh_at <= now_ms`) whose runtime is not disabled.
    pub async fn refresh_due(
        &self,
        now_ms: i64,
        disabled_runtimes: &[String],
    ) -> Vec<UsageSourceReport> {
        let due_ids: Vec<String> = {
            let guard = self.inner.lock().unwrap();
            guard
                .iter()
                .filter(|s| {
                    s.next_refresh_at <= now_ms
                        && !disabled_runtimes.iter().any(|d| d == &s.runtime)
                })
                .map(|s| s.id.clone())
                .collect()
        };
        for id in due_ids {
            let _ = self.refresh_source(&id, now_ms, disabled_runtimes).await;
        }
        self.reports()
    }

    fn save_locked(&self, sources: &[StoredUsageSource]) -> Result<(), UsageSourceError> {
        let doc = UsageSourcesFile {
            version: 1,
            sources: sources.to_vec(),
        };
        let mut bytes = serde_json::to_vec_pretty(&doc)
            .map_err(|e| UsageSourceError::Io(e.to_string()))?;
        bytes.push(b'\n');
        atomic_write_private(&self.path, &bytes, 0o600)
            .map_err(|e| UsageSourceError::Io(e.to_string()))?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 10. Command Parsers (`usage_history_import` & `machine_usage_source_*`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageImportStatus {
    Idle,
    Running,
    Complete,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsageHistoryImportCommand {
    pub expires_at: i64,
}

fn check_deadline(expires_at: i64, now_ms: i64, max_ttl_ms: i64) -> Result<(), CommandRejection> {
    if expires_at <= now_ms {
        return Err(CommandRejection::Expired);
    }
    if expires_at - now_ms > max_ttl_ms {
        return Err(CommandRejection::Invalid);
    }
    Ok(())
}

/// Validates a `usage_history_import` command body (exact match to `apps/bosund/src/bosund.ts`).
pub fn parse_usage_history_import_command(
    body: &Value,
    now_ms: i64,
) -> Result<UsageHistoryImportCommand, CommandRejection> {
    let obj = body.as_object().ok_or(CommandRejection::Invalid)?;
    if obj.get("op").and_then(Value::as_str) != Some("usage_history_import") {
        return Err(CommandRejection::Invalid);
    }
    for key in obj.keys() {
        if !matches!(key.as_str(), "op" | "ckpt" | "expiresAt") {
            return Err(CommandRejection::Invalid);
        }
    }
    let expires_at = obj
        .get("expiresAt")
        .and_then(Value::as_i64)
        .ok_or(CommandRejection::Invalid)?;
    check_deadline(expires_at, now_ms, USAGE_HISTORY_IMPORT_TTL_MS)?;
    Ok(UsageHistoryImportCommand { expires_at })
}

/// Validates a `machine_usage_source_add` command body (matching `bosund.ts` + `http-usage.ts`).
pub fn parse_machine_usage_source_add(
    body: &Value,
    now_ms: i64,
) -> Result<AddUsageSourceInput, CommandRejection> {
    let obj = body.as_object().ok_or(CommandRejection::Invalid)?;
    if obj.get("op").and_then(Value::as_str) != Some("machine_usage_source_add") {
        return Err(CommandRejection::Invalid);
    }
    let expires_at = obj
        .get("expiresAt")
        .and_then(Value::as_i64)
        .ok_or(CommandRejection::Invalid)?;
    check_deadline(expires_at, now_ms, MACHINE_SETTINGS_TTL_MS)?;

    let url = obj
        .get("url")
        .and_then(Value::as_str)
        .ok_or(CommandRejection::Invalid)?
        .to_owned();
    let runtime = obj
        .get("runtime")
        .and_then(Value::as_str)
        .ok_or(CommandRejection::Invalid)?
        .to_owned();
    let header = match obj.get("header") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err(CommandRejection::Invalid),
    };
    let key = obj
        .get("key")
        .and_then(Value::as_str)
        .ok_or(CommandRejection::Invalid)?
        .to_owned();
    let fields_obj = obj
        .get("fields")
        .and_then(Value::as_object)
        .ok_or(CommandRejection::Invalid)?;
    let mut fields = BTreeMap::new();
    for (k, v) in fields_obj {
        let path = v.as_str().ok_or(CommandRejection::Invalid)?;
        fields.insert(k.clone(), path.to_owned());
    }
    Ok(AddUsageSourceInput {
        url,
        runtime,
        header,
        key,
        fields,
    })
}

/// Validates `machine_usage_source_refresh` and `machine_usage_source_remove` commands
/// (exact match to `parseMachineSettingsCommand` in `packages/protocol/src/machine-settings.ts`).
pub fn parse_machine_usage_source_action(
    body: &Value,
    now_ms: i64,
) -> Result<UsageSourceAction, CommandRejection> {
    let obj = body.as_object().ok_or(CommandRejection::Invalid)?;
    let op = obj
        .get("op")
        .and_then(Value::as_str)
        .ok_or(CommandRejection::Invalid)?;
    if op != "machine_usage_source_refresh" && op != "machine_usage_source_remove" {
        return Err(CommandRejection::Invalid);
    }
    for key in obj.keys() {
        if !matches!(key.as_str(), "op" | "ckpt" | "expiresAt" | "sourceId") {
            return Err(CommandRejection::Invalid);
        }
    }
    let expires_at = obj
        .get("expiresAt")
        .and_then(Value::as_i64)
        .ok_or(CommandRejection::Invalid)?;
    check_deadline(expires_at, now_ms, MACHINE_SETTINGS_TTL_MS)?;
    let source_id = obj
        .get("sourceId")
        .and_then(Value::as_str)
        .filter(|s| is_valid_source_id(s))
        .ok_or(CommandRejection::Invalid)?
        .to_owned();

    if op == "machine_usage_source_refresh" {
        Ok(UsageSourceAction::Refresh {
            source_id,
            expires_at,
        })
    } else {
        Ok(UsageSourceAction::Remove {
            source_id,
            expires_at,
        })
    }
}

/// Strict validator mirroring `readUsageSummary(value, publishedAt)` from
/// `packages/identity/src/usage-summary.ts` so wire compliance can be verified directly.
pub fn validate_usage_summary_wire(value: &Value, published_at: i64) -> Result<(), String> {
    validate_usage_report_wire(value, published_at, false)?;
    for native in ["native", "more"].into_iter().filter_map(|part| value.get(part)) {
        validate_usage_report_wire(native, published_at, true)?;
        let primary_hist = value
            .get("history")
            .and_then(Value::as_object)
            .ok_or("native requires primary history")?;
        let native_hist = native
            .get("history")
            .and_then(Value::as_object)
            .ok_or("native requires history")?;
        if native_hist.get("at") != primary_hist.get("at")
            || native_hist.get("through") != primary_hist.get("through")
            || value.get("extended").is_some() != native.get("extended").is_some()
        {
            return Err("native metadata mismatch with primary report".into());
        }
        if !native
            .get("accounts")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
        {
            return Err("native report must have empty accounts".into());
        }
    }
    Ok(())
}

fn validate_usage_report_wire(
    value: &Value,
    published_at: i64,
    is_native_part: bool,
) -> Result<(), String> {
    let body = value.as_object().ok_or("usage must be object")?;
    if body.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("v must be 1".into());
    }
    let accounts = body
        .get("accounts")
        .and_then(Value::as_array)
        .ok_or("accounts must be array")?;
    if accounts.len() > 2 * USAGE_ACCOUNTS_PER_RUNTIME {
        return Err("too many accounts".into());
    }
    let mut ids: HashMap<String, RuntimeId> = HashMap::new();
    for entry in accounts {
        let row = entry.as_object().ok_or("account must be object")?;
        let rt: RuntimeId = row
            .get("runtime")
            .and_then(Value::as_str)
            .ok_or("account runtime missing")?
            .parse()
            .map_err(|_| "invalid account runtime")?;
        if !is_quota_runtime(rt) {
            return Err("non-quota runtime in accounts".into());
        }
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_account_alias(s))
            .ok_or("invalid account alias")?;
        if ids.insert(id.to_owned(), rt).is_some() {
            return Err("duplicate account alias".into());
        }
        let windows = row
            .get("windows")
            .and_then(Value::as_array)
            .ok_or("windows must be array")?;
        let mut seen_w: BTreeSet<&str> = BTreeSet::new();
        for w in windows {
            let wo = w.as_object().ok_or("window must be object")?;
            let kind = wo
                .get("window")
                .and_then(Value::as_str)
                .ok_or("window kind missing")?;
            if !seen_w.insert(kind) {
                return Err("duplicate window kind".into());
            }
            let remaining = wo.get("remaining").ok_or("remaining missing")?;
            let rem_ok = remaining.is_null()
                || remaining
                    .as_f64()
                    .is_some_and(|r| r.is_finite() && (0.0..=1.0).contains(&r));
            if !rem_ok {
                return Err("invalid remaining".into());
            }
            let limited = wo
                .get("limited")
                .and_then(Value::as_bool)
                .ok_or("limited missing")?;
            if remaining.is_null() && !limited {
                return Err("remaining null requires limited=true".into());
            }
            let obs = wo
                .get("observedAt")
                .and_then(Value::as_i64)
                .ok_or("observedAt missing")?;
            if obs <= 0 || obs > published_at + USAGE_CLOCK_SKEW_MS {
                return Err("invalid observedAt".into());
            }
        }
    }

    if let Some(sources_val) = body.get("sources") {
        let sources_obj = sources_val
            .as_object()
            .ok_or("sources must be object")?;
        for (rt_key, id_val) in sources_obj {
            let rt: RuntimeId = rt_key
                .parse()
                .map_err(|_| "invalid source runtime")?;
            if is_native_part && is_quota_runtime(rt) {
                return Err("quota runtime source in native partition".into());
            }
            if !is_native_part && (body.contains_key("native") || body.contains_key("more")) && !is_quota_runtime(rt) {
                return Err("native runtime source in primary partition".into());
            }
            let id = id_val
                .as_str()
                .filter(|s| is_usage_log_source_id(s))
                .ok_or("invalid log source id")?;
            let _ = id;
        }
    }

    let Some(hist_val) = body.get("history") else {
        return Ok(());
    };
    let hist = hist_val.as_object().ok_or("history must be object")?;
    let at = hist
        .get("at")
        .and_then(Value::as_i64)
        .ok_or("history.at missing")?;
    if at <= 0 || at > published_at + USAGE_CLOCK_SKEW_MS {
        return Err("history.at out of range".into());
    }
    let from = hist
        .get("from")
        .and_then(Value::as_str)
        .ok_or("history.from missing")?;
    let through = hist
        .get("through")
        .and_then(Value::as_str)
        .ok_or("history.through missing")?;
    if !is_valid_day(from) || !is_valid_day(through) {
        return Err("invalid history day bounds".into());
    }
    if shift_usage_day(through, 1 - USAGE_DAYS).as_deref() != Some(from) {
        return Err("history.from must equal through - 13 days".into());
    }
    let check_bucket_runtime = |rt: RuntimeId| -> Result<(), String> {
        if is_native_part && is_quota_runtime(rt) {
            return Err("quota runtime in native partition".into());
        }
        if !is_native_part && (body.contains_key("native") || body.contains_key("more")) && !is_quota_runtime(rt) {
            return Err("native runtime in primary partition".into());
        }
        Ok(())
    };

    let mut day_totals: HashMap<String, (u64, u64)> = HashMap::new();
    let validate_days = |arr: &[Value], min_day: &str, max_day: &str, strict_lt_max: bool, out_totals: Option<&mut HashMap<String, (u64, u64)>>| -> Result<(), String> {
        let mut seen = HashSet::new();
        let mut totals = out_totals;
        for row in arr {
            let o = row.as_object().ok_or("day row must be object")?;
            let day = o.get("day").and_then(Value::as_str).ok_or("day missing")?;
            let max_ok = if strict_lt_max { day < max_day } else { day <= max_day };
            if !is_valid_day(day) || day < min_day || !max_ok {
                return Err(format!("day {day} out of range [{min_day}, {max_day}]"));
            }
            let rt: RuntimeId = o
                .get("runtime")
                .and_then(Value::as_str)
                .ok_or("runtime missing")?
                .parse()
                .map_err(|_| "invalid runtime")?;
            check_bucket_runtime(rt)?;
            let acct = match o.get("account") {
                Some(Value::Null) => None,
                Some(Value::String(s)) if is_account_alias(s) && ids.get(s) == Some(&rt) => {
                    Some(s.as_str())
                }
                _ => return Err("invalid bucket account".into()),
            };
            let input = o.get("input").and_then(Value::as_u64).ok_or("input missing")?;
            let output = o.get("output").and_then(Value::as_u64).ok_or("output missing")?;
            let requests = o.get("requests").and_then(Value::as_u64).ok_or("requests missing")?;
            let unpriced = o.get("unpriced").and_then(Value::as_u64).ok_or("unpriced missing")?;
            let cost_usd = o.get("costUsd").and_then(Value::as_f64).ok_or("costUsd missing")?;
            if requests == 0
                || unpriced > requests
                || !cost_usd.is_finite()
                || cost_usd < 0.0
                || cost_usd > 1e12
                || (unpriced == requests && cost_usd != 0.0)
            {
                return Err("invalid bucket counts or cost".into());
            }
            if let Some(prem_v) = o.get("fastExtraUsd") {
                let prem = prem_v.as_f64().ok_or("fastExtraUsd must be number")?;
                if !prem.is_finite() || prem < 0.0 || prem > cost_usd || unpriced >= requests {
                    return Err("invalid fastExtraUsd".into());
                }
            }
            let key = format!("{day}/{}/{}", rt.as_str(), acct.unwrap_or(""));
            if !seen.insert(key.clone()) {
                return Err("duplicate day bucket".into());
            }
            if let Some(ref mut map) = totals {
                map.insert(key, (input, output));
            }
        }
        Ok(())
    };

    let hist_days = hist
        .get("days")
        .and_then(Value::as_array)
        .ok_or("history.days missing")?;
    validate_days(hist_days, from, through, false, Some(&mut day_totals))?;

    let mut hour_totals: HashMap<String, (u64, u64)> = HashMap::new();
    if let Some(ext_val) = body.get("extended") {
        let ext = ext_val.as_object().ok_or("extended must be object")?;
        let ext_from = ext
            .get("from")
            .and_then(Value::as_str)
            .ok_or("extended.from missing")?;
        if shift_usage_day(through, 1 - USAGE_EXTENDED_DAYS).as_deref() != Some(ext_from) {
            return Err("extended.from mismatch".into());
        }
        let exp_hour_through = (at / USAGE_HOUR_MS) * USAGE_HOUR_MS;
        let exp_hour_from = exp_hour_through - (USAGE_HOURS - 1) * USAGE_HOUR_MS;
        if ext.get("hourThrough").and_then(Value::as_i64) != Some(exp_hour_through)
            || ext.get("hourFrom").and_then(Value::as_i64) != Some(exp_hour_from)
        {
            return Err("extended hour bounds mismatch".into());
        }
        let ext_days = ext
            .get("days")
            .and_then(Value::as_array)
            .ok_or("extended.days missing")?;
        day_totals.clear();
        validate_days(ext_days, ext_from, through, false, Some(&mut day_totals))?;

        let ext_hours = ext
            .get("hours")
            .and_then(Value::as_array)
            .ok_or("extended.hours missing")?;
        let mut seen_h = HashSet::new();
        for row in ext_hours {
            let o = row.as_object().ok_or("hour row must be object")?;
            let hour = o.get("hour").and_then(Value::as_i64).ok_or("hour missing")?;
            if hour % USAGE_HOUR_MS != 0 || hour < exp_hour_from || hour > exp_hour_through {
                return Err("hour out of range".into());
            }
            let rt: RuntimeId = o
                .get("runtime")
                .and_then(Value::as_str)
                .ok_or("runtime missing")?
                .parse()
                .map_err(|_| "invalid runtime")?;
            check_bucket_runtime(rt)?;
            let acct = match o.get("account") {
                Some(Value::Null) => None,
                Some(Value::String(s)) if is_account_alias(s) && ids.get(s) == Some(&rt) => {
                    Some(s.as_str())
                }
                _ => return Err("invalid hour account".into()),
            };
            let input = o.get("input").and_then(Value::as_u64).ok_or("input missing")?;
            let output = o.get("output").and_then(Value::as_u64).ok_or("output missing")?;
            let key = format!("{hour}/{}/{}", rt.as_str(), acct.unwrap_or(""));
            if !seen_h.insert(key.clone()) {
                return Err("duplicate hour bucket".into());
            }
            hour_totals.insert(key, (input, output));
        }

        if let Some(cal_val) = body.get("calendar") {
            let cal = cal_val.as_object().ok_or("calendar must be object")?;
            let cal_from = cal
                .get("from")
                .and_then(Value::as_str)
                .ok_or("calendar.from missing")?;
            if shift_usage_day(through, 1 - USAGE_CALENDAR_DAYS).as_deref() != Some(cal_from) {
                return Err("calendar.from mismatch".into());
            }
            let cal_days = cal
                .get("days")
                .and_then(Value::as_array)
                .ok_or("calendar.days missing")?;
            validate_days(cal_days, cal_from, ext_from, true, None)?;
        }
    }

    if let Some(mb_val) = body.get("modelBreakdown") {
        let mb = mb_val.as_object().ok_or("modelBreakdown must be object")?;
        let mb_days = mb
            .get("days")
            .and_then(Value::as_array)
            .ok_or("modelBreakdown.days missing")?;
        let mut rem_days = day_totals;
        let mut prior_day: Option<(String, u64, u64, RuntimeId, String, String)> = None;
        for row in mb_days {
            let o = row.as_object().ok_or("model day row must be object")?;
            let day = o.get("day").and_then(Value::as_str).ok_or("day missing")?;
            let rt: RuntimeId = o
                .get("runtime")
                .and_then(Value::as_str)
                .ok_or("runtime missing")?
                .parse()
                .map_err(|_| "invalid runtime")?;
            let acct = match o.get("account") {
                Some(Value::Null) => None,
                Some(Value::String(s)) if is_account_alias(s) => Some(s.as_str()),
                _ => return Err("invalid model account".into()),
            };
            let model = o.get("model").and_then(Value::as_str).ok_or("model missing")?;
            if !is_usage_model_id(rt, model) {
                return Err(format!("invalid model id {model}"));
            }
            let input = o.get("input").and_then(Value::as_u64).ok_or("input missing")?;
            let output = o.get("output").and_then(Value::as_u64).ok_or("output missing")?;
            let cr = o.get("cacheRead").and_then(Value::as_u64).ok_or("cacheRead missing")?;
            let cw = o.get("cacheWrite").and_then(Value::as_u64).ok_or("cacheWrite missing")?;
            if (input == 0 && output == 0) || cr + cw > input {
                return Err("invalid model token counts".into());
            }
            if !o.get("costUsd").is_none_or(|v| v.is_null() || v.as_f64().is_some_and(|c| (0.0..=1e12).contains(&c))) {
                return Err("invalid model cost".into());
            }
            let bucket_key = format!("{day}/{}/{}", rt.as_str(), acct.unwrap_or(""));
            let bal = rem_days
                .get_mut(&bucket_key)
                .ok_or("model day bucket missing parent total")?;
            if input > bal.0 || output > bal.1 {
                return Err("model day exceeds parent total".into());
            }
            bal.0 -= input;
            bal.1 -= output;
            let cur = (
                day.to_owned(),
                input,
                output,
                rt,
                acct.unwrap_or("").to_owned(),
                model.to_owned(),
            );
            if let Some(ref p) = prior_day {
                if cur.0 > p.0
                    || (cur.0 == p.0
                        && compare_model_bucket_fields(
                            p.1, p.2, p.3, Some(&p.4), &p.5, cur.1, cur.2, cur.3, Some(&cur.4), &cur.5,
                        ) != std::cmp::Ordering::Less)
                {
                    return Err("modelBreakdown.days sort order violation".into());
                }
            }
            prior_day = Some(cur);
        }

        let mb_hours = mb
            .get("hours")
            .and_then(Value::as_array)
            .ok_or("modelBreakdown.hours missing")?;
        let mut rem_hours = hour_totals;
        let mut prior_hour: Option<(i64, u64, u64, RuntimeId, String, String)> = None;
        for row in mb_hours {
            let o = row.as_object().ok_or("model hour row must be object")?;
            let hour = o.get("hour").and_then(Value::as_i64).ok_or("hour missing")?;
            let rt: RuntimeId = o
                .get("runtime")
                .and_then(Value::as_str)
                .ok_or("runtime missing")?
                .parse()
                .map_err(|_| "invalid runtime")?;
            let acct = match o.get("account") {
                Some(Value::Null) => None,
                Some(Value::String(s)) if is_account_alias(s) => Some(s.as_str()),
                _ => return Err("invalid model account".into()),
            };
            let model = o.get("model").and_then(Value::as_str).ok_or("model missing")?;
            if !is_usage_model_id(rt, model) {
                return Err(format!("invalid model id {model}"));
            }
            let input = o.get("input").and_then(Value::as_u64).ok_or("input missing")?;
            let output = o.get("output").and_then(Value::as_u64).ok_or("output missing")?;
            let cr = o.get("cacheRead").and_then(Value::as_u64).ok_or("cacheRead missing")?;
            let cw = o.get("cacheWrite").and_then(Value::as_u64).ok_or("cacheWrite missing")?;
            if (input == 0 && output == 0) || cr + cw > input {
                return Err("invalid model token counts".into());
            }
            if !o.get("costUsd").is_none_or(|v| v.is_null() || v.as_f64().is_some_and(|c| (0.0..=1e12).contains(&c))) {
                return Err("invalid model cost".into());
            }
            let bucket_key = format!("{hour}/{}/{}", rt.as_str(), acct.unwrap_or(""));
            let bal = rem_hours
                .get_mut(&bucket_key)
                .ok_or("model hour bucket missing parent total")?;
            if input > bal.0 || output > bal.1 {
                return Err("model hour exceeds parent total".into());
            }
            bal.0 -= input;
            bal.1 -= output;
            let cur = (
                hour,
                input,
                output,
                rt,
                acct.unwrap_or("").to_owned(),
                model.to_owned(),
            );
            if let Some(ref p) = prior_hour {
                if cur.0 > p.0
                    || (cur.0 == p.0
                        && compare_model_bucket_fields(
                            p.1, p.2, p.3, Some(&p.4), &p.5, cur.1, cur.2, cur.3, Some(&cur.4), &cur.5,
                        ) != std::cmp::Ordering::Less)
                {
                    return Err("modelBreakdown.hours sort order violation".into());
                }
            }
            prior_hour = Some(cur);
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// 11. Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const MILLION: u64 = 1_000_000;

    #[test]
    fn claude_get_usage_parses_100_percent_limited_and_family_windows() {
        let acct = format!("acct_{}", "a".repeat(26));
        let at = parse_rfc3339_ms("2026-12-01T12:00:00Z").unwrap();
        let reset = "2026-12-01T17:00:00Z";
        let reset_ms = parse_rfc3339_ms(reset).unwrap();

        let raw = json!({
            "subscription_type": "max",
            "rate_limits_available": true,
            "rate_limits": {
                "five_hour": { "utilization": 100, "resets_at": reset, "status": "allowed" },
                "seven_day": { "utilization": 92, "resets_at": reset, "status": "rejected" },
                "seven_day_opus": { "utilization": 88, "resets_at": reset },
                "seven_day_sonnet": { "utilization": 25, "resets_at": reset },
                "seven_day_fable": { "utilization": 50, "resets_at": reset },
                "seven_day_mythos": { "utilization": 60, "resets_at": reset },
                "seven_day_haiku": { "status": "rejected", "resets_at": reset },
                "model_scoped": [
                    { "display_name": "Custom Beta", "utilization": 100, "resets_at": reset }
                ]
            }
        });

        let parsed = parse_claude_usage_response(&acct, &raw, at);
        assert_eq!(parsed.plan.as_deref(), Some("max"));
        assert!(parsed.rate_limits_available);
        assert_eq!(parsed.observations.len(), 7);

        // Verify exact observation statuses matching claude-usage.test.ts:
        let by_native: HashMap<&str, &RateLimitObservation> = parsed
            .observations
            .iter()
            .map(|o| (o.native.as_deref().unwrap(), o))
            .collect();
        assert_eq!(by_native["five_hour"].status, RateLimitStatus::Rejected);
        assert_eq!(by_native["five_hour"].utilization, Some(1.0));
        assert_eq!(by_native["seven_day"].status, RateLimitStatus::Rejected);
        assert_eq!(by_native["seven_day"].utilization, Some(0.92));
        assert_eq!(by_native["seven_day_opus"].status, RateLimitStatus::AllowedWarning);
        assert_eq!(by_native["seven_day_sonnet"].status, RateLimitStatus::Allowed);
        assert_eq!(by_native["seven_day_haiku"].status, RateLimitStatus::Rejected);
        assert_eq!(by_native["seven_day_haiku"].utilization, None);

        // Verify RuntimeLimitSummary has account-wide 5h & weekly, BOTH limited=true.
        assert_eq!(parsed.limits.len(), 2);
        assert_eq!(parsed.limits[0].window, LimitWindowKind::FiveHour);
        assert_eq!(parsed.limits[0].remaining, Some(0.0));
        assert_eq!(parsed.limits[0].reset_at, Some(reset_ms));
        assert!(parsed.limits[0].limited);
        assert_eq!(parsed.limits[1].window, LimitWindowKind::Weekly);
        assert!((parsed.limits[1].remaining.unwrap() - 0.08).abs() < 1e-9);
        assert!(parsed.limits[1].limited);

        // Verify structured RuntimeQuotaGroup list: default + 5 families + 1 model_scoped = 7.
        assert_eq!(parsed.quota_groups.len(), 7);
        assert_eq!(parsed.quota_groups[0].key, "default");
        assert_eq!(parsed.quota_groups[0].label, None);
        assert_eq!(parsed.quota_groups[0].windows.len(), 2);
        assert!(parsed.quota_groups[0].windows[0].limited);
        assert!(parsed.quota_groups[0].windows[1].limited);

        let opus_group = parsed
            .quota_groups
            .iter()
            .find(|g| g.key == "opus")
            .unwrap();
        assert_eq!(opus_group.label.as_deref(), Some("Claude Opus"));
        assert!(!opus_group.windows[0].limited);
        assert!((opus_group.windows[0].remaining.unwrap() - 0.12).abs() < 1e-9);

        let haiku_group = parsed
            .quota_groups
            .iter()
            .find(|g| g.key == "haiku")
            .unwrap();
        assert!(haiku_group.windows[0].limited);
        assert_eq!(haiku_group.windows[0].remaining, None);

        let scoped_group = parsed
            .quota_groups
            .iter()
            .find(|g| g.key == "custom-beta")
            .unwrap();
        assert_eq!(scoped_group.label.as_deref(), Some("Custom Beta"));
        assert!(scoped_group.windows[0].limited);
        assert_eq!(scoped_group.windows[0].remaining, Some(0.0));
    }

    #[test]
    fn pricing_table_handles_claude_codex_gemini_long_context_and_disjoint_input() {
        // Gemini prefix matching (longest prefix wins so flash-lite never collapses to flash).
        assert_eq!(
            price_for("gemini-2.5-pro-preview-06-05"),
            price_for("gemini-2.5-pro")
        );
        assert_eq!(
            price_for("gemini-2.5-flash-lite-preview"),
            price_for("gemini-2.5-flash-lite")
        );
        assert_eq!(
            price_for("gemini-4-hydrogen-tiered-high"),
            price_for("gemini-4-hydrogen")
        );
        assert!(price_for("gemini-unknown-99").is_none());

        // Antigravity Claude variants hit Claude list prices.
        assert_eq!(
            price_for("antigravity/claude-opus-5-5"),
            price_for("claude-opus-5-5")
        );
        assert_eq!(
            price_for("claude-opus-5-5-thinking"),
            price_for("claude-opus-5-5")
        );
        assert_eq!(
            price_for("claude-sonnet-4.6-thinking"),
            price_for("claude-sonnet-4-6")
        );
        assert!(price_for("claude-sonnet-5-12").is_none());

        // Long context threshold (> 200k prompt on gemini-3-pro).
        let short_req = RequestTokens {
            input: 200_000,
            output: 100_000,
            ..Default::default()
        };
        assert!(!is_long_context("gemini-3-pro", &short_req));
        assert!((request_cost("gemini-3-pro", &short_req).unwrap() - 1.6).abs() < 1e-10);

        let long_req = RequestTokens {
            input: 300_000,
            output: 100_000,
            ..Default::default()
        };
        assert!(is_long_context("gemini-3-pro", &long_req));
        assert!((request_cost("gemini-3-pro", &long_req).unwrap() - 3.0).abs() < 1e-10);

        // Inclusive vs disjoint input in estimate_usage_bucket_usd:
        // claude-opus-5-5: $4 in, $20 out, $0.20 read, $5 write (1.25x).
        let inclusive = estimate_usage_bucket_usd(
            "claude-opus-5-5",
            (3 * MILLION) as f64,
            MILLION as f64,
            MILLION as f64,
            MILLION as f64,
        )
        .unwrap();
        assert!((inclusive - (4.0 + 20.0 + 0.2 + 5.0)).abs() < 1e-10);

        let disjoint = estimate_usage_bucket_usd_with_input(
            "claude-opus-5-5",
            MILLION as f64,
            0.0,
            (2 * MILLION) as f64,
            MILLION as f64,
            BucketInput::Uncached,
        )
        .unwrap();
        assert!((disjoint - (4.0 + 0.4 + 5.0)).abs() < 1e-10);
        let disjoint_large = estimate_usage_bucket_usd_with_input(
            "claude-opus-5-5",
            (3 * MILLION) as f64,
            0.0,
            MILLION as f64,
            MILLION as f64,
            BucketInput::Uncached,
        )
        .unwrap();
        assert!((disjoint_large - (12.0 + 0.2 + 5.0)).abs() < 1e-10);
        assert_eq!(
            estimate_usage_bucket_usd("gpt-6-astra", 1.0, 0.0, 2_000_000.0, 0.0),
            Some(2.0)
        );

        // Negative / NaN clamps cleanly to 0.
        assert_eq!(
            estimate_usage_bucket_usd("claude-opus-5-5", -500.0, f64::NAN, -100.0, 0.0),
            Some(0.0)
        );

        // Gemini cache writes use 1x input (no 1.25x surcharge).
        let gem = estimate_usage_bucket_usd(
            "gemini-2.5-pro",
            (2 * MILLION) as f64,
            MILLION as f64,
            MILLION as f64,
            MILLION as f64,
        )
        .unwrap();
        assert!((gem - (0.125 + 1.25 + 10.0)).abs() < 1e-10);

        let savings =
            estimate_cache_savings_usd("gemini-2.5-pro", MILLION as f64, MILLION as f64).unwrap();
        assert!((savings - (1.25 - 0.125)).abs() < 1e-10);

        // Fast mode pricing with long context, which OpenAI publishes and Haiku 5.5 does not have.
        let codex_long = RequestTokens {
            input: 300_000,
            output: 100_000,
            fast: true,
            ..Default::default()
        };
        let astra63 = measured_request_cost("gpt-6.3-astra", &codex_long, Some(RequestSpeed::Fast), true);
        assert!(astra63.cost_usd.is_some());
        assert!(astra63.fast_extra_usd.unwrap() > 0.0);
        // 300K at $32 and 100K at $120.
        let astra62 = measured_request_cost("gpt-6.2-astra", &codex_long, Some(RequestSpeed::Fast), true);
        assert!((astra62.cost_usd.unwrap() - 21.6).abs() < 1e-9);
        let haiku = measured_request_cost("claude-haiku-5-5", &codex_long, Some(RequestSpeed::Fast), true);
        assert!(haiku.cost_usd.is_none());

        let each = RequestTokens { input: 100_000, cache_read: 100_000, output: 100_000, ..Default::default() };
        for (model, usd) in [
            ("claude-opus-5-6", 2.42),
            ("claude-sonnet-5-6", 1.21),
            ("gpt-5.6-sol", 3.55),
            ("gemini-3.7-flash-preview", 0.4575),
            ("gemini-3.5-flash-lite", 0.283),
        ] {
            assert!((request_cost(model, &each).unwrap() - usd).abs() < 1e-9, "{model}");
        }
    }

    #[test]
    fn claude_and_codex_log_parsers_match_ts_behavior_and_keep_unpriced_models() {
        // Claude: gateway write without TTL split bills as 1h write; unpriced public model kept!
        let mut cctx = ClaudeFileContext::default();
        let owner_line = json!({
            "type": "session-owner",
            "accountUuid": "uuid-1234",
            "sessionId": "sess-1"
        })
        .to_string();
        let owner = parse_claude_line(&owner_line, &mut cctx);
        assert!(owner.session_owner.is_some());

        let assistant_line = json!({
            "type": "assistant",
            "sessionId": "sess-1",
            "cwd": "/repo/app",
            "timestamp": "2026-11-25T08:00:00Z",
            "message": {
                "id": "msg_1",
                "model": "claude-opus-4-1",
                "content": [{ "type": "text", "text": "must never leak" }],
                "usage": {
                    "input_tokens": 100,
                    "cache_creation_input_tokens": 500,
                    "output_tokens": 50
                }
            }
        })
        .to_string();
        let parsed = parse_claude_line(&assistant_line, &mut cctx);
        let ev = parsed.usage.unwrap();
        assert_eq!(ev.model, "claude-opus-4-1");
        assert_eq!(ev.public_model.as_deref(), Some("claude-opus-4-1"));
        assert!(price_for(&ev.model).is_none()); // unpriced, yet KEPT!
        assert_eq!(ev.cache_write_5m, 0);
        assert_eq!(ev.cache_write_1h, 500);
        assert!(is_local_account_id(&ev.account));

        // Claude split cache writes & synthetic ignored.
        let split_line = json!({
            "type": "assistant",
            "sessionId": "sess-1",
            "cwd": "/repo/app",
            "timestamp": "2026-11-25T08:01:00Z",
            "message": {
                "id": "msg_2",
                "model": "anthropic/claude-sonnet-4-6-20260217",
                "usage": {
                    "input_tokens": 10,
                    "cache_creation_input_tokens": 500,
                    "cache_creation": {
                        "ephemeral_5m_input_tokens": 200,
                        "ephemeral_1h_input_tokens": 300
                    },
                    "output_tokens": 20
                }
            }
        })
        .to_string();
        let ev2 = parse_claude_line(&split_line, &mut cctx).usage.unwrap();
        assert_eq!(ev2.model, "claude-sonnet-4-6");
        assert_eq!(ev2.cache_write_5m, 200);
        assert_eq!(ev2.cache_write_1h, 300);

        let synthetic = json!({
            "type": "assistant",
            "timestamp": "2026-11-25T08:02:00Z",
            "message": { "id": "msg_3", "model": "<synthetic>", "usage": { "input_tokens": 1 } }
        })
        .to_string();
        assert!(parse_claude_line(&synthetic, &mut cctx).usage.is_none());

        // Codex: inclusive input subtracts cached once; restarts fall back to last_token_usage;
        // unpriced gpt-5.4 is kept with public_model = Some("gpt-5.4").
        let mut xctx = CodexFileContext::default();
        let meta = json!({
            "type": "session_meta",
            "payload": {
                "id": "thr_codex_1",
                "cwd": "/repo/codex",
                "model_provider": "openai",
                "creator_user_id": "usr_1",
                "creator_account_id": "ws_1"
            }
        })
        .to_string();
        let meta_res = parse_codex_line(&meta, &mut xctx);
        assert!(meta_res.codex_account.is_some());

        let turn = json!({
            "type": "turn_context",
            "payload": { "model": "gpt-5.4", "turn_id": "t1" }
        })
        .to_string();
        parse_codex_line(&turn, &mut xctx);

        let tc1 = json!({
            "type": "event_msg",
            "timestamp": "2026-11-25T08:10:00Z",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": { "input_tokens": 1000, "cached_input_tokens": 600, "output_tokens": 100, "reasoning_output_tokens": 20 },
                    "last_token_usage": { "input_tokens": 1000, "cached_input_tokens": 600, "output_tokens": 100, "reasoning_output_tokens": 20 }
                }
            }
        })
        .to_string();
        let xev1 = parse_codex_line(&tc1, &mut xctx).usage.unwrap();
        assert_eq!(xev1.model, "gpt-5.4");
        assert_eq!(xev1.public_model.as_deref(), Some("gpt-5.4"));
        assert_eq!(xev1.input, 400); // uncached = 1000 - 600
        assert_eq!(xev1.cache_read, 600);
        assert_eq!(xev1.output, 100);
        assert_eq!(xev1.reasoning, 20);

        // Twin token_usage_record for same request must be deduplicated cleanly.
        let twin = json!({
            "type": "token_usage_record",
            "timestamp": "2026-11-25T08:10:00Z",
            "payload": {
                "thread_id": "thr_codex_1",
                "turn_id": "t1",
                "service_tier": "priority",
                "usage": { "input_tokens": 1000, "cached_input_tokens": 600, "output_tokens": 100, "reasoning_output_tokens": 20 },
                "thread_token_usage": { "input_tokens": 1000, "cached_input_tokens": 600, "output_tokens": 100, "reasoning_output_tokens": 20 }
            }
        })
        .to_string();
        let twin_res = parse_codex_line(&twin, &mut xctx);
        assert!(twin_res.usage.is_none());
        assert_eq!(
            twin_res.speed_correction.unwrap().speed,
            Some(RequestSpeed::Fast)
        );
    }

    #[test]
    fn incremental_scanner_and_read_usage_summary_wire_compliance_including_agy_turns() {
        let dir = tempdir().unwrap();
        let claude_root = dir.path().join("claude_projects/proj_a");
        let codex_root = dir.path().join("codex_sessions/2026/11/25");
        fs::create_dir_all(&claude_root).unwrap();
        fs::create_dir_all(&codex_root).unwrap();

        let claude_log = claude_root.join("sess1.jsonl");
        let claude_content = format!(
            "{}\n{}\n{}\n{}\n",
            json!({ "type": "session-owner", "accountUuid": "claude-acct-1", "sessionId": "sess1" }),
            json!({
                "type": "assistant", "sessionId": "sess1", "cwd": "/work/proj", "timestamp": "2026-11-25T09:15:00Z",
                "message": {
                    "id": "m_claude_1", "model": "claude-sonnet-4-6",
                    "usage": { "input_tokens": 1000, "cache_read_input_tokens": 2000, "cache_creation_input_tokens": 500, "output_tokens": 400 }
                }
            }),
            // Duplicate message block in same session must be deduped!
            json!({
                "type": "assistant", "sessionId": "sess1", "cwd": "/work/proj", "timestamp": "2026-11-25T09:15:01Z",
                "message": {
                    "id": "m_claude_1", "model": "claude-sonnet-4-6",
                    "usage": { "input_tokens": 1000, "cache_read_input_tokens": 2000, "cache_creation_input_tokens": 500, "output_tokens": 400 }
                }
            }),
            // Unpriced Claude model must remain counted in totals & modelBreakdown!
            json!({
                "type": "assistant", "sessionId": "sess1", "cwd": "/work/proj", "timestamp": "2026-11-25T09:16:00Z",
                "message": {
                    "id": "m_claude_unpriced", "model": "claude-opus-4-1",
                    "usage": { "input_tokens": 300, "output_tokens": 100 }
                }
            }),
        );
        fs::write(&claude_log, claude_content).unwrap();

        let codex_log = codex_root.join("rollout-1.jsonl");
        let codex_content = format!(
            "{}\n{}\n{}\n",
            json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex_t1", "cwd": "/work/proj", "model_provider": "openai",
                    "creator_user_id": "u1", "creator_account_id": "a1"
                }
            }),
            json!({ "type": "turn_context", "payload": { "model": "gpt-6.2-sol" } }),
            json!({
                "type": "event_msg", "timestamp": "2026-11-25T09:20:00Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 10000, "cached_input_tokens": 4000, "output_tokens": 1000, "reasoning_output_tokens": 200 },
                        "last_token_usage": { "input_tokens": 10000, "cached_input_tokens": 4000, "output_tokens": 1000, "reasoning_output_tokens": 200 }
                    }
                }
            }),
        );
        fs::write(&codex_log, codex_content).unwrap();

        let roots = UsageScanRoots {
            claude_projects: vec![dir.path().join("claude_projects")],
            codex_sessions: vec![dir.path().join("codex_sessions")],
            agy_conversations: vec![],
        };

        // Record official ACP turn usage for Antigravity (Gemini + Claude models!).
        let at_ms = parse_rfc3339_ms("2026-11-25T09:30:00Z").unwrap();
        let ledger = TurnUsageLedger::new();
        ledger.record(RecordedTurnUsage {
            runtime: RuntimeId::Agy,
            thread_id: "thr_agy_1".into(),
            native_session_id: None,
            model: Some("gemini-3.1-pro-preview".into()),
            ts_ms: parse_rfc3339_ms("2026-11-25T09:25:00Z").unwrap(),
            input_tokens: 500_000,
            output_tokens: 100_000,
            cached_tokens: 100_000,
            cache_write_tokens: 0,
            input_includes_cached: false,
        });
        ledger.record(RecordedTurnUsage {
            runtime: RuntimeId::Agy,
            thread_id: "thr_agy_2".into(),
            native_session_id: None,
            model: Some("claude-opus-5-5-thinking".into()),
            ts_ms: parse_rfc3339_ms("2026-11-25T09:26:00Z").unwrap(),
            input_tokens: 200_000,
            output_tokens: 50_000,
            cached_tokens: 0,
            cache_write_tokens: 0,
            input_includes_cached: false,
        });

        let secret = [7u8; 32];
        let active_accounts = HashMap::new();
        let mut scanner = UsageHistoryScanner::new();

        // First scan parses both JSONL files from disk.
        let out1 = scan_v1_usage_history(
            &mut scanner,
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &ledger.snapshot(),
                active_accounts: &active_accounts,
                live_rate_limits: &[],
                account_key_secret: &secret,
                now_ms: at_ms,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[],
            },
        );
        assert_eq!(out1.stats.files, 2);
        assert_eq!(out1.stats.parsed_files, 2);
        assert_eq!(out1.stats.cached_files, 0);
        assert_eq!(out1.stats.duplicates, 1);

        // Second scan with unchanged (mtime, size) hits cache with ZERO bytes read!
        let out2 = scan_v1_usage_history(
            &mut scanner,
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &ledger.snapshot(),
                active_accounts: &active_accounts,
                live_rate_limits: &[],
                account_key_secret: &secret,
                now_ms: at_ms,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[],
            },
        );
        assert_eq!(out2.stats.files, 2);
        assert_eq!(out2.stats.parsed_files, 0);
        assert_eq!(out2.stats.cached_files, 2);
        assert_eq!(out2.stats.bytes_read, 0);
        assert_eq!(out1.inventory_usage, out2.inventory_usage);

        // Validate exact `readUsageSummary` wire schema compliance!
        let wire_json = serde_json::to_value(&out1.inventory_usage).unwrap();
        validate_usage_summary_wire(&wire_json, at_ms)
            .expect("inventory.usage must pass readUsageSummary schema validation");

        // Verify primary contains claude & codex (2 accounts), and `native` carries `agy`!
        assert_eq!(out1.inventory_usage.accounts.len(), 2);
        let native = out1
            .inventory_usage
            .native
            .as_ref()
            .expect("agy rows must split into native");
        assert!(native.accounts.is_empty());
        let agy_day = &native.history.as_ref().unwrap().days[0];
        assert_eq!(agy_day.runtime, RuntimeId::Agy);
        assert_eq!(agy_day.requests, 2);
        assert_eq!(agy_day.unpriced, 0);
        // Gemini 3.1 pro long context (600k prompt > 200k): 0.5M*4 + 0.1M*0.4 + 0.1M*18 = 2 + 0.04 + 1.8 = 3.84
        // Claude opus 5.5 thinking: 0.2M*4 + 0.05M*20 = 0.8 + 1.0 = 1.80 -> total = 5.64
        assert!((agy_day.cost_usd - 5.64).abs() < 1e-9);

        // Verify unpriced Claude model was NOT dropped from Claude totals!
        let claude_day = out1
            .inventory_usage
            .history
            .as_ref()
            .unwrap()
            .days
            .iter()
            .find(|d| d.runtime == RuntimeId::Claude)
            .unwrap();
        assert_eq!(claude_day.requests, 2);
        assert_eq!(claude_day.unpriced, 1);
        assert_eq!(claude_day.input, 1000 + 2000 + 500 + 300);

        // Verify per-runtime `turnUsage` for `agy` includes both thread rows + empty-thread daily total!
        let agy_turns = out1.runtime_turn_usage.get(&RuntimeId::Agy).unwrap();
        assert_eq!(agy_turns.len(), 3);
        let daily_total = agy_turns.iter().find(|r| r.thread.is_empty()).unwrap();
        assert_eq!(daily_total.day, "2026-11-25");
        assert_eq!(daily_total.input, 800_000);
        assert_eq!(daily_total.output, 150_000);
        assert_eq!(daily_total.cached, 100_000);
    }

    #[test]
    fn the_runtimes_added_later_have_a_part_of_their_own() {
        let at_ms = parse_rfc3339_ms("2026-11-25T09:30:00Z").unwrap();
        let ledger = TurnUsageLedger::new();
        for (runtime, model) in [
            (RuntimeId::Agy, "gemini-3.1-pro-preview"),
            (RuntimeId::Grok, "grok-4.7-build"),
            (RuntimeId::Dsh, r#"["deepseek","deepseek-v4.1-flash"]"#),
            (RuntimeId::Devin, "swe-1.7"),
            (RuntimeId::Devin, "private-deployment"),
        ] {
            ledger.record(RecordedTurnUsage {
                runtime,
                thread_id: format!("thr_{model}"),
                native_session_id: None,
                model: Some(model.into()),
                ts_ms: at_ms - 60_000,
                input_tokens: 700,
                output_tokens: 50,
                cached_tokens: 200,
                cache_write_tokens: 0,
                input_includes_cached: true,
            });
        }
        let out = scan_v1_usage_history(
            &mut UsageHistoryScanner::new(),
            &V1UsageScanInput {
                roots: &UsageScanRoots { claude_projects: vec![], codex_sessions: vec![], agy_conversations: vec![] },
                recorded_turns: &ledger.snapshot(),
                active_accounts: &HashMap::new(),
                live_rate_limits: &[],
                account_key_secret: &[7u8; 32],
                now_ms: at_ms,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[],
            },
        );
        validate_usage_summary_wire(&serde_json::to_value(&out.inventory_usage).unwrap(), at_ms).unwrap();
        let days = |part: &UsageSummary| -> Vec<(RuntimeId, u64, u64, u64)> {
            part.history.as_ref().unwrap().days.iter().map(|d| (d.runtime, d.input, d.output, d.requests)).collect()
        };
        assert_eq!(days(&out.inventory_usage), []);
        assert_eq!(days(out.inventory_usage.native.as_ref().unwrap()), [(RuntimeId::Agy, 700, 50, 1)]);
        let more = out.inventory_usage.more.as_ref().unwrap();
        let mut rows = days(more);
        rows.sort();
        assert_eq!(rows, [(RuntimeId::Grok, 700, 50, 1), (RuntimeId::Dsh, 700, 50, 1), (RuntimeId::Devin, 1400, 100, 2)]);
        // A name that no public model has stays on the machine.
        let mut models: Vec<&str> = more.model_breakdown.as_ref().unwrap().days.iter().map(|row| row.model.as_str()).collect();
        models.sort_unstable();
        assert_eq!(models, ["deepseek-v4.1-flash", "grok-4.7-build", "swe-1.7"]);
        for runtime in [RuntimeId::Grok, RuntimeId::Dsh, RuntimeId::Devin] {
            let turns = &out.runtime_turn_usage[&runtime];
            assert!(turns.iter().any(|row| row.thread.is_empty() && row.cached >= 200), "{runtime:?}");
        }
    }

    #[test]
    fn bounded_line_streamer_skips_oversized_lines_without_unbounded_ram() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("huge_line.jsonl");
        let huge = format!("{{\"type\":\"user\",\"text\":\"{}\"}}", "x".repeat(4096));
        let valid = json!({
            "type": "assistant", "sessionId": "s", "cwd": "/p", "timestamp": "2026-11-25T09:00:00Z",
            "message": { "id": "m_ok", "model": "claude-sonnet-4-6", "usage": { "input_tokens": 42, "output_tokens": 8 } }
        })
        .to_string();
        fs::write(&file, format!("{huge}\n{valid}\n")).unwrap();

        let mut scanner = UsageHistoryScanner::with_max_line_bytes(512);
        let roots = UsageScanRoots {
            claude_projects: vec![dir.path().to_path_buf()],
            codex_sessions: vec![],
            agy_conversations: vec![],
        };
        let (events, _, stats) = scanner.scan(&roots, None);
        assert_eq!(stats.parsed_files, 1);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].input, 42);
    }

    #[tokio::test]
    async fn usage_source_store_add_refresh_persist_remove_and_validation() {
        let dir = tempdir().unwrap();
        let store = UsageSourceStore::open(dir.path()).unwrap();

        // Reject non-loopback plain HTTP, hidden runtimes, forbidden headers, empty fields.
        assert_eq!(
            store
                .add_source(
                    "bad1",
                    AddUsageSourceInput {
                        url: "http://example.com/usage".into(),
                        runtime: "all".into(),
                        header: None,
                        key: String::new(),
                        fields: BTreeMap::from([("balance".into(), "balance".into())]),
                    }
                )
                .unwrap_err()
                .reason_code(),
            "invalid"
        );
        assert_eq!(
            store
                .add_source(
                    "bad2",
                    AddUsageSourceInput {
                        url: "https://example.com/usage".into(),
                        runtime: "opencode".into(), // hidden runtime rejected in V1!
                        header: None,
                        key: String::new(),
                        fields: BTreeMap::from([("balance".into(), "balance".into())]),
                    }
                )
                .unwrap_err()
                .reason_code(),
            "invalid"
        );
        assert_eq!(
            store
                .add_source(
                    "bad3",
                    AddUsageSourceInput {
                        url: "https://example.com/usage".into(),
                        runtime: "claude".into(),
                        header: Some("Cookie".into()),
                        key: "secret".into(),
                        fields: BTreeMap::from([("balance".into(), "balance".into())]),
                    }
                )
                .unwrap_err()
                .reason_code(),
            "invalid"
        );

        // Add a valid loopback source with query string + custom header.
        let added = store
            .add_source(
                "src_local",
                AddUsageSourceInput {
                    url: "http://127.0.0.1:8080/stats?secret=1".into(),
                    runtime: "claude".into(),
                    header: Some("X-Api-Key".into()),
                    key: "secret-token".into(),
                    fields: BTreeMap::from([
                        ("used".into(), "data.used".into()),
                        ("limit".into(), "data.limit".into()),
                        ("reset".into(), "data.reset".into()),
                    ]),
                },
            )
            .unwrap();
        // Private query string never leaks into report.host!
        assert_eq!(added.host, "127.0.0.1:8080");
        assert!(added.values.is_empty());

        // Idempotent add returns existing report without error.
        let dup = store
            .add_source(
                "src_local",
                AddUsageSourceInput {
                    url: "https://other.example/ignored".into(),
                    runtime: "codex".into(),
                    header: None,
                    key: String::new(),
                    fields: BTreeMap::from([("balance".into(), "balance".into())]),
                },
            )
            .unwrap();
        assert_eq!(dup.host, "127.0.0.1:8080");

        let now = parse_rfc3339_ms("2026-12-01T12:00:00Z").unwrap();
        let refreshed = store
            .refresh_source_with_fetcher("src_local", now, &[], |url, header, key| async move {
                assert_eq!(url, "http://127.0.0.1:8080/stats?secret=1");
                assert_eq!(header, "X-Api-Key");
                assert_eq!(key, "secret-token");
                Ok(json!({
                    "data": {
                        "used": 12.5,
                        "limit": 100,
                        "reset": "2026-12-01T18:00:00Z"
                    }
                }))
            })
            .await
            .unwrap();
        assert_eq!(refreshed.error, None);
        assert_eq!(refreshed.at, Some(now));
        assert_eq!(refreshed.values.get("used"), Some(&12.5));
        assert_eq!(refreshed.values.get("limit"), Some(&100.0));
        assert_eq!(
            refreshed.values.get("reset"),
            Some(&(parse_rfc3339_ms("2026-12-01T18:00:00Z").unwrap() as f64))
        );

        // Disabled runtime refuses manual refresh with `unavailable`.
        let disabled_err = store
            .refresh_source_with_fetcher("src_local", now + 1000, &["claude".to_owned()], |_, _, _| async {
                unreachable!("disabled runtime must not invoke fetcher")
            })
            .await
            .unwrap_err();
        assert_eq!(disabled_err.reason_code(), "unavailable");

        // Failed refresh retains last good values and records sanitized error!
        let failed = store
            .refresh_source_with_fetcher("src_local", now + 2000, &[], |_, _, _| async {
                Err("HTTP 503".to_owned())
            })
            .await
            .unwrap();
        assert_eq!(failed.values.get("used"), Some(&12.5));
        assert_eq!(failed.at, Some(now));
        assert_eq!(failed.error.as_deref(), Some("HTTP 503"));

        // Persistence across reload from `<bosun_home>/usage-sources.json`.
        let reopened = UsageSourceStore::open(dir.path()).unwrap();
        assert_eq!(reopened.reports(), vec![failed]);

        // Enforce max 16 sources (`too_large`).
        for i in 1..MAX_USAGE_SOURCES {
            reopened
                .add_source(
                    &format!("src_{i:02}"),
                    AddUsageSourceInput {
                        url: format!("https://api{i}.example/usage"),
                        runtime: "all".into(),
                        header: None,
                        key: String::new(),
                        fields: BTreeMap::from([("balance".into(), "balance".into())]),
                    },
                )
                .unwrap();
        }
        assert_eq!(
            reopened
                .add_source(
                    "src_overflow",
                    AddUsageSourceInput {
                        url: "https://overflow.example/usage".into(),
                        runtime: "all".into(),
                        header: None,
                        key: String::new(),
                        fields: BTreeMap::from([("balance".into(), "balance".into())]),
                    },
                )
                .unwrap_err()
                .reason_code(),
            "too_large"
        );

        // Remove source and verify persistence.
        reopened.remove_source("src_local").unwrap();
        assert!(!reopened.reports().iter().any(|r| r.id == "src_local"));
        let reopened2 = UsageSourceStore::open(dir.path()).unwrap();
        assert!(!reopened2.reports().iter().any(|r| r.id == "src_local"));
    }

    #[test]
    fn http1_response_parser_handles_plain_chunked_status_and_size_caps() {
        let ok_plain = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"used\":5}";
        assert_eq!(parse_http1_response(ok_plain).unwrap(), br#"{"used":5}"#);

        let ok_chunked =
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"a\":1\r\n1\r\n}\r\n0\r\n\r\n";
        assert_eq!(parse_http1_response(ok_chunked).unwrap(), br#"{"a":1}"#);

        // Redirects (302) and server errors (503) are rejected with `HTTP <status>`.
        let redirect = b"HTTP/1.1 302 Found\r\nLocation: https://evil.invalid\r\n\r\n";
        assert_eq!(parse_http1_response(redirect).unwrap_err(), "HTTP 302");

        let huge_body = format!(
            "HTTP/1.1 200 OK\r\n\r\n{}",
            "x".repeat(MAX_USAGE_SOURCE_RESPONSE_BYTES + 1)
        );
        assert_eq!(parse_http1_response(huge_body.as_bytes()).unwrap_err(), "响应过大");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_quota_binds_only_a_fresh_verified_login_without_cli_uuid() {
        let dir = tempdir().unwrap();
        let config = dir.path().join(".claude.json");
        let binary = dir.path().join("fixture");
        let login = |uuid: &str, email: &str| json!({
            "oauthAccount": {"accountUuid":uuid, "emailAddress":email}
        }).to_string();
        let auth = login("stable", "QA@EXAMPLE.COM");
        let key = account_id(RuntimeId::Claude, &claude_account_key("stable"));
        let cli = json!({"email":"qa@example.com","apiProvider":"firstParty"});
        let configure = |account: Value, after_init: &str| {
            fs::write(&config, &auth).unwrap();
            let init = json!({"type":"control_response","response":{
                "request_id":"bosun_usage_init","subtype":"success","response":{"account":account}
            }});
            let usage = json!({"type":"control_response","response":{
                "request_id":"bosun_usage_get","subtype":"success","response":{
                    "rate_limits_available":true,
                    "rate_limits":{
                        "five_hour":{"utilization":2,"resets_at":"2099-01-01T00:00:00Z"},
                        "seven_day":{"utilization":74,"resets_at":"2099-01-02T00:00:00Z"},
                        "seven_day_fable":{"utilization":95,"resets_at":"2099-01-02T00:00:00Z"}
                    }
                }
            }});
            crate::test_program::write(&binary, format!(
                "#!/bin/sh\nread init\necho '{init}'\nread usage || exit 0\n{after_init}\necho '{usage}'\n"
            )).unwrap();
        };

        configure(cli.clone(), ":");
        let old = probe_claude_usage(&binary, None, 5).await.unwrap();
        assert!(old.account_id.is_none() && !old.limits.is_empty());
        let store = UsageStore::open_in_memory().unwrap();
        let rt = RuntimeId::Claude;
        store.save_quota_good(rt, "", &old.quota_groups, old.observed_at).unwrap();
        assert_ne!(store.load_quota(rt).unwrap().unwrap().account_key, key);
        let (current, from_disk) = probe_local_claude_usage(&binary, &config, 5).await.unwrap();
        assert!(from_disk);
        assert_eq!(current.account_id.as_ref(), Some(&key));
        assert_eq!(current.limits.len(), 2);
        assert!(current.observations.iter().all(|o| o.account == key));
        assert_eq!(current.quota_groups[0].windows[0].remaining, Some(0.98));
        assert_eq!(current.quota_groups[0].windows[1].remaining, Some(0.26));
        assert!(current.quota_groups.iter().any(|g| g.key == "fable"));
        store.save_quota_good(rt, current.account_id.as_deref().unwrap(), &current.quota_groups, current.observed_at).unwrap();
        store.save_bound_limits(rt, current.account_id.as_deref(), &current.limits, current.observed_at).unwrap();
        let stored = store.load_quota(rt).unwrap().unwrap();
        assert_eq!(stored.account_key, key);
        assert_eq!(store.load_bound_limits(rt).unwrap().account_id.as_ref(), Some(&key));

        for invalid in [
            json!({"email":"other@example.com","apiProvider":"firstParty"}),
            json!({"email":"qa@example.com","apiProvider":"other"}),
            json!({"email":"qa@example.com","apiProvider":"firstParty","accountUuid":"different"}),
            json!({"apiProvider":"firstParty"}),
            json!({"email":"qa@example.com"}),
        ] {
            configure(invalid, ":");
            let (mismatch, _) = probe_local_claude_usage(&binary, &config, 5).await.unwrap();
            assert!(mismatch.account_id.is_none());
            assert!(mismatch.limits.is_empty() && mismatch.quota_groups.is_empty());
        }
        configure(cli, &format!("echo '{}' > '{}'", login("new-login", "qa@example.com"), config.display()));
        assert!(probe_local_claude_usage(&binary, &config, 5).await.is_err());
        assert_ne!(read_claude_identity(&config).unwrap().id, stored.account_key);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_claude_usage_speaks_control_request_initialize_and_get_usage() {

        let dir = tempdir().unwrap();
        let mock_claude = dir.path().join("mock-claude");
        let argv_file = dir.path().join("argv.txt");
        let script = format!(
            r#"#!/bin/sh
printf '%s\n' "$@" > "{}"
read line1
echo '{{"type":"control_response","response":{{"request_id":"bosun_usage_init","subtype":"success","response":{{"account":{{"email":"dev@example.com","apiProvider":"firstParty","subscriptionType":"max","accountUuid":"uuid-probe-1"}},"models":[{{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus"}},{{"value":"sonnet","resolvedModel":"claude-sonnet-5-5","displayName":"Sonnet"}}]}}}}}}'
read line2
echo '{{"type":"control_response","response":{{"request_id":"bosun_usage_get","subtype":"success","response":{{"subscription_type":"max","rate_limits_available":true,"rate_limits":{{"five_hour":{{"utilization":100,"resets_at":"2099-01-01T05:00:00Z","status":"allowed"}},"seven_day":{{"utilization":40,"resets_at":"2099-01-07T00:00:00Z"}},"seven_day_opus":{{"utilization":75,"resets_at":"2099-01-07T00:00:00Z"}}}}}}}}}}'
"#,
            argv_file.display()
        );
        crate::test_program::write(&mock_claude, script).unwrap();

        let res = probe_claude_usage(&mock_claude, Some("DEV@example.com"), 5)
            .await
            .unwrap();
        let recorded_args: Vec<String> = fs::read_to_string(&argv_file)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        assert!(
            !recorded_args.iter().any(|a| a == "--bare"),
            "probe_claude_usage must never pass --bare (which disables OAuth/keychain): {recorded_args:?}"
        );
        assert!(recorded_args.iter().any(|a| a == "--tools="));
        assert!(recorded_args.iter().any(|a| a == "--setting-sources="));
        assert!(recorded_args.iter().any(|a| a == "{\"disableAllHooks\":true}"));
        assert!(recorded_args.iter().any(|a| a == "--no-session-persistence"));
        assert!(recorded_args.iter().any(|a| a == "--strict-mcp-config"));
        // The list that comes with the usage has the same models as the one asked for alone.
        let models: Vec<_> = res.models.iter().flatten().map(|model| model.id.as_str()).collect();
        assert_eq!(models, ["opus", "claude-opus-5-6", "sonnet", "claude-sonnet-5-6"]);
        assert!(res.rate_limits_available);
        assert_eq!(res.plan.as_deref(), Some("max"));
        assert_eq!(res.account_email.as_deref(), Some("dev@example.com"));
        assert!(res.account_id.as_deref().is_some_and(is_local_account_id));
        assert!(!res.rate_limited);

        // 5h is 100% utilized => limited: true!
        assert_eq!(res.limits.len(), 2);
        assert_eq!(res.limits[0].window, LimitWindowKind::FiveHour);
        assert!(res.limits[0].limited);
        assert_eq!(res.limits[0].remaining, Some(0.0));
        assert_eq!(res.limits[1].window, LimitWindowKind::Weekly);
        assert!(!res.limits[1].limited);
        assert!((res.limits[1].remaining.unwrap() - 0.6).abs() < 1e-9);

        // Structured quota_groups has default + opus family!
        assert_eq!(res.quota_groups.len(), 2);
        assert_eq!(res.quota_groups[0].key, "default");
        assert_eq!(res.quota_groups[1].key, "opus");
        assert_eq!(res.quota_groups[1].label.as_deref(), Some("Claude Opus"));
        assert!((res.quota_groups[1].windows[0].remaining.unwrap() - 0.25).abs() < 1e-9);

        // Mismatched email skips get_usage cleanly.
        let mismatch = probe_claude_usage(&mock_claude, Some("other@example.com"), 5)
            .await
            .unwrap();
        assert!(!mismatch.rate_limits_available);
        assert!(mismatch.limits.is_empty());
    }

    #[test]
    fn command_parsers_enforce_exact_fields_and_deadlines() {
        let now = 1_734_000_000_000i64;
        assert_eq!(
            parse_usage_history_import_command(
                &json!({ "op": "usage_history_import", "expiresAt": now + 30_000 }),
                now
            ),
            Ok(UsageHistoryImportCommand {
                expires_at: now + 30_000
            })
        );
        assert_eq!(
            parse_usage_history_import_command(
                &json!({ "op": "usage_history_import", "expiresAt": now - 1 }),
                now
            ),
            Err(CommandRejection::Expired)
        );
        assert_eq!(
            parse_usage_history_import_command(
                &json!({ "op": "usage_history_import", "expiresAt": now + 30_000, "extra": 1 }),
                now
            ),
            Err(CommandRejection::Invalid)
        );

        assert_eq!(
            parse_machine_usage_source_action(
                &json!({ "op": "machine_usage_source_refresh", "sourceId": "src_1", "expiresAt": now + 10_000 }),
                now
            ),
            Ok(UsageSourceAction::Refresh {
                source_id: "src_1".into(),
                expires_at: now + 10_000
            })
        );
        assert_eq!(
            parse_machine_usage_source_action(
                &json!({ "op": "machine_usage_source_remove", "sourceId": "src_1", "expiresAt": now + 10_000 }),
                now
            ),
            Ok(UsageSourceAction::Remove {
                source_id: "src_1".into(),
                expires_at: now + 10_000
            })
        );
        assert_eq!(
            parse_machine_usage_source_action(
                &json!({ "op": "machine_usage_source_remove", "sourceId": "bad/id", "expiresAt": now + 10_000 }),
                now
            ),
            Err(CommandRejection::Invalid)
        );
    }

    #[test]
    fn account_id_and_alias_match_ts_format() {
        let acct = account_id(RuntimeId::Claude, &claude_account_key("abc-123"));
        assert!(is_local_account_id(&acct));
        let alias = runtime_quota_account_alias(&[1u8; 32], RuntimeId::Claude, &acct);
        assert!(is_account_alias(&alias));
        let wid = runtime_quota_window_id(&[1u8; 32], &alias, "five_hour:account");
        assert!(wid.starts_with("qw_"));
        assert_eq!(wid.len(), 29);
    }

    #[test]
    fn codex_auth_json_jwt_decodes_exact_account_id() {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(
            json!({
                "https://api.openai.com/auth": {
                    "chatgpt_user_id": "user-xyz",
                    "chatgpt_account_id": "acct-ws-9"
                }
            })
            .to_string(),
        );
        let auth = json!({
            "tokens": {
                "id_token": format!("{header}.{payload}.sig")
            }
        });
        let parsed =
            parse_codex_account_from_auth_json(auth.to_string().as_bytes()).expect("account id");
        let expected = account_id(
            RuntimeId::Codex,
            &codex_account_key("user-xyz", "acct-ws-9"),
        );
        assert_eq!(parsed, expected);
    }

    #[test]
    fn live_probe_rate_limit_beats_stale_session_log_and_overlays_cached_summary() {
        let dir = tempdir().unwrap();
        let codex_dir = dir.path().join("codex_sessions");
        fs::create_dir_all(&codex_dir).unwrap();

        let log_ts = parse_rfc3339_ms("2026-11-25T13:59:00Z").unwrap();
        let probe_ts = parse_rfc3339_ms("2026-11-25T14:10:00Z").unwrap();
        let reset_s = parse_rfc3339_ms("2026-11-25T18:00:00Z").unwrap() / 1000;
        let reset_ms = reset_s * 1000;

        // Session log has stale 71% remaining (used_percent = 29).
        let log_content = format!(
            "{}\n{}\n{}\n",
            json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex_rl_1", "cwd": "/work/proj", "model_provider": "openai",
                    "creator_user_id": "u_rl", "creator_account_id": "w_rl"
                }
            }),
            json!({ "type": "turn_context", "payload": { "model": "gpt-6.2-sol" } }),
            json!({
                "type": "event_msg", "timestamp": "2026-11-25T13:59:00Z",
                "payload": {
                    "type": "token_count",
                    "rate_limits": {
                        "limit_id": "codex",
                        "primary": { "used_percent": 29.0, "window_minutes": 300, "resets_at": reset_s }
                    },
                    "info": {
                        "total_token_usage": { "input_tokens": 5000, "cached_input_tokens": 1000, "output_tokens": 500, "reasoning_output_tokens": 100 },
                        "last_token_usage": { "input_tokens": 5000, "cached_input_tokens": 1000, "output_tokens": 500, "reasoning_output_tokens": 100 }
                    }
                }
            }),
        );
        fs::write(codex_dir.join("rollout-rl.jsonl"), log_content).unwrap();

        let roots = UsageScanRoots {
            claude_projects: vec![],
            codex_sessions: vec![codex_dir],
            agy_conversations: vec![],
        };
        let secret = [9u8; 32];
        let active_accounts = HashMap::new();
        let acct = account_id(RuntimeId::Codex, &codex_account_key("u_rl", "w_rl"));
        // Unattributed live probe (empty account) must NEVER overwrite or guess onto the log account!
        let unattr_limits = vec![RuntimeLimitSummary {
            window: LimitWindowKind::FiveHour,
            remaining: Some(0.33),
            reset_at: Some(reset_ms),
            observed_at: Some(probe_ts),
            limited: false,
        }];
        let unattr_states =
            runtime_limits_to_rate_limit_states(RuntimeId::Codex, "", &unattr_limits, probe_ts);
        let mut scanner = UsageHistoryScanner::new();
        let out_unattr = scan_v1_usage_history(
            &mut scanner,
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &[],
                active_accounts: &active_accounts,
                live_rate_limits: &unattr_states,
                account_key_secret: &secret,
                now_ms: probe_ts,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[],
            },
        );
        let unattr_win = out_unattr.inventory_usage.accounts[0]
            .windows
            .iter()
            .find(|w| w.window == LimitWindowKind::FiveHour)
            .expect("log five_hour window preserved");
        assert!(
            (unattr_win.remaining.unwrap() - 0.33).abs() > 0.05,
            "unattributed live probe must not overwrite scanned account window"
        );

        // Live probe bound to the issuing Codex account (`acct`) reports 66% remaining (34% used)
        // at 14:10 and cleanly beats the older session-log window!
        let live_limits = vec![RuntimeLimitSummary {
            window: LimitWindowKind::FiveHour,
            remaining: Some(0.66),
            reset_at: Some(reset_ms),
            observed_at: Some(probe_ts),
            limited: false,
        }];
        let live_states =
            runtime_limits_to_rate_limit_states(RuntimeId::Codex, &acct, &live_limits, probe_ts);
        assert_eq!(live_states.len(), 1);
        assert_eq!(live_states[0].source, RateLimitSource::Probe);
        assert_eq!(live_states[0].native, "codex:primary");
        assert_eq!(live_states[0].window_minutes, Some(300));

        let out = scan_v1_usage_history(
            &mut scanner,
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &[],
                active_accounts: &active_accounts,
                live_rate_limits: &live_states,
                account_key_secret: &secret,
                now_ms: probe_ts,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[],
            },
        );
        assert_eq!(out.inventory_usage.accounts.len(), 1);
        let win = out.inventory_usage.accounts[0]
            .windows
            .iter()
            .find(|w| w.window == LimitWindowKind::FiveHour)
            .expect("five_hour window");
        assert!((win.remaining.unwrap() - 0.66).abs() < 1e-6);
        assert_eq!(win.observed_at, probe_ts);
        assert!(log_ts < probe_ts);

        // Overlay even fresher live probe (58% remaining) directly onto cached UsageSummary.
        let mut summary = out.inventory_usage.clone();
        let fresher_ts = probe_ts + 60_000;
        let fresher_limits = vec![RuntimeLimitSummary {
            window: LimitWindowKind::FiveHour,
            remaining: Some(0.58),
            reset_at: Some(reset_ms),
            observed_at: Some(fresher_ts),
            limited: false,
        }];
        overlay_live_limits_on_usage_summary(
            &mut summary,
            RuntimeId::Codex,
            Some(&acct),
            &fresher_limits,
            &secret,
            fresher_ts,
        );
        let updated_win = summary.accounts[0]
            .windows
            .iter()
            .find(|w| w.window == LimitWindowKind::FiveHour)
            .unwrap();
        assert!((updated_win.remaining.unwrap() - 0.58).abs() < 1e-6);
        assert_eq!(updated_win.observed_at, fresher_ts);
    }

    #[test]
    fn codex_jsonl_zst_archives_scan_and_cache_in_sqlite() {
        let dir = tempdir().unwrap();
        let archived_dir = dir.path().join("archived_sessions");
        fs::create_dir_all(&archived_dir).unwrap();

        let at_ms = parse_rfc3339_ms("2026-11-25T10:30:00Z").unwrap();
        let zst_path = archived_dir.join("rollout-zst-1.jsonl.zst");
        let content = format!(
            "{}\n{}\n{}\n",
            json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex_zst_1", "cwd": "/work/zst", "model_provider": "openai",
                    "creator_user_id": "u_zst", "creator_account_id": "w_zst"
                }
            }),
            json!({ "type": "turn_context", "payload": { "model": "gpt-6.2-sol" } }),
            json!({
                "type": "event_msg", "timestamp": "2026-11-25T10:15:00Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 12000, "cached_input_tokens": 2000, "output_tokens": 800, "reasoning_output_tokens": 150 },
                        "last_token_usage": { "input_tokens": 12000, "cached_input_tokens": 2000, "output_tokens": 800, "reasoning_output_tokens": 150 }
                    }
                }
            }),
        );
        fs::write(&zst_path, zstd::encode_all(content.as_bytes(), 0).unwrap()).unwrap();

        let roots = UsageScanRoots {
            claude_projects: vec![],
            codex_sessions: vec![archived_dir],
            agy_conversations: vec![],
        };
        let secret = [3u8; 32];
        let active_accounts = HashMap::new();
        let input = V1UsageScanInput {
            roots: &roots,
            recorded_turns: &[],
            active_accounts: &active_accounts,
            live_rate_limits: &[],
            account_key_secret: &secret,
            now_ms: at_ms,
            zone: DayZone::Utc,
            fold_history_accounts: false,
            disabled_runtimes: &[],
        };

        // 1. In-memory scanner reads `.jsonl.zst` archive cleanly.
        let mut scanner = UsageHistoryScanner::new();
        let out_mem = scan_v1_usage_history(&mut scanner, &input);
        assert_eq!(out_mem.stats.files, 1);
        assert_eq!(out_mem.stats.parsed_files, 1);
        assert_eq!(out_mem.stats.events, 1);
        let day_mem = &out_mem.inventory_usage.history.as_ref().unwrap().days[0];
        assert_eq!(day_mem.runtime, RuntimeId::Codex);
        assert_eq!(day_mem.input, 12_000);
        assert_eq!(day_mem.output, 800);

        // 2. Persistent SQLite-cached scanner parses once, then hits cache on 2nd scan!
        let store = UsageStore::open_in_memory().unwrap();
        let out_c1 = scan_v1_usage_history_cached(&input, &store);
        assert_eq!(out_c1.stats.files, 1);
        assert_eq!(out_c1.stats.parsed_files, 1);
        assert_eq!(out_c1.stats.cached_files, 0);
        assert_eq!(out_c1.inventory_usage, out_mem.inventory_usage);

        let out_c2 = scan_v1_usage_history_cached(&input, &store);
        assert_eq!(out_c2.stats.files, 1);
        assert_eq!(out_c2.stats.parsed_files, 0);
        assert_eq!(out_c2.stats.cached_files, 1);
        assert_eq!(out_c2.stats.bytes_read, 0);
        assert_eq!(out_c2.inventory_usage, out_c1.inventory_usage);
    }

    #[test]
    fn streaming_compact_fold_matches_full_event_summary_parity_with_speed_correction_and_dedup() {
        let tmp = tempfile::tempdir().unwrap();
        let at_ms = DateTime::parse_from_rfc3339("2026-12-13T10:15:00Z")
            .unwrap()
            .timestamp_millis();
        let hour_retain_since_ms = at_ms - 72 * USAGE_HOUR_MS;

        // 1. Claude file with session-owner, duplicate message IDs, cache TTL split, and fast speed.
        let claude_path = tmp.path().join("claude_session.jsonl");
        let claude_lines = format!(
            "{}\n{}\n{}\n{}\n",
            json!({ "type": "session-owner", "accountUuid": "uuid-parity-1", "sessionId": "sess-1" }),
            json!({
                "type": "assistant",
                "sessionId": "sess-1",
                "cwd": "/work/app",
                "timestamp": "2026-12-13T10:10:00Z",
                "message": {
                    "id": "msg_dup_1",
                    "model": "claude-opus-5-5-20261201",
                    "usage": {
                        "input_tokens": 5000,
                        "cache_read_input_tokens": 2000,
                        "cache_creation_input_tokens": 1000,
                        "cache_creation": { "ephemeral_1h_input_tokens": 400 },
                        "output_tokens": 600,
                        "speed": "fast"
                    }
                }
            }),
            // Exact duplicate message id must be counted as duplicate and not double-folded.
            json!({
                "type": "assistant",
                "sessionId": "sess-1",
                "cwd": "/work/app",
                "timestamp": "2026-12-13T10:10:00Z",
                "message": {
                    "id": "msg_dup_1",
                    "model": "claude-opus-5-5-20261201",
                    "usage": {
                        "input_tokens": 5000,
                        "cache_read_input_tokens": 2000,
                        "cache_creation_input_tokens": 1000,
                        "output_tokens": 600,
                        "speed": "fast"
                    }
                }
            }),
            json!({
                "type": "assistant",
                "sessionId": "sess-1",
                "cwd": "/work/app",
                "timestamp": "2026-12-13T10:12:00Z",
                "message": {
                    "id": "msg_2",
                    "model": "claude-sonnet-5-5",
                    "usage": {
                        "input_tokens": 3000,
                        "output_tokens": 400,
                        "speed": "standard"
                    }
                }
            }),
        );
        fs::write(&claude_path, &claude_lines).unwrap();
        let (cm, cs) = file_mtime_size(&claude_path).unwrap();
        let (full_claude, full_bytes) =
            parse_single_file_stateless(RuntimeId::Claude, &claude_path, cm, cs, MAX_USAGE_LINE_BYTES);
        let expected_claude =
            summarize_parsed_file_compact(&full_claude, DayZone::Utc, hour_retain_since_ms);
        let (stream_claude, stream_bytes) = stream_fold_single_file_compact(
            RuntimeId::Claude,
            &claude_path,
            DayZone::Utc,
            hour_retain_since_ms,
            MAX_USAGE_LINE_BYTES,
            &|_| Vec::new(),
        )
        .unwrap();
        assert_eq!(stream_bytes, full_bytes);
        assert_eq!(stream_claude.events, expected_claude.events);
        assert_eq!(stream_claude.duplicates, expected_claude.duplicates);
        assert_eq!(stream_claude.day_rows, expected_claude.day_rows);
        assert_eq!(stream_claude.pub_day_rows, expected_claude.pub_day_rows);
        assert_eq!(stream_claude.hour_rows, expected_claude.hour_rows);
        assert_eq!(stream_claude.pub_hour_rows, expected_claude.pub_hour_rows);
        assert_eq!(stream_claude.session_owners, expected_claude.session_owners);

        // 2. Codex file with token_count + twin token_usage_record speed correction + rate_limits.
        let codex_path = tmp.path().join("codex_session.jsonl");
        let codex_lines = format!(
            "{}\n{}\n{}\n{}\n{}\n",
            json!({
                "type": "session_meta",
                "payload": {
                    "id": "cthr_stream_1",
                    "cwd": "/work/app",
                    "model_provider": "openai",
                    "creator_user_id": "u_stream",
                    "creator_account_id": "a_stream"
                }
            }),
            json!({
                "type": "turn_context",
                "payload": {
                    "model": "gpt-6.3-astra",
                    "turn_id": "turn_1"
                }
            }),
            json!({
                "type": "event_msg",
                "timestamp": "2026-12-13T10:13:00Z",
                "payload": {
                    "type": "token_count",
                    "rate_limits": {
                        "primary": { "used_percent": 15, "window_minutes": 300, "resets_at": 1800000000 }
                    },
                    "info": {
                        "total_token_usage": { "input_tokens": 10000, "cached_input_tokens": 1000, "output_tokens": 500, "reasoning_output_tokens": 100 },
                        "last_token_usage": { "input_tokens": 10000, "cached_input_tokens": 1000, "output_tokens": 500, "reasoning_output_tokens": 100 }
                    }
                }
            }),
            // Twin token_usage_record supplies `service_tier: "priority"` (fast speed correction!).
            json!({
                "type": "token_usage_record",
                "timestamp": "2026-12-13T10:13:00Z",
                "payload": {
                    "thread_id": "cthr_stream_1",
                    "turn_id": "turn_1",
                    "model": "gpt-6.3-astra",
                    "service_tier": "priority",
                    "thread_token_usage": { "input_tokens": 10000, "cached_input_tokens": 1000, "output_tokens": 500, "reasoning_output_tokens": 100 },
                    "usage": { "input_tokens": 10000, "cached_input_tokens": 1000, "output_tokens": 500, "reasoning_output_tokens": 100 }
                }
            }),
            // Subsequent turn event confirms the speed-corrected event was flushed before folding turn 2.
            json!({
                "type": "event_msg",
                "timestamp": "2026-12-13T10:14:00Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 15000, "cached_input_tokens": 1500, "output_tokens": 800, "reasoning_output_tokens": 150 },
                        "last_token_usage": { "input_tokens": 5000, "cached_input_tokens": 500, "output_tokens": 300, "reasoning_output_tokens": 50 }
                    }
                }
            }),
        );
        fs::write(&codex_path, &codex_lines).unwrap();
        let (xm, xs) = file_mtime_size(&codex_path).unwrap();
        let (full_codex, full_xbytes) =
            parse_single_file_stateless(RuntimeId::Codex, &codex_path, xm, xs, MAX_USAGE_LINE_BYTES);
        let expected_codex =
            summarize_parsed_file_compact(&full_codex, DayZone::Utc, hour_retain_since_ms);
        let (stream_codex, stream_xbytes) = stream_fold_single_file_compact(
            RuntimeId::Codex,
            &codex_path,
            DayZone::Utc,
            hour_retain_since_ms,
            MAX_USAGE_LINE_BYTES,
            &|_| Vec::new(),
        )
        .unwrap();
        assert_eq!(stream_xbytes, full_xbytes);
        assert_eq!(stream_codex.events, expected_codex.events);
        assert_eq!(stream_codex.duplicates, expected_codex.duplicates);
        assert_eq!(stream_codex.day_rows, expected_codex.day_rows);
        assert_eq!(stream_codex.pub_day_rows, expected_codex.pub_day_rows);
        assert_eq!(stream_codex.hour_rows, expected_codex.hour_rows);
        assert_eq!(stream_codex.pub_hour_rows, expected_codex.pub_hour_rows);
        assert_eq!(stream_codex.codex_accounts, expected_codex.codex_accounts);
        assert_eq!(stream_codex.rate_limits.len(), expected_codex.rate_limits.len());
        // Verify speed correction actually produced non-zero fast_extra_usd!
        assert!(stream_codex.day_rows[0].fast_extra_usd.unwrap_or(0.0) > 0.0);

        // 3. Verify `UsageStore::shrink_memory()` succeeds cleanly on WAL-backed store.
        let db_path = tmp.path().join("usage.sqlite");
        let store = UsageStore::open(&db_path).unwrap();
        store.shrink_memory().unwrap();
    }

    fn pb_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn pb_num(field: u32, v: u64, out: &mut Vec<u8>) {
        pb_varint(((field as u64) << 3) | 0, out);
        pb_varint(v, out);
    }

    fn pb_bytes(field: u32, data: &[u8], out: &mut Vec<u8>) {
        pb_varint(((field as u64) << 3) | 2, out);
        pb_varint(data.len() as u64, out);
        out.extend_from_slice(data);
    }

    fn build_agy_step_blob(
        ts_secs: u64,
        req_id: &str,
        input: u64,
        output: u64,
        cache_read: u64,
        reasoning: u64,
    ) -> Vec<u8> {
        let mut ts_msg = Vec::new();
        pb_num(1, ts_secs, &mut ts_msg);
        let mut usage_msg = Vec::new();
        pb_num(2, input, &mut usage_msg);
        pb_num(3, output, &mut usage_msg);
        if cache_read > 0 {
            pb_num(5, cache_read, &mut usage_msg);
        }
        pb_bytes(7, req_id.as_bytes(), &mut usage_msg);
        if reasoning > 0 {
            pb_num(9, reasoning, &mut usage_msg);
            pb_num(10, output - reasoning, &mut usage_msg);
        }
        let mut step = Vec::new();
        pb_bytes(1, &ts_msg, &mut step);
        pb_bytes(9, &usage_msg, &mut step);
        step
    }

    fn build_agy_gen_metadata_blob(req_id: &str, model: &str) -> Vec<u8> {
        let mut meta4 = Vec::new();
        pb_bytes(7, req_id.as_bytes(), &mut meta4);
        let mut gen_msg = Vec::new();
        pb_bytes(4, &meta4, &mut gen_msg);
        pb_bytes(19, model.as_bytes(), &mut gen_msg);
        let mut outer = Vec::new();
        pb_bytes(1, &gen_msg, &mut outer);
        outer
    }

    #[test]
    fn agy_conversation_db_scan_caches_wal_and_dedups_live_turns() {
        assert_eq!(
            price_for("claude-opus-5-5-high"),
            price_for("claude-opus-5-5")
        );
        assert_eq!(
            price_for("claude-sonnet-5-5-low"),
            price_for("claude-sonnet-5-5")
        );
        assert_eq!(
            price_for("claude-opus-5-5-thinking-high"),
            price_for("claude-opus-5-5")
        );

        let dir = tempdir().unwrap();
        let agy_dir = dir.path().join("antigravity-cli-conversations");
        fs::create_dir_all(&agy_dir).unwrap();
        let db_path = agy_dir.join("sess-agy-001.db");

        let at_ms = parse_rfc3339_ms("2026-12-14T10:30:00Z").unwrap();
        let t1_secs = (parse_rfc3339_ms("2026-12-14T10:00:00Z").unwrap() / 1000) as u64;
        let t2_secs = (parse_rfc3339_ms("2026-12-14T10:05:00Z").unwrap() / 1000) as u64;

        let conn = SqliteConnection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE steps (metadata BLOB);
             CREATE TABLE gen_metadata (data BLOB);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO gen_metadata VALUES (?1)",
            [build_agy_gen_metadata_blob("req_1", "gemini-4-neon")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO gen_metadata VALUES (?1)",
            [build_agy_gen_metadata_blob("req_2", "claude-opus-5-5-high")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO steps VALUES (?1)",
            [build_agy_step_blob(t1_secs, "req_1", 100_000, 20_000, 50_000, 5_000)],
        )
        .unwrap();
        // Duplicate request id and corrupt blob must both be handled cleanly.
        conn.execute(
            "INSERT INTO steps VALUES (?1)",
            [build_agy_step_blob(t1_secs, "req_1", 100_000, 20_000, 50_000, 5_000)],
        )
        .unwrap();
        conn.execute("INSERT INTO steps VALUES (?1)", [vec![0xffu8, 0xff, 0x07]])
            .unwrap();

        let roots = UsageScanRoots {
            claude_projects: vec![],
            codex_sessions: vec![],
            agy_conversations: vec![agy_dir],
        };
        let secret = [5u8; 32];
        let active_accounts = HashMap::new();
        let cache_store = UsageStore::open_in_memory().unwrap();

        // Live turns: one matches the covered DB session (`sess-agy-001`) -> must NOT double-count;
        // the second is from an uncovered session (`sess-agy-live-only`) -> MUST be included!
        let recorded_turns = vec![
            RecordedTurnUsage {
                runtime: RuntimeId::Agy,
                thread_id: "thr_covered".into(),
                native_session_id: Some("sess-agy-001".into()),
                model: Some("gemini-4-neon".into()),
                ts_ms: (t1_secs as i64) * 1000,
                input_tokens: 150_000,
                output_tokens: 20_000,
                cached_tokens: 50_000,
                cache_write_tokens: 0,
                input_includes_cached: true,
            },
            RecordedTurnUsage {
                runtime: RuntimeId::Agy,
                thread_id: "thr_live_only".into(),
                native_session_id: Some("sess-agy-live-only".into()),
                model: Some("gemini-4-carbon".into()),
                ts_ms: (t1_secs as i64) * 1000 + 10_000,
                input_tokens: 50_000,
                output_tokens: 10_000,
                cached_tokens: 10_000,
                cache_write_tokens: 0,
                input_includes_cached: true,
            },
        ];

        let input = V1UsageScanInput {
            roots: &roots,
            recorded_turns: &recorded_turns,
            active_accounts: &active_accounts,
            live_rate_limits: &[],
            account_key_secret: &secret,
            now_ms: at_ms,
            zone: DayZone::Utc,
            fold_history_accounts: false,
            disabled_runtimes: &[],
        };

        // 1. First cached scan parses the live WAL DB without blocking `conn`.
        let out1 = scan_v1_usage_history_cached(&input, &cache_store);
        assert_eq!(out1.stats.files, 1);
        assert_eq!(out1.stats.parsed_files, 1);
        assert_eq!(out1.stats.events, 1);
        assert_eq!(out1.stats.duplicates, 1);

        let wire = serde_json::to_value(&out1.inventory_usage).unwrap();
        validate_usage_summary_wire(&wire, at_ms)
            .expect("agy-only native summary must pass readUsageSummary schema validation");
        let native1 = out1.inventory_usage.native.as_ref().expect("agy native");
        let day1 = &native1.history.as_ref().unwrap().days[0];
        assert_eq!(day1.runtime, RuntimeId::Agy);
        // 1 request from DB (`req_1`) + 1 from uncovered live turn (`sess-agy-live-only`) = 2 (NOT 3!).
        assert_eq!(day1.requests, 2);
        assert_eq!(day1.unpriced, 0);
        assert_eq!(day1.input, 150_000 + 50_000);
        assert_eq!(day1.output, 20_000 + 10_000);

        // 2. Second scan with unchanged DB+WAL hits SQLite cache cleanly.
        let out2 = scan_v1_usage_history_cached(&input, &cache_store);
        assert_eq!(out2.stats.parsed_files, 0);
        assert_eq!(out2.stats.cached_files, 1);
        assert_eq!(out2.inventory_usage, out1.inventory_usage);

        // 3. Appending a new step to the open WAL invalidates the DB cache stamp immediately.
        conn.execute(
            "INSERT INTO steps VALUES (?1)",
            [build_agy_step_blob(t2_secs, "req_2", 200_000, 50_000, 0, 0)],
        )
        .unwrap();
        let out3 = scan_v1_usage_history_cached(&input, &cache_store);
        assert_eq!(out3.stats.parsed_files, 1);
        assert_eq!(out3.stats.events, 2);
        let native3 = out3.inventory_usage.native.as_ref().expect("agy native");
        let day3 = &native3.history.as_ref().unwrap().days[0];
        assert_eq!(day3.requests, 3);
        assert_eq!(day3.unpriced, 0);
        assert_eq!(day3.input, 150_000 + 200_000 + 50_000);
        let mb_days = &native3.model_breakdown.as_ref().unwrap().days;
        assert!(mb_days.iter().any(|m| m.model == "gemini-4-neon"));
        assert!(mb_days.iter().any(|m| m.model == "claude-opus-5-5-high"));
        assert!(mb_days.iter().any(|m| m.model == "gemini-4-carbon"));
        drop(conn);
    }

    #[test]
    fn agy_reasoning_is_the_thinking_part_of_an_output_that_adds_up() {
        let cases: &[(&[(u32, u64)], u64, u64)] = &[
            // Counters of real requests.
            (&[(9, 48), (10, 3)], 51, 48),
            (&[(9, 26), (10, 3)], 29, 26),
            (&[(9, 147), (10, 132)], 279, 147),
            // Zero and missing are the same on the wire.
            (&[(10, 23)], 23, 0),
            (&[(9, 23)], 23, 23),
            (&[], 30, 0),
            // Another layout.
            (&[(10, 21)], 23, 0),
            (&[(9, 400), (10, 3)], 29, 0),
            (&[(9, u64::MAX), (10, 30)], 29, 0),
        ];
        for (fields, output, reasoning) in cases {
            let mut blob = Vec::new();
            for (key, value) in *fields {
                pb_num(*key, *value, &mut blob);
            }
            let usage = decode_proto_fields(&blob).unwrap();
            assert_eq!(agy_reasoning_tokens(&usage, *output), *reasoning, "{fields:?} of {output}");
        }
    }

    #[test]
    fn agy_history_matches_live_turns_and_rebuilds_what_an_older_version_cached() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("sess-two-turns.db");
        let first = parse_rfc3339_ms("2026-12-14T10:00:00Z").unwrap();
        let second = parse_rfc3339_ms("2026-12-14T10:05:00Z").unwrap();
        let conn = SqliteConnection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE steps (metadata BLOB); CREATE TABLE gen_metadata (data BLOB);").unwrap();
        for (ts, request, input, output, thinking) in [(first, "req_1", 15_781, 51, 48), (second, "req_2", 17_008, 29, 26)] {
            conn.execute("INSERT INTO gen_metadata VALUES (?1)", [build_agy_gen_metadata_blob(request, "gemini-4-neon")]).unwrap();
            let step = build_agy_step_blob((ts / 1000) as u64, request, input, output, 0, thinking);
            conn.execute("INSERT INTO steps VALUES (?1)", [step]).unwrap();
        }
        drop(conn);

        let live = |ts_ms, input_tokens, output_tokens| RecordedTurnUsage {
            runtime: RuntimeId::Agy,
            thread_id: "thr".into(),
            native_session_id: Some("sess-two-turns".into()),
            model: Some("gemini-4-neon".into()),
            ts_ms,
            input_tokens,
            output_tokens,
            cached_tokens: 0,
            cache_write_tokens: 0,
            input_includes_cached: true,
        };
        let turns = [live(first - 2_000, 15_781, 51), live(second - 2_000, 17_008, 29)];
        let roots = |found: bool| UsageScanRoots {
            claude_projects: vec![],
            codex_sessions: vec![],
            agy_conversations: if found { vec![dir.path().to_path_buf()] } else { vec![] },
        };
        let store_path = dir.path().join("usage.sqlite");
        let scan = |found: bool, store: &UsageStore| {
            let now = parse_rfc3339_ms("2026-12-14T10:30:00Z").unwrap();
            let scan = scan_v1_local_usage_cached(&roots(found), &turns, now, DayZone::Utc, &[], store);
            assert_eq!(scan.local_history.rows.len(), 1);
            let row = scan.local_history.rows[0].clone();
            assert_eq!((row.input, row.cache_read, row.cache_write, row.output, row.requests), (32_789, 0, 0, 80, 2));
            assert_eq!(row.input + row.output, 32_869);
            (row, scan.stats)
        };

        let store = UsageStore::open(&store_path).unwrap();
        let (row, _) = scan(true, &store);
        assert_eq!(row.reasoning, 74);
        let (live_only, _) = scan(false, &UsageStore::open_in_memory().unwrap());
        assert!((live_only.cost_usd - row.cost_usd).abs() < 1e-9);

        // What the version before cached: its own stamp, and the visible response as reasoning.
        let (mtime, size) = file_mtime_size(&db_path).unwrap();
        let digest = sha256_parts(&[
            b"bosun.agy.db.stamp.v1\0", &mtime.to_le_bytes(), &size.to_le_bytes(),
            &[0], &0i128.to_le_bytes(), &0u64.to_le_bytes(),
        ]);
        let old_mtime = i64::from_le_bytes(digest[0..8].try_into().unwrap());
        let old_size = u64::from_le_bytes(digest[8..16].try_into().unwrap()) & (i64::MAX as u64);
        let mut old = String::new();
        store.for_each_usage_file_cache(|_, _, _, summary| old = summary.replace("\"reasoning\":74", "\"reasoning\":6")).unwrap();
        assert!(old.contains("\"reasoning\":6"));
        let path = db_path.to_string_lossy().into_owned();
        let zone_key = day_zone_cache_key(DayZone::Utc);
        store.upsert_usage_file_cache_batch(&[(path, RuntimeId::Agy, old_mtime, old_size, &zone_key, old)]).unwrap();

        let (row, stats) = scan(true, &store);
        assert_eq!((row.reasoning, stats.parsed_files), (74, 1));
        drop(store);
        let (row, stats) = scan(true, &UsageStore::open(&store_path).unwrap());
        assert_eq!((row.reasoning, stats.parsed_files, stats.cached_files), (74, 0, 1));
    }

    fn claude_message(id: &str, session: &str, output: u64) -> String {
        json!({
            "type": "assistant", "sessionId": session, "timestamp": "2026-12-13T10:10:00Z",
            "message": { "id": id, "model": "claude-opus-5-5", "usage": {
                "input_tokens": 100, "cache_read_input_tokens": 50, "cache_creation_input_tokens": 0, "output_tokens": output,
            } },
        })
        .to_string()
    }

    fn codex_rollout(thread: &str, model: &str, provider: Value) -> String {
        [
            json!({ "type": "session_meta", "payload": { "id": thread, "model_provider": provider } }),
            json!({ "type": "turn_context", "payload": { "model": model } }),
            json!({ "type": "event_msg", "timestamp": "2026-12-13T10:10:00Z", "payload": { "type": "token_count", "info": {
                "total_token_usage": { "input_tokens": 900, "cached_input_tokens": 400, "output_tokens": 30 },
                "last_token_usage": { "input_tokens": 900, "cached_input_tokens": 400, "output_tokens": 30 },
            } } }),
        ]
        .map(|line| line.to_string())
        .join("\n")
    }

    /// Tokens and requests of the days, and how the scan went.
    fn counted(roots: &UsageScanRoots, zone: DayZone, store: &UsageStore) -> ((u64, u64), UsageScanStats) {
        let now = parse_rfc3339_ms("2026-12-13T12:00:00Z").unwrap();
        let scan = scan_v1_local_usage_cached(roots, &[], now, zone, &[], store);
        let sum = scan.local_history.rows.iter().fold((0, 0), |(tokens, requests), row| {
            (tokens + row.input + row.cache_read + row.cache_write + row.output, requests + row.requests)
        });
        (sum, scan.stats)
    }

    fn scan_roots(dir: &Path) -> UsageScanRoots {
        let roots = UsageScanRoots {
            claude_projects: vec![dir.join("projects")],
            codex_sessions: vec![dir.join("sessions"), dir.join("archived_sessions")],
            agy_conversations: vec![],
        };
        for root in roots.claude_projects.iter().chain(&roots.codex_sessions) {
            fs::create_dir_all(root).unwrap();
        }
        roots
    }

    #[test]
    fn a_resumed_session_that_copies_messages_counts_them_once() {
        let dir = tempdir().unwrap();
        let roots = scan_roots(dir.path());
        let store = UsageStore::open(&dir.path().join("usage.sqlite")).unwrap();
        let file = |name: &str| dir.path().join("projects").join(name);
        // The blocks of one message repeat its usage, and an early one can miss output.
        fs::write(file("a.jsonl"), [claude_message("m1", "a", 1), claude_message("m1", "a", 10)].join("\n")).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (160, 1));
        fs::write(file("b.jsonl"), [claude_message("m1", "b", 10), claude_message("m2", "b", 20)].join("\n")).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (330, 2));
        // Both files read again, in either order, by a new daemon and in another time zone.
        for name in ["a.jsonl", "b.jsonl"] {
            let grown = fs::read_to_string(file(name)).unwrap() + "\n";
            fs::write(file(name), grown).unwrap();
        }
        drop(store);
        let store = UsageStore::open(&dir.path().join("usage.sqlite")).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (330, 2));
        assert_eq!(counted(&roots, DayZone::FixedOffsetSecs(3600), &store).0, (330, 2));
        assert_eq!(counted(&roots, DayZone::FixedOffsetSecs(3600), &UsageStore::open_in_memory().unwrap()).0, (330, 2));
    }

    /// Input, output and requests of a Codex file with these lines after its header.
    fn codex_counted(meta: Value, lines: &[Value]) -> (u64, u64, u64) {
        let dir = tempdir().unwrap();
        let roots = scan_roots(dir.path());
        let head = json!({ "type": "session_meta", "payload": meta });
        let text: Vec<String> = std::iter::once(&head).chain(lines).map(Value::to_string).collect();
        fs::write(dir.path().join("sessions/rollout-1.jsonl"), text.join("\n")).unwrap();
        let now = parse_rfc3339_ms("2026-12-13T12:00:00Z").unwrap();
        let scan = scan_v1_local_usage_cached(&roots, &[], now, DayZone::Utc, &[], &UsageStore::open_in_memory().unwrap());
        let sum = scan.local_history.rows.iter().fold((0, 0, 0), |(input, output, requests), row| {
            (input + row.input + row.cache_read, output + row.output, requests + row.requests)
        });
        let (events, _, _) = UsageHistoryScanner::new().scan(&roots, None);
        assert_eq!(sum.2, events.len() as u64);
        sum
    }

    #[test]
    fn a_count_carried_over_from_another_codex_session_is_not_a_request() {
        let meta = || json!({ "id": "review-2", "model_provider": "openai" });
        let turn = |id: Option<&str>| json!({ "type": "turn_context", "payload": { "model": "codex-auto-review", "turn_id": id } });
        let tokens = |(input, output): (u64, u64)| json!({ "input_tokens": input, "cached_input_tokens": 0, "output_tokens": output });
        let count = |second: u32, total, last| json!({
            "type": "event_msg", "timestamp": format!("2026-12-13T10:10:{second:02}Z"),
            "payload": { "type": "token_count", "info": { "total_token_usage": tokens(total), "last_token_usage": tokens(last) } },
        });
        let record = |second: u32, turn: &str, total, last| json!({
            "type": "token_usage_record", "timestamp": format!("2026-12-13T10:10:{second:02}Z"),
            "payload": { "thread_id": "review-2", "turn_id": turn, "thread_token_usage": tokens(total), "usage": tokens(last) },
        });
        let own = [record(3, "t1", (39_000, 200), (3_000, 67)), count(4, (39_000, 200), (3_000, 67))];
        let carried = count(1, (36_000, 133), (36_000, 133));
        let again = count(2, (36_000, 133), (36_000, 133));

        // Repeated in the first turn, or before it.
        let in_turn = [&[turn(Some("t1")), carried.clone(), again][..], &own].concat();
        assert_eq!(codex_counted(meta(), &in_turn), (3_000, 67, 1));
        let before = [&[carried.clone(), turn(Some("t1"))][..], &own].concat();
        assert_eq!(codex_counted(meta(), &before), (3_000, 67, 1));
        // The count of a request can come before its record.
        let twins = [turn(Some("t1")), carried.clone(), record(2, "t1", (36_000, 133), (36_000, 133)), own[0].clone(), own[1].clone()];
        assert_eq!(codex_counted(meta(), &twins), (39_000, 200, 2));
        // An older Codex wrote no records, also when a newer one goes on with its session.
        let old = [turn(None), carried.clone(), count(2, (37_000, 143), (1_000, 10))];
        assert_eq!(codex_counted(meta(), &old), (37_000, 143, 2));
        for old_turn in [None, Some("t0")] {
            let resumed = [&[turn(old_turn), carried.clone(), turn(Some("t1"))][..], &own].concat();
            assert_eq!(codex_counted(meta(), &resumed), (39_000, 200, 2));
        }
        // A subagent can also get the turn that the request was in. Its own turns start with a task.
        let started = json!({ "type": "event_msg", "payload": { "type": "task_started", "turn_id": "t1" } });
        let subagent = || json!({ "id": "review-2", "model_provider": "openai", "subagent_history_start_ordinal": 5 });
        let history = [&[turn(Some("t0")), carried.clone(), started.clone(), turn(Some("t1"))][..], &own].concat();
        assert_eq!(codex_counted(subagent(), &history), (3_000, 67, 1));
        let own_first = [&[started, turn(Some("t0")), carried.clone(), turn(Some("t1"))][..], &own].concat();
        assert_eq!(codex_counted(subagent(), &own_first), (39_000, 200, 2));
        // Some requests have a record only.
        let recorded = [turn(Some("t1")), own[0].clone(), record(5, "t1", (40_000, 210), (1_000, 10))];
        assert_eq!(codex_counted(meta(), &recorded), (4_000, 77, 2));
    }

    /// The shape comes from Codex 0.177.4: a fork of a thread with `history_mode: legacy` writes
    /// the whole history of its parent into its own file, with the time of the fork.
    #[test]
    fn a_forked_codex_session_does_not_count_the_requests_it_copies() {
        let tokens = |(input, output): (u64, u64)| json!({ "input_tokens": input, "cached_input_tokens": 0, "output_tokens": output });
        let meta = |id: &str, parent: Option<&str>| json!({ "type": "session_meta", "payload": {
            "id": id, "forked_from_id": parent, "model_provider": "openai", "history_mode": "legacy",
        } });
        let turn = |id: &str| json!({ "type": "turn_context", "payload": { "model": "gpt-6.2-sol", "turn_id": id } });
        let at = |minute: u32, second: u32| format!("2026-12-13T10:{minute:02}:{second:02}Z");
        let count = |ts: String, total, last| json!({
            "type": "event_msg", "timestamp": ts,
            "payload": { "type": "token_count", "info": { "total_token_usage": tokens(total), "last_token_usage": tokens(last) } },
        });
        let record = |ts: String, thread: &str, turn: &str, total, last| json!({
            "type": "token_usage_record", "timestamp": ts,
            "payload": { "thread_id": thread, "turn_id": turn, "thread_token_usage": tokens(total), "usage": tokens(last) },
        });
        // Two requests, and a compaction that only the records count in the total.
        let history = |time: &dyn Fn(u32) -> String| vec![
            turn("t1"),
            record(time(1), "parent", "t1", (1_000, 50), (1_000, 50)),
            count(time(2), (1_000, 50), (1_000, 50)),
            turn("t2"),
            record(time(3), "parent", "t2", (3_000, 110), (2_000, 60)),
            count(time(4), (3_000, 110), (2_000, 60)),
            record(time(5), "parent", "t3", (6_000, 180), (3_000, 70)),
            count(time(6), (3_000, 110), (0, 0)),
        ];
        let original = [vec![meta("parent", None)], history(&|second| at(10, second))].concat();
        let copied = [vec![meta("fork", Some("parent")), meta("parent", None)], history(&|_| at(20, 0))].concat();
        // The same numbers as the last copied request, so only the thread tells them apart.
        let own = [
            turn("t4"),
            record(at(20, 9), "fork", "t4", (9_000, 250), (3_000, 70)),
            count(at(20, 10), (6_000, 180), (3_000, 70)),
            turn("t5"),
            record(at(20, 11), "fork", "t5", (13_000, 340), (4_000, 90)),
            count(at(20, 12), (10_000, 270), (4_000, 90)),
        ];
        let used = [copied.clone(), own.to_vec()].concat();
        // A Codex that writes no records can go on with the fork.
        let older = [copied.clone(), vec![turn("t4"), count(at(20, 10), (3_500, 120), (500, 10))]].concat();
        let parent_sum = (6_000 + 180, 3);
        for (fork, sum) in [(&copied, parent_sum), (&used, (parent_sum.0 + 7_160, 5)), (&older, (parent_sum.0 + 510, 4))] {
            // The names decide the order of reading.
            for names in [["1", "2"], ["2", "1"]] {
                let dir = tempdir().unwrap();
                let roots = scan_roots(dir.path());
                for (name, lines) in names.into_iter().zip([&original, fork]) {
                    let text: Vec<String> = lines.iter().map(Value::to_string).collect();
                    fs::write(dir.path().join(format!("sessions/rollout-{name}.jsonl")), text.join("\n")).unwrap();
                }
                assert_eq!(counted(&roots, DayZone::Utc, &UsageStore::open_in_memory().unwrap()).0, sum, "{names:?}");
                assert_eq!(UsageHistoryScanner::new().scan(&roots, None).0.len() as u64, sum.1);
            }
        }
    }

    #[test]
    fn the_largest_copy_of_a_message_wins_in_any_order() {
        let small = |session: &str| [claude_message("m1", session, 8), claude_message("only", session, 1)].join("\n");
        let full = [claude_message("m1", "full", 3), claude_message("m2", "full", 20), claude_message("m1", "full", 1_977)].join("\n");
        let total = (150 * 3 + 1_977 + 20 + 1, 3);
        for order in [["full", "s1", "s2"], ["s1", "full", "s2"], ["s1", "s2", "full"]] {
            for at_once in [true, false] {
                let dir = tempdir().unwrap();
                let roots = scan_roots(dir.path());
                let db = dir.path().join("usage.sqlite");
                let mut store = UsageStore::open(&db).unwrap();
                // The names decide the order of reading.
                for (i, name) in order.iter().enumerate() {
                    let text = if *name == "full" { full.clone() } else { small("small") };
                    fs::write(dir.path().join(format!("projects/{i}.jsonl")), text).unwrap();
                    if !at_once {
                        counted(&roots, DayZone::Utc, &store);
                        drop(store);
                        store = UsageStore::open(&db).unwrap();
                    }
                }
                assert_eq!(counted(&roots, DayZone::Utc, &store).0, total, "{order:?}");
                let (sum, stats) = counted(&roots, DayZone::Utc, &store);
                assert_eq!((sum, stats.parsed_files), (total, 0));
                for i in 0..3 {
                    let file = dir.path().join(format!("projects/{i}.jsonl"));
                    fs::write(&file, fs::read_to_string(&file).unwrap() + "\n").unwrap();
                    assert_eq!(counted(&roots, DayZone::Utc, &store).0, total, "{order:?}");
                }
                assert_eq!(counted(&roots, DayZone::FixedOffsetSecs(3600), &store).0, total);
                // What the files held stays when they go.
                for i in 0..3 {
                    fs::remove_file(dir.path().join(format!("projects/{i}.jsonl"))).unwrap();
                    assert_eq!(counted(&roots, DayZone::FixedOffsetSecs(3600), &store).0, total);
                }
            }
        }
    }

    #[test]
    fn a_scan_that_stopped_after_a_larger_copy_took_a_message_goes_on_later() {
        let dir = tempdir().unwrap();
        let roots = scan_roots(dir.path());
        let store = UsageStore::open_in_memory().unwrap();
        let small = dir.path().join("projects/a.jsonl");
        fs::write(&small, claude_message("m1", "a", 8)).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (158, 1));
        let key = dedup_key_fingerprint("claude:m1:");
        let known = HashMap::from([(usage_file_id(&small.to_string_lossy()), Some(small.to_string_lossy().into_owned()))]);
        let full = dir.path().join("projects/b.jsonl");
        store.claim_usage_requests(usage_file_id(&full.to_string_lossy()), &[(key, 2_127)], &known).unwrap();
        fs::write(&full, claude_message("m1", "b", 1_977)).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (2_127, 1));
    }

    #[test]
    fn old_numbers_of_a_log_that_moved_before_the_first_new_scan_are_dropped() {
        let dir = tempdir().unwrap();
        let roots = scan_roots(dir.path());
        let live = dir.path().join("sessions/rollout-1.jsonl");
        fs::write(&live, codex_rollout("t1", "gpt-6.2-sol", json!("openai"))).unwrap();
        // The owner table of the version before had no sizes.
        let db = dir.path().join("usage.sqlite");
        SqliteConnection::open(&db).unwrap()
            .execute_batch("CREATE TABLE usage_request_owner (request BLOB PRIMARY KEY, file INTEGER NOT NULL) WITHOUT ROWID;")
            .unwrap();
        let store = UsageStore::open(&db).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (930, 1));
        let sql = SqliteConnection::open(&db).unwrap();
        for (zone, sum) in [("v2:utc", (930, 1)), ("v3-01020304:utc", (930, 1))] {
            sql.execute("UPDATE usage_file_cache SET zone_key = ?1", [zone]).unwrap();
            if zone.starts_with("v2") {
                sql.execute("DELETE FROM usage_request_owner", []).unwrap();
            }
            let packed = zstd::encode_all(codex_rollout("t1", "gpt-6.2-sol", json!("openai")).as_bytes(), 0).unwrap();
            let archive = dir.path().join("archived_sessions/rollout-1.jsonl.zst");
            if live.exists() {
                fs::remove_file(&live).unwrap();
                fs::write(&archive, packed).unwrap();
            } else {
                fs::remove_file(&archive).unwrap();
                fs::write(&live, codex_rollout("t1", "gpt-6.2-sol", json!("openai"))).unwrap();
            }
            assert_eq!(counted(&roots, DayZone::Utc, &store).0, sum, "{zone}");
            assert_eq!(counted(&roots, DayZone::Utc, &store).0, sum, "{zone}");
        }
        assert!(!usage_cache_has_claims("v2:local:0:0:") && !usage_cache_has_claims("") && usage_cache_has_claims(&day_zone_cache_key(DayZone::Utc)));
    }

    #[test]
    fn the_cost_of_the_model_rows_adds_up_to_the_total() {
        let dir = tempdir().unwrap();
        let roots = scan_roots(dir.path());
        let message = |id: &str, model: &str, read: u64| json!({
            "type": "assistant", "sessionId": "s", "timestamp": "2026-12-13T10:10:00Z",
            "message": { "id": id, "model": model, "usage": {
                "input_tokens": 100, "cache_read_input_tokens": read, "cache_creation_input_tokens": 1_000_000,
                "cache_creation": { "ephemeral_1h_input_tokens": 1_000_000 }, "output_tokens": 10,
            } },
        }).to_string();
        let claude = [message("m1", "claude-opus-5-5", 5), message("m2", "claude-haiku-5-5", 7), message("m3", "claude-opus-9", 9)];
        fs::write(dir.path().join("projects/a.jsonl"), claude.join("\n")).unwrap();
        let long = codex_rollout("t1", "gpt-6.2-sol", json!("openai")).replace("900", "300000");
        fs::write(dir.path().join("sessions/rollout-1.jsonl"), long).unwrap();
        let now = parse_rfc3339_ms("2026-12-13T12:00:00Z").unwrap();
        let scan = scan_v1_local_usage_cached(&roots, &[], now, DayZone::Utc, &[], &UsageStore::open_in_memory().unwrap());
        let usage = project_usage_summary_for_secret(Some(&scan), &HashMap::new(), &HashMap::new(), &[7; 32], now, false, &[]).unwrap();
        let wire = serde_json::to_value(&usage).unwrap();
        validate_usage_summary_wire(&wire, now).unwrap();
        let models = usage.model_breakdown.unwrap();
        let of = |model: &str| models.days.iter().find(|row| row.model == model).unwrap().cost_usd;
        // One hour of cache costs twice the input, and a long prompt has its own prices.
        assert!((of("claude-opus-5-5").unwrap() - 8.000601).abs() < 1e-6);
        assert!((of("gpt-6.2-sol").unwrap() - (299_600.0 * 4.0 + 400.0 * 0.2 + 30.0 * 15.0) / 1e6).abs() < 1e-6);
        assert_eq!(of("claude-opus-9"), None);
        // Each type at its own price, and together the cost of the row.
        let parts = |model: &str| models.days.iter().find(|row| row.model == model).unwrap().cost_by_type;
        let opus = parts("claude-opus-5-5").unwrap();
        assert!((opus.cache_write - 8.0).abs() < 1e-6 && (opus.input - 0.0004).abs() < 1e-6, "{opus:?}");
        let sol = parts("gpt-6.2-sol").unwrap();
        assert!((sol.input - 1.1984).abs() < 1e-6 && (sol.output - 0.00045).abs() < 1e-6, "{sol:?}");
        assert_eq!((sol.cache_write, parts("claude-opus-9")), (0.0, None));
        for (cost, parts) in models.days.iter().map(|row| (row.cost_usd, row.cost_by_type))
            .chain(models.hours.iter().map(|row| (row.cost_usd, row.cost_by_type)))
        {
            assert_eq!(cost.is_some(), parts.is_some());
            assert!((cost.unwrap_or(0.0) - parts.unwrap_or_default().total()).abs() < 3e-6);
        }
        assert!(wire["modelBreakdown"]["days"].as_array().unwrap().iter().any(|row| row["costUsd"].is_null()));
        let total: f64 = usage.history.unwrap().days.iter().map(|day| day.cost_usd).sum();
        for rows in [
            models.days.iter().filter_map(|row| row.cost_usd).sum::<f64>(),
            models.hours.iter().filter_map(|row| row.cost_usd).sum::<f64>(),
        ] {
            assert!((rows - total).abs() < 1e-5, "{rows} {total}");
        }
    }

    #[test]
    fn deleted_and_archived_logs_stay_counted_once() {
        let dir = tempdir().unwrap();
        let roots = scan_roots(dir.path());
        let store = UsageStore::open_in_memory().unwrap();
        let live = dir.path().join("sessions/rollout-1.jsonl");
        let claude = dir.path().join("projects/a.jsonl");
        fs::write(&live, codex_rollout("t1", "gpt-6.2-sol", json!("openai"))).unwrap();
        fs::write(&claude, claude_message("m1", "a", 10)).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (1090, 2));
        // Codex packs an old rollout, and Claude Code removes an old session.
        let packed = zstd::encode_all(fs::read(&live).unwrap().as_slice(), 0).unwrap();
        fs::write(dir.path().join("archived_sessions/rollout-1.jsonl.zst"), packed).unwrap();
        fs::remove_file(&live).unwrap();
        fs::remove_file(&claude).unwrap();
        for zone in [DayZone::Utc, DayZone::FixedOffsetSecs(3600)] {
            assert_eq!(counted(&roots, zone, &store).0, (1090, 2));
        }
    }

    #[test]
    fn a_log_that_cannot_be_read_keeps_its_last_numbers_and_is_tried_again() {
        let dir = tempdir().unwrap();
        let mut roots = scan_roots(dir.path());
        let store = UsageStore::open_in_memory().unwrap();
        let archive = dir.path().join("archived_sessions/rollout-1.jsonl.zst");
        let packed = zstd::encode_all(codex_rollout("t1", "gpt-6.2-sol", json!("openai")).as_bytes(), 0).unwrap();
        // Codex is still writing the archive.
        fs::write(&archive, &packed[..packed.len() / 2]).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (0, 0));
        assert_eq!(counted(&roots, DayZone::Utc, &store).1.parsed_files, 1);
        fs::write(&archive, &packed).unwrap();
        assert_eq!(counted(&roots, DayZone::Utc, &store).0, (930, 1));
        fs::write(&archive, &packed[..packed.len() / 2]).unwrap();
        let (sum, stats) = counted(&roots, DayZone::Utc, &store);
        assert_eq!((sum, stats.unreadable_roots), ((930, 1), 0));
        // A folder that is not there is empty. One that cannot be listed is a failure.
        roots.codex_sessions = vec![dir.path().join("missing"), archive];
        assert_eq!(counted(&roots, DayZone::Utc, &store).1.unreadable_roots, 1);
    }

    #[test]
    fn a_model_without_a_price_or_a_known_provider_still_counts_its_tokens() {
        for (model, provider, is_priced, is_named) in [
            ("gpt-6.2-sol", json!("openai"), true, true),
            ("gpt-6.2-sol", json!("corporate-proxy"), true, false),
            ("gpt-6.2-sol", Value::Null, true, false),
            ("gpt-9-sol", json!("openai"), false, true),
            ("secret-model", json!("openai"), false, false),
        ] {
            let dir = tempdir().unwrap();
            let roots = scan_roots(dir.path());
            fs::write(dir.path().join("sessions/rollout-1.jsonl"), codex_rollout("t1", model, provider)).unwrap();
            let store = UsageStore::open_in_memory().unwrap();
            let now = parse_rfc3339_ms("2026-12-13T12:00:00Z").unwrap();
            let scan = scan_v1_local_usage_cached(&roots, &[], now, DayZone::Utc, &[], &store);
            let usage = project_usage_summary_for_secret(
                Some(&scan), &HashMap::new(), &HashMap::new(), &[7; 32], now, false, &[],
            )
            .unwrap();
            validate_usage_summary_wire(&serde_json::to_value(&usage).unwrap(), now).unwrap();
            let day = &usage.history.unwrap().days[0];
            assert_eq!((day.input, day.output, day.requests), (900, 30, 1), "{model}");
            assert_eq!((day.cost_usd > 0.0, day.unpriced == 0), (is_priced, is_priced), "{model}");
            assert_eq!(usage.model_breakdown.is_some_and(|b| b.days.len() == 1), is_named, "{model}");
        }
    }

    #[test]
    fn codex_auto_review_is_accepted_public_model_id() {
        assert!(is_usage_model_id(RuntimeId::Codex, "codex-auto-review"));
        assert_eq!(
            public_model_id(RuntimeId::Codex, Some("codex-auto-review")).as_deref(),
            Some("codex-auto-review")
        );
        assert!(!is_usage_model_id(RuntimeId::Codex, "private-auto-review"));
    }

    #[test]
    fn scan_v1_usage_history_respects_per_agent_consent_exclusion() {
        let dir = tempdir().unwrap();
        let claude_proj = dir.path().join("claude-projects/proj-a");
        let codex_sess = dir.path().join("codex-sessions/2026/12/14");
        fs::create_dir_all(&claude_proj).unwrap();
        fs::create_dir_all(&codex_sess).unwrap();

        let claude_file = claude_proj.join("sess-1.jsonl");
        let claude_content = [
            json!({
                "type": "session-owner",
                "accountUuid": "uuid-consent-claude",
                "sessionId": "sess-1"
            })
            .to_string(),
            json!({
                "type": "assistant",
                "sessionId": "sess-1",
                "cwd": "/repo/app",
                "timestamp": "2026-12-14T08:00:00Z",
                "message": {
                    "id": "msg_consent_1",
                    "model": "claude-sonnet-4-6",
                    "usage": { "input_tokens": 2000, "output_tokens": 500 }
                }
            })
            .to_string(),
        ]
        .join("\n");
        fs::write(&claude_file, claude_content).unwrap();

        let codex_file = codex_sess.join("rollout-2026-12-14-1.jsonl");
        let codex_content = [
            json!({
                "type": "session_meta",
                "payload": {
                    "id": "thr_consent_codex_disk",
                    "cwd": "/repo/codex",
                    "model_provider": "openai",
                    "creator_user_id": "usr_consent",
                    "creator_account_id": "ws_consent"
                }
            })
            .to_string(),
            json!({
                "type": "turn_context",
                "payload": { "model": "gpt-5.4", "turn_id": "t1" }
            })
            .to_string(),
            json!({
                "type": "event_msg",
                "timestamp": "2026-12-14T08:10:00Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 4000, "cached_input_tokens": 0, "output_tokens": 900, "reasoning_output_tokens": 0 },
                        "last_token_usage": { "input_tokens": 4000, "cached_input_tokens": 0, "output_tokens": 900, "reasoning_output_tokens": 0 }
                    }
                }
            })
            .to_string(),
        ]
        .join("\n");
        fs::write(&codex_file, codex_content).unwrap();

        let roots = UsageScanRoots {
            claude_projects: vec![dir.path().join("claude-projects")],
            codex_sessions: vec![dir.path().join("codex-sessions")],
            agy_conversations: vec![],
        };
        let secret = [9u8; 32];
        let at_ms = parse_rfc3339_ms("2026-12-14T10:00:00Z").unwrap();
        let active_accounts = HashMap::new();
        let cache = UsageStore::open_in_memory().unwrap();

        // 1. Only Claude approved (Codex + Agy excluded): scanner must only read the Claude file.
        let claude_only = scan_v1_usage_history_cached(
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &[],
                active_accounts: &active_accounts,
                live_rate_limits: &[],
                account_key_secret: &secret,
                now_ms: at_ms,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[RuntimeId::Codex, RuntimeId::Agy],
            },
            &cache,
        );
        assert_eq!(claude_only.stats.files, 1);
        assert_eq!(claude_only.stats.parsed_files, 1);
        let days1 = &claude_only.inventory_usage.history.as_ref().unwrap().days;
        assert_eq!(days1.len(), 1);
        assert_eq!(days1[0].runtime, RuntimeId::Claude);

        // 2. All denied (Claude + Codex + Agy excluded): scanner reads zero files.
        let none_allowed = scan_v1_usage_history_cached(
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &[],
                active_accounts: &active_accounts,
                live_rate_limits: &[],
                account_key_secret: &secret,
                now_ms: at_ms,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[RuntimeId::Claude, RuntimeId::Codex, RuntimeId::Agy],
            },
            &cache,
        );
        assert_eq!(none_allowed.stats.files, 0);
        assert_eq!(none_allowed.stats.parsed_files, 0);
        assert!(none_allowed
            .inventory_usage
            .history
            .as_ref()
            .is_none_or(|h| h.days.is_empty()));

        // 3. Both approved: scanner parses Codex now too (Claude hits cache, Codex parsed fresh).
        let both_allowed = scan_v1_usage_history_cached(
            &V1UsageScanInput {
                roots: &roots,
                recorded_turns: &[],
                active_accounts: &active_accounts,
                live_rate_limits: &[],
                account_key_secret: &secret,
                now_ms: at_ms,
                zone: DayZone::Utc,
                fold_history_accounts: false,
                disabled_runtimes: &[RuntimeId::Agy],
            },
            &cache,
        );
        assert_eq!(both_allowed.stats.files, 2);
        assert_eq!(both_allowed.stats.cached_files, 1);
        assert_eq!(both_allowed.stats.parsed_files, 1);
        let days3 = &both_allowed.inventory_usage.history.as_ref().unwrap().days;
        assert!(days3.iter().any(|d| d.runtime == RuntimeId::Claude));
        assert!(days3.iter().any(|d| d.runtime == RuntimeId::Codex));
    }

    #[test]
    fn per_session_projection_isolates_secrets_binds_live_limits_and_preserves_physical_sources() {
        let dir = tempdir().unwrap();
        let codex_a = dir.path().join("codex-a/sessions");
        let codex_b = dir.path().join("codex-b/sessions");
        fs::create_dir_all(&codex_a).unwrap();
        fs::create_dir_all(&codex_b).unwrap();

        let acct_a = account_id(RuntimeId::Codex, &codex_account_key("u_shared", "ws_shared_codex"));
        let acct_b = account_id(RuntimeId::Codex, &codex_account_key("u_other", "ws_other_codex"));
        let now_ms = parse_rfc3339_ms("2026-12-14T12:00:00Z").unwrap();
        let line = serde_json::json!({
            "timestamp": "2026-12-14T11:30:00Z",
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "model": "gpt-5.4",
                    "last_token_usage": {
                        "input_tokens": 500,
                        "cached_input_tokens": 100,
                        "output_tokens": 50
                    }
                }
            }
        });
        let session_meta = serde_json::json!({
            "timestamp": "2026-12-14T11:29:00Z",
            "type": "session_meta",
            "payload": { "id": "sess_a", "account_id": "ws_shared_codex" }
        });
        let content = format!("{session_meta}\n{line}\n");
        fs::write(codex_a.join("s1.jsonl"), &content).unwrap();
        fs::write(codex_b.join("s2.jsonl"), &content).unwrap();

        #[cfg(unix)]
        let codex_a_link = {
            let link = dir.path().join("codex-a-symlink");
            std::os::unix::fs::symlink(&codex_a, &link).unwrap();
            link
        };

        let store_a = UsageStore::open_in_memory().unwrap();
        let store_b = UsageStore::open_in_memory().unwrap();
        let store_link = UsageStore::open_in_memory().unwrap();
        let store_host2 = UsageStore::open_in_memory().unwrap();

        let scan_a = scan_v1_local_usage_cached_with_host_id(
            &UsageScanRoots { claude_projects: vec![], codex_sessions: vec![codex_a.clone()], agy_conversations: vec![] },
            &[],
            now_ms,
            DayZone::Utc,
            &[],
            &store_a,
            Some("host-alpha-1"),
        );
        let scan_b = scan_v1_local_usage_cached_with_host_id(
            &UsageScanRoots { claude_projects: vec![], codex_sessions: vec![codex_b.clone()], agy_conversations: vec![] },
            &[],
            now_ms,
            DayZone::Utc,
            &[],
            &store_b,
            Some("host-alpha-1"),
        );
        let scan_host2 = scan_v1_local_usage_cached_with_host_id(
            &UsageScanRoots { claude_projects: vec![], codex_sessions: vec![codex_a.clone()], agy_conversations: vec![] },
            &[],
            now_ms,
            DayZone::Utc,
            &[],
            &store_host2,
            Some("host-beta-2"),
        );
        #[cfg(unix)]
        let scan_link = scan_v1_local_usage_cached_with_host_id(
            &UsageScanRoots { claude_projects: vec![], codex_sessions: vec![codex_a_link], agy_conversations: vec![] },
            &[],
            now_ms,
            DayZone::Utc,
            &[],
            &store_link,
            Some("host-alpha-1"),
        );

        let local_secret = [0x11u8; 32];
        let cloud_secret = [0x22u8; 32];
        let active_a = HashMap::from([(RuntimeId::Codex, acct_a.clone())]);
        let empty_limits = HashMap::new();

        // 1. Zero and empty secrets MUST be refused (no zero-key aliases!).
        assert!(project_usage_summary_for_secret(
            Some(&scan_a),
            &active_a,
            &empty_limits,
            &[0u8; 32],
            now_ms,
            false,
            &[],
        )
        .is_none());
        assert!(project_usage_summary_for_secret(
            Some(&scan_a),
            &active_a,
            &empty_limits,
            &[],
            now_ms,
            false,
            &[],
        )
        .is_none());

        // 2. Local vs Cloud secrets produce disjoint `use_*` and disjoint `logsrc_*`.
        let sum_local = project_usage_summary_for_secret(
            Some(&scan_a),
            &active_a,
            &empty_limits,
            &local_secret,
            now_ms,
            false,
            &[],
        )
        .unwrap();
        let sum_cloud_a = project_usage_summary_for_secret(
            Some(&scan_a),
            &active_a,
            &empty_limits,
            &cloud_secret,
            now_ms,
            false,
            &[],
        )
        .unwrap();
        let sum_cloud_b = project_usage_summary_for_secret(
            Some(&scan_b),
            &active_a,
            &empty_limits,
            &cloud_secret,
            now_ms,
            false,
            &[],
        )
        .unwrap();
        let sum_cloud_host2 = project_usage_summary_for_secret(
            Some(&scan_host2),
            &active_a,
            &empty_limits,
            &cloud_secret,
            now_ms,
            false,
            &[],
        )
        .unwrap();

        assert_ne!(sum_local.accounts[0].id, sum_cloud_a.accounts[0].id);
        assert_ne!(
            sum_local.sources.get(&RuntimeId::Codex),
            sum_cloud_a.sources.get(&RuntimeId::Codex)
        );
        // Same provider account across two physical log dirs on same host AND across two hosts ->
        // IDENTICAL canonical `use_*`, DISTINCT authenticated `logsrc_*`!
        assert_eq!(sum_cloud_a.accounts[0].id, sum_cloud_b.accounts[0].id);
        assert_eq!(sum_cloud_a.accounts[0].id, sum_cloud_host2.accounts[0].id);
        assert_ne!(
            sum_cloud_a.sources.get(&RuntimeId::Codex),
            sum_cloud_b.sources.get(&RuntimeId::Codex),
            "distinct physical log dirs on same host must yield distinct logsrc_*"
        );
        assert_ne!(
            sum_cloud_a.sources.get(&RuntimeId::Codex),
            sum_cloud_host2.sources.get(&RuntimeId::Codex),
            "distinct hosts must yield distinct logsrc_*"
        );
        #[cfg(unix)]
        {
            let sum_cloud_link = project_usage_summary_for_secret(
                Some(&scan_link),
                &active_a,
                &empty_limits,
                &cloud_secret,
                now_ms,
                false,
                &[],
            )
            .unwrap();
            assert_eq!(
                sum_cloud_a.sources.get(&RuntimeId::Codex),
                sum_cloud_link.sources.get(&RuntimeId::Codex),
                "symlink to the same physical Codex log dir must yield equal logsrc_*"
            );
        }

        // 3. Bound live limits:
        //    (a) Unattributed live limits (`account_id: None`) MUST NEVER be stamped onto `active_a`.
        let lim_58 = vec![RuntimeLimitSummary {
            window: LimitWindowKind::Weekly,
            remaining: Some(0.58),
            reset_at: Some(now_ms + 86_400_000),
            observed_at: Some(now_ms),
            limited: false,
        }];
        let unattributed = HashMap::from([(
            RuntimeId::Codex,
            BoundLiveLimits {
                account_id: None,
                limits: lim_58.clone(),
            },
        )]);
        let sum_unattr = project_usage_summary_for_secret(
            Some(&scan_a),
            &active_a,
            &unattributed,
            &cloud_secret,
            now_ms,
            false,
            &[],
        )
        .unwrap();
        assert!(
            sum_unattr.accounts.iter().all(|a| a.windows.is_empty()),
            "unattributed live limits must NEVER be stamped onto active account"
        );

        //    (b) Live limits bound to `acct_a` stay bound to `acct_a` even after active switches to `acct_b`.
        let bound_to_a = HashMap::from([(
            RuntimeId::Codex,
            BoundLiveLimits {
                account_id: Some(acct_a.clone()),
                limits: lim_58,
            },
        )]);
        let active_b = HashMap::from([(RuntimeId::Codex, acct_b.clone())]);
        let sum_switched = project_usage_summary_for_secret(
            Some(&scan_a),
            &active_b,
            &bound_to_a,
            &cloud_secret,
            now_ms,
            false,
            &[],
        )
        .unwrap();
        let synced_a = runtime_quota_account_alias(&cloud_secret, RuntimeId::Codex, &acct_a);
        let synced_b = runtime_quota_account_alias(&cloud_secret, RuntimeId::Codex, &acct_b);
        let entry_a = sum_switched
            .accounts
            .iter()
            .find(|a| a.id == synced_a)
            .expect("acct_a keeps its own bound limits");
        assert_eq!(entry_a.windows.len(), 1);
        assert!((entry_a.windows[0].remaining.unwrap() - 0.58).abs() < 1e-6);
        if let Some(entry_b) = sum_switched.accounts.iter().find(|a| a.id == synced_b) {
            assert!(
                entry_b.windows.is_empty(),
                "acct_a's live limits must NEVER leak onto active acct_b"
            );
        }

        // 4. Disabled runtime omitted completely from accounts, sources, and history.
        let sum_disabled = project_usage_summary_for_secret(
            Some(&scan_a),
            &active_a,
            &bound_to_a,
            &cloud_secret,
            now_ms,
            false,
            &[RuntimeId::Codex],
        )
        .unwrap();
        assert!(sum_disabled.accounts.is_empty());
        assert!(!sum_disabled.sources.contains_key(&RuntimeId::Codex));
        assert!(sum_disabled
            .history
            .as_ref()
            .is_none_or(|h| h.days.is_empty()));

        // 5. Wire schema validation + privacy boundary (no raw acct_*, host_id, or dir paths).
        let wire = serde_json::to_value(&sum_switched).unwrap();
        validate_usage_summary_wire(&wire, now_ms).expect("wire schema must validate");
        let wire_str = serde_json::to_string(&wire).unwrap();
        assert!(!wire_str.contains(&acct_a));
        assert!(!wire_str.contains(&acct_b));
        assert!(!wire_str.contains("ws_shared_codex"));
        assert!(!wire_str.contains("host-alpha-1"));
        assert!(!wire_str.contains("codex-a"));
    }
}
