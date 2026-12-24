//! Native Rust `bosund` daemon crate for Bosun.
//!
//! Strictly locked to the 3 V1 active runtimes: `claude`, `codex`, and `agy`.

pub const VERSION: &str = env!("BOSUN_VERSION");
pub const BUILD_COMMIT: Option<&str> = option_env!("BOSUN_BUILD_COMMIT");

pub mod approvals;
pub mod artifacts;
mod automation_dispatch;
pub mod browser_share;
pub mod config;
pub mod crypto;
pub mod direct_lan;
pub mod editor;
pub mod engine;
pub mod enroll;
mod engine_dispatch;
pub mod files;
pub mod identity_ext;
mod local_changes;
mod local_pairing;
pub mod local_relay;
pub mod local_state;
pub mod login_path;
mod machine_sign_in;
pub mod orchestration;
mod pairing;
pub mod plan_lifecycle;
pub mod project_add;
pub mod project_clone;
pub mod projects;
pub mod protocol;
pub mod prs;
pub mod queue;
pub mod relay;
pub(crate) mod runtime_handoff;
pub mod runtimes;
pub mod s3_storage;
mod secret_fetch;
mod secrets;
pub mod service;
pub mod service_manager;
pub mod sign_out;
pub mod store;
pub mod takeover;
pub mod task_mcp;
pub mod task_store;
pub mod terminal;
pub mod terminal_access;
mod thread_move;
pub mod thread_ops;
pub mod tool_images;
pub mod upgrade;
mod uplink;
pub mod usage_history;
pub mod wake;
pub mod workspace_bundle;
