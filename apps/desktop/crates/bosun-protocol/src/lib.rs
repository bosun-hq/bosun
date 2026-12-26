//! Wire-compatible Bosun v0 protocol types, identity verification, keyring, and E2EE envelopes.
//!
//! Matches `@bosun/protocol` and `@bosun/identity`.

pub mod envelopes;
pub mod history;
pub mod identity;
pub mod types;

pub use envelopes::{
    RelayAuthChallenge, RelayAuthMessage, RelayAuthMode, build_command, build_discovery,
    build_frame, build_meta, build_record, open_command, open_discovery, open_frame, open_meta,
    open_record, parse_command_envelope, parse_discovery_envelope, parse_frame_envelope,
    parse_meta_envelope, parse_record_envelope, relay_auth_digest, relay_auth_response,
    verify_and_open_discovery, verify_discovery_envelope,
};
pub use history::{OpenedRecord, open_thread_history};
pub use identity::{
    AccountSettingEnvelope, CommittedKey, CutoffItem, CutoffKey, DeviceEntry, DeviceIdentity,
    DeviceInfo, DeviceList, DeviceOp, DeviceRole, EMPTY_META_CURSOR, EMPTY_META_CURSOR_HASH,
    GrantEnvelope, IdentityError, JoinRequest, Keyring, ListCheckpoint, LocalIdentityBundle,
    LocalProjectAddChallenge, LocalProjectAddProof, LocalProjectDirectory, OpenedGrant,
    ParsedGrant, StoredDevice, ThreadDeletedEnvelope, ThreadDeletionHead, ThreadDescriptor,
    ThreadKeyAuthority, VerifiedLocalProjectAdd, build_add_entry, build_genesis_entry, build_grant,
    build_key_active_entry, build_key_entry, build_revoke_entry, build_thread_grant,
    commit_thread_key, committed_account_key, create_device, create_local_identity_bundle,
    device_from_secrets, empty_meta_cursor, entry_hash, equal_meta_cursor, export_device,
    extend_meta_cursor, import_device, join_request, local_project_add_challenge,
    local_project_add_proof, meta_envelope_digest, open_escrow_grant, open_grant,
    open_local_project_add_proof, parse_account_setting_envelope, parse_checkpoint,
    parse_device_entry, parse_grant, parse_meta_stream_cursor, parse_thread_deleted,
    require_account_settings_write_key, sign_thread_deleted, valid_recovery_box_key,
    verify_account_setting_envelope, verify_grant, verify_join_request, verify_journaled_thread_deletion, verify_key_authority,
    verify_local_project_add_challenge, verify_recovery_keys, verify_thread_deleted_envelope,
};
pub use types::{
    RuntimeBuildState, ArtifactKind, Checkpoint, CommandEnvelope, CommandHeader, DiscoveryEnvelope,
    DiscoveryHeader, FRAME_BOOT_LIMIT, FRAME_FRESHNESS_MS, FRAME_FUTURE_MS, FrameAcceptStatus,
    FrameBody, FrameCounter, FrameEnvelope, FrameHeader, FrameReplayWindow, Hlc, HlcClock,
    InventoryBody, ItemKind, ItemStatus, LimitWindowKind, LoginState, MAX_COMMAND_TEXT_UNITS,
    MAX_ENVELOPE_BYTES, MetaEnvelope, MetaHeader, MetaState, MetaStreamCursor, MetaUpdate,
    ModelEffort, NativeIds, PROTOCOL_VERSION, PeerMessage, PermissionMode, ProjectInventory,
    QueueAck, QueueItem, QueueOp, QueueStatus, QueueVia, ReadPosition, RecordBody, RecordEnvelope,
    RecordFrame, RecordHeader, RuntimeId, RuntimeLimitSummary, RuntimeMetadata, RuntimeModel,
    RuntimeQuotaGroup, RuntimeQuotaWindow, RuntimeSummary, TaskSpawnRequest, TaskState,
    TypedRecordBody, UsageDayInventory, UsageSnapshotInventory, WorkStatus, WorkspaceMode,
    compare_hlc, compare_read_position, merge_meta,
};
