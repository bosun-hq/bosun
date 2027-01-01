// @bosun/identity: account and device identity (BOS-201), the signed device list and discovery (BOS-203), thread and
// subtask keys (BOS-204). Wire format: docs/protocol.md §11.

export {
  accountFromEntropy, createAccount, createDevice, createRecoveryReplacement, deviceFromSecrets, exportDevice, importDevice, parseRecoveryCode,
  recoveryCodeOf, restoreAccount, ROLES, type AccountKeys, type DeviceIdentity, type Role, type StoredDevice,
} from "./account.ts";
export {
  accountSigner, addEntry, deviceSigner, DeviceList, entryHash, genesisEntry, joinRequest, keyActiveEntry, keyEntry, ListBehindError, MAX_CUTOFF, MAX_CUTOFF_KEYS,
  parseCheckpoint, parseDeviceEntry, recoveryRotateEntry, revokeEntry,
  type AddEntry, type Checkpoint, type CutoffItem, type CutoffKey, type DeviceEntry, type DeviceInfo, type Head, type JoinRequest, type KeyActiveEntry, type KeyEntry,
  type Recipient, type RecoveryRotateEntry, type RevokeEntry, type Signer,
} from "./device-list.ts";
export { isRecoveryGeneration, MAX_RECOVERY_GENERATION, openRecoveryHistory, RecoveryHistory, verifyRecoveryKeys } from "./recovery-history.ts";
export {
  buildRecoveryRotationAbort, buildRecoveryRotationSupport, buildRecoveryRotationSupportRequest,
  parseRecoveryRotationAbort, parseRecoveryRotationSupport, parseRecoveryRotationSupportRequest,
  RECOVERY_ROTATION_ABORT_DOMAIN, recoveryAuthV1Digest, recoveryRotationAbortDigest, recoveryRotationAbortStatement,
  verifyRecoveryRotationAbort, verifyRecoveryRotationSupport, verifyRecoveryRotationSupportRequest,
  type RecoveryRotationAbort, type RecoveryRotationSupport, type RecoveryRotationSupportRequest,
} from "./recovery-support.ts";
export {
  acceptChildKey, accountKey, buildGrant, buildGrants, commitThreadKey, committedAccountKey, cutoffFor, grantThreadKey, keyCommit, Keyring,
  newKey, newThread, openGrant, parseGrant, subtaskKey, threadIdOf, threadKey, verifyGrant, verifyKeyAuthority,
  type CommittedKey, type GrantEnvelope, type GrantReader, type KeyMaterial, type ThreadDescriptor, type ThreadKeyAuthority,
} from "./keys.ts";
export {
  buildDiscovery, isProjectId, openDiscovery, parseDiscovery, readDiscoveredProjects, readProjectSummaries, Reachability, verifyDiscovery,
  type DiscoveredProject, type DiscoveryEnvelope, type Inventory, type PeerStatus, type ProjectSummary,
} from "./discovery.ts";
export { authenticateCommand, authorizeCommand, buildCommand, CLIENT_ONLY_OPS, openCommand, openHistoricalClientCommand, parseCommandEnvelope, recordsProfile, SENSITIVE_OPS } from "./commands.ts";
export { buildPortMessage, openPortMessage } from "./ports.ts";
export { buildTerminalMessage, NonClientTerminalFrame, openTerminalMessage } from "./terminal.ts";
export { localTerminalChallenge, localTerminalProof, openLocalTerminalProof } from "./local-terminal.ts";
export { openRevokedRecordForStaging, openThreadFrame, openThreadHistory, openThreadRecord, recordContext } from "./records.ts";
export { accountIdOf, base32, deviceIdOf, isAccountId, isDeviceId, isKeyId, keyIdOf, keyNumber } from "./ids.ts";
export {
  authenticateThreadMeta, buildThreadMeta, clearVerifiedMetaCache, projectThreadMeta, requireThreadMetaKey,
  stageThreadMetaProofs, type SourcedDraft, type ThreadMetaContext, type ThreadMetaView,
} from "./meta.ts";
export { verifyMetadataCheckpoint } from "./meta-checkpoint.ts";
export {
  createPairShortCode, createQrCode, createWordCode, formatMachinePairUrl, formatPairQr, PAIR_TTL_MS, pairRelayUrl,
  parseMachinePairUrl, parsePairQr, parsePairShortCode, parsePairWords, type PairCode,
} from "./pair-code.ts";
export {
  decoySasCodes, enrollLocalMachine, runPairJoiner, runPairSponsor, type JoinerOptions, type PairInvitationClaim,
  type PairMode, type PairPreview, type PairRequest, type PairResult, type SponsorOptions, type SponsorPreview,
} from "./pairing.ts";
export {
  MemoryRendezvous, PAIR_MAX_BYTES, PAIR_MAX_MESSAGES, PairMailbox, waitForPair,
  type PairLink, type Rendezvous, type RendezvousLink, type RendezvousOptions,
} from "./rendezvous.ts";
export { normalizeRecoveryGroup, prepareFirstDevice } from "./first-device.ts";
export {
  generateRecoveryPassphrase, isRecoveryVaultSlot, openPassphraseRecoveryVault, openPrfRecoveryVault,
  parseRecoveryVaultEnvelope, RECOVERY_VAULT_VERSION, sealPassphraseRecoveryVault, sealPrfRecoveryVault,
  validateRecoveryPassphrase, VAULT_ARGON2_DEFAULT, verifyRecoveryVaultEnvelope,
  type RecoveryVaultEnvelope, type RecoveryVaultKdf, type RecoveryVaultSummary,
} from "./recovery-vault.ts";
export { RUNTIME_BUILD_STATES, LIMIT_WINDOWS, MODEL_EFFORTS, RUNTIME_IDS, type RuntimeBuildState, QUOTA_ERROR_REASONS, readApiKeyHost, readRuntimeModels, readRuntimeQuotaError, readRuntimeSummaries, runtimeLimitIsCurrent, runtimeVersion, type ModelEffort, type RuntimeLimitSummary, type RuntimeModel, type RuntimeQuotaError, type RuntimeQuotaGroup, type RuntimeQuotaWindow, type RuntimeSummary } from "./runtime-inventory.ts";
export {
  AGY_UPDATE_MINIMUM_VERSION, CLAUDE_MINIMUM_VERSION, CANONICAL_VERSION, canonicalRuntimeVersion, compareCanonical, MAX_RUNTIME_UPDATE_BYTES,
  readRuntimeUpdate, RUNTIME_UPDATE_DOCS_RUNTIMES, RUNTIME_UPDATE_KINDS, RUNTIME_UPDATE_REASONS, RUNTIME_UPDATE_SKEW_MS,
  RUNTIME_UPDATE_TTL_MS, runtimeUpdateView, type RuntimeUpdate, type RuntimeUpdateChannel, type RuntimeUpdateHint,
  type RuntimeUpdateKind, type RuntimeUpdateReason, type RuntimeUpdateSourceName, type RuntimeUpdateStatus,
} from "./runtime-update.ts";
export { hasUniqueJsonMembers } from "./discovery-extensions.ts";
export { PairSocket, WebSocketRendezvous } from "./pair-socket.ts";
export { directRelayOffer, LiveRelayConnection, relayCloseDiagnostic, RELAY_TRANSPORT_VERSION } from "./live-relay.ts";
export { isStagingAccountOrigin, stagingAccountEndpoint, stagingRelayEndpoints } from "./staging-relay.ts";
export { DirectQueueBudget, DirectSendQueue, directReconnectDelay } from "./direct-send-queue.ts";
export { parseMachineDirectSet } from "./commands.ts";
export { runtimeQuotaAccountAlias, runtimeQuotaWindowId } from "./runtime-quota.ts";

export {
  compareUsageModelBuckets, isUsageLogSourceId, isUsageModelId, readUsageSummary, shiftUsageDay, USAGE_ACCOUNTS_PER_RUNTIME, USAGE_CLOCK_SKEW_MS, USAGE_DAYS,
  USAGE_CALENDAR_DAYS, USAGE_CALENDAR_WEEKS, USAGE_EXTENDED_DAYS, USAGE_HOURS, USAGE_HOUR_MS, USAGE_QUOTA_RUNTIMES, USAGE_RUNTIMES, USAGE_STALE_MS,
  USAGE_MODEL_DAY_ROWS, USAGE_MODEL_HOUR_ROWS, type UsageModelBucket, type UsageModelBreakdown,
  type UsageRuntime, type UsageSummary, type UsageSummaryAccount, type UsageSummaryDay,
  type UsageSummaryExtension, type UsageSummaryHour,
} from "./usage-summary.ts";
export { readNativeImportReport, type NativeImportReport } from "./native-import-report.ts";
export * from "./push.ts";
export {
  LOCAL_PROJECT_ADD_BYTES, LOCAL_PROJECT_ADD_MS, localProjectAddChallenge, verifyLocalProjectAddChallenge,
  localProjectAddProof, openLocalProjectAddProof, readLocalProjectAddResult,
  type LocalProjectAddResult, type LocalProjectSelection,
} from "./local-project-add.ts";
export {
  checkThreadDeleteDeadline, hasThreadDeleteWelcome, parseThreadDeleteCommand, parseThreadDeleted,
  parseThreadDeletions, parseThreadDeletionsPage, parseThreadDeleteResult, parseThreadDeleteState,
  parseThreadDeleteStatus, signThreadDeleted, verifyThreadDeleted, THREAD_DELETE, THREAD_DELETE_MAX_TTL_MS,
  THREAD_DELETION_PAGE_BYTES, THREAD_DELETION_PAGE_ROWS, type ThreadDeleteCommand, type ThreadDeleted,
  type ThreadDeleteResult, type ThreadDeleteState, type ThreadDeleteStatus, type ThreadDeletionHead,
  type ThreadDeletionPin, type ThreadDeletions, type ThreadDeletionsPage,
} from "./thread-deletion.ts";
