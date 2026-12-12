// Relay errors are unsigned. Protocol decisions use the original code; logs use this allowlist.
const RELAY_LOG_CODES = new Set([
  "author_mismatch", "bad_device_id", "bad_genesis", "bad_proof", "bad_signature", "bad_thread_id",
  "decrypt_failed", "device_required", "direct_unavailable", "duplicate_device", "epoch_closed", "epoch_mismatch",
  "fork", "from_mismatch", "invalid", "invalid_json", "key_conflict", "list_behind", "missing_grants",
  "not_client", "not_writer", "prev_mismatch", "record_too_large", "recovery_only", "registration_required",
  "revoked_author", "revoked_device", "rollback", "seq_conflict", "seq_mismatch", "stale", "stale_key",
  "subscription_limit", "superseded", "unauthorized", "unknown_author", "unknown_device", "unknown_key",
  "unknown_thread", "unknown_type", "unsupported_version", "wrong_account", "wrong_recipient", "wrong_scope",
]);

export function relayLogCode(code: unknown): string {
  return typeof code === "string" && RELAY_LOG_CODES.has(code) ? code : "unknown";
}

/** A caller must also recognize the identifier before logging an unsigned relay value. */
export function isBoundedLogId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9_.:-]/.test(value);
}

export function inventoryFailureCode(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  switch (code) {
    case "EACCES": case "EPERM": case "EROFS": return "permission_denied";
    case "ENOENT": case "ENOTDIR": case "EISDIR": return "path_unavailable";
    case "ENOSPC": case "EDQUOT": return "storage_full";
    case "EIO": return "io_error";
    default: return "unknown";
  }
}

/** Never include exception text, arbitrary protocol codes, or socket paths in startup logs. */
export function startupFailureCode(error: unknown): string {
  if (error instanceof ReferenceError) return "reference_error";
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  switch (code) {
    case "EADDRINUSE": return "address_in_use";
    case "ENAMETOOLONG": return "path_too_long";
    case "SQLITE_BUSY": return "database_busy";
    case "enrollment_unavailable": return code;
    default: return inventoryFailureCode(error);
  }
}
