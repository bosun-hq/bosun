//! Native Rust `bosund` daemon crate for Bosun.
//!
//! Strictly locked to the 3 V1 active runtimes: `claude`, `codex`, and `agy`.

pub const VERSION: &str = env!("BOSUN_VERSION");
pub const BUILD_COMMIT: Option<&str> = option_env!("BOSUN_BUILD_COMMIT");

pub mod approvals;
mod automation_dispatch;
pub mod browser_share;
pub mod config;
pub mod crypto;
pub mod direct_lan;
pub mod engine;
mod engine_dispatch;
pub mod files;
pub mod identity_ext;
mod local_pairing;
pub mod local_relay;
pub mod orchestration;
pub mod plan_lifecycle;
pub mod project_add;
pub mod projects;
pub mod protocol;
pub mod prs;
pub mod queue;
pub mod relay;
pub(crate) mod runtime_handoff;
pub mod runtimes;
pub mod s3_storage;
mod recall;
mod secret_fetch;
mod secrets;
pub mod service;
pub mod store;
pub mod takeover;
pub mod task_mcp;
mod task_delivery;
mod task_outcome;
mod peer_commands;
mod task_actions;
mod task_followup;
mod task_peers;
mod task_queue;
mod task_refs;
mod task_schema;
pub mod task_store;
mod task_watch;
mod thread_removal;
pub mod terminal;
pub mod thread_ops;
pub mod tool_images;
pub mod upgrade;
mod uplink;
pub mod usage_history;
pub mod wake;
