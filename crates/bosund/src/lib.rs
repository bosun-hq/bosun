//! Native Rust `bosund` daemon crate for Bosun.
//!
//! Strictly locked to the 3 V1 active runtimes: `claude`, `codex`, and `agy`.

pub const VERSION: &str = env!("BOSUN_VERSION");
pub const BUILD_COMMIT: Option<&str> = option_env!("BOSUN_BUILD_COMMIT");

mod account_copies;
mod account_store;
pub mod approvals;
mod automation_dispatch;
pub mod browser_share;
mod command_ledger;
mod commands;
pub mod config;
pub mod crypto;
pub mod direct_lan;
pub mod engine;
mod engine_dispatch;
pub mod files;
pub mod identity_ext;
mod live_reply;
mod local_pairing;
pub mod local_relay;
pub mod orchestration;
pub mod plan_lifecycle;
pub mod project_add;
pub mod projects;
pub mod protocol;
pub mod prs;
mod push;
pub mod queue;
mod record_size;
pub mod relay;
mod run_progress;
pub(crate) mod runtime_handoff;
pub mod runtimes;
pub mod s3_storage;
mod secret_fetch;
mod secrets;
pub mod service;
pub mod store;
pub mod takeover;
pub mod task_mcp;
pub mod task_store;
pub mod terminal;
mod thread_deletion;
mod thread_fork;
mod blob_renewal;
mod thread_settings;
mod s3_deletes;
mod thread_grants;
mod thread_limit;
pub mod thread_ops;
pub mod tool_images;
pub mod upgrade;
mod uplink;
pub mod usage_history;
pub mod wake;
