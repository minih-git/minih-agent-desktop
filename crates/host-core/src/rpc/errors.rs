//! The one place a host RPC error gets its transport slot.
//!
//! [INPUT]: `crate::rpc::JsonRpcError` for the wire shape; the authority table in
//!   `docs/spec/03-runtime/06-host-rpc-protocol.md` §7 for the slot of every
//!   `errorCode`.
//! [OUTPUT]: `slot_of` (the string → numeric table), typed constructors
//!   (`invalid_params`, `invalid_argument`, `not_found`, `session_not_found`,
//!   `conflict`, `internal`, `unauthorized`, `unsupported`,
//!   `host_error`), and `host_error_with_data` for a handler that must attach
//!   fields next to `errorCode`.
//! [POS]: `rpc/`'s single error factory. Every handler in `rpc/` and in the
//!   adjacent RPC surfaces builds its `JsonRpcError` here, so no call site spells
//!   a numeric slot. `crates/host-core/src/rpc/errors_tests.rs` parses the spec
//!   table and asserts this table equals it in both directions.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use serde_json::json;
use serde_json::Value;

use super::JsonRpcError;

/// The slot `INTERNAL` occupies. Used only as the fallback for an unregistered
/// code, so a handler's mistake still produces a well-formed response.
const INTERNAL_SLOT: i64 = 1000;

/// Slots that are not a table row: the JSON-RPC protocol error a request line
/// earns before any method runs.
pub(crate) const PARSE_ERROR_SLOT: i64 = -32700;

/// The numeric slot `docs/spec/03-runtime/06-host-rpc-protocol.md` §7 assigns to
/// a string `errorCode`.
///
/// The string is the contract a caller matches on; the number is transport
/// detail. Both live here so a handler never repeats one of them, and
/// `errors_tests` asserts this list equals the spec table in both directions.
pub(crate) const SLOTS: &[(&str, i64)] = &[
    ("INTERNAL", 1000),
    ("UNAUTHORIZED", 1001),
    ("HOST_SHUTTING_DOWN", 1001),
    ("INVALID_PARAMS", 1002),
    ("INVALID_ARGUMENT", 1002),
    ("MODEL_ALIAS_TOO_LONG", 1002),
    ("MODEL_BINDINGS_DEGRADED", 1002),
    ("LIMIT_EXCEEDED", 1002),
    ("SCHEDULE_NOT_DUE", 1002),
    ("SCHEDULE_ALREADY_RUNNING", 1002),
    ("TOOL_DISABLED_IN_PLAN", 1002),
    ("SHELL_NOT_FOUND", 1002),
    ("CREDENTIAL_SLOT_NOT_DECLARED", 1002),
    ("CREDENTIAL_INVALID", 1002),
    ("CREDENTIAL_INSTANCE_REQUIRED", 1002),
    ("CREDENTIAL_LIMIT", 1002),
    ("PROJECT_MEMORY_TOO_LARGE", 1002),
    ("COMMAND_SHELL_INVALID", 1002),
    ("CAPABILITY_UNAVAILABLE", 1002),
    ("NOT_FOUND", 1007),
    ("SESSION_NOT_FOUND", 1007),
    ("CREDENTIAL_NOT_CONFIGURED", 1007),
    ("PLUGIN_NOT_FOUND", 1007),
    ("TOOL_DENIED", 1004),
    ("UNSUPPORTED", 1004),
    ("RATE_LIMITED", 1006),
    ("CONFLICT", 1008),
    ("AGENT_BUSY", 1008),
    ("MEMORY_REVISION_CONFLICT", 1008),
    ("MEMORY_DUPLICATE_CONTENT", 1008),
    ("PLAN_CONFIGURATION_BLOCKED", 1008),
    ("TOOL_TURN_CANCELLED", 1008),
    ("IDEMPOTENCY_CONFLICT", 1008),
    ("TOOL_BUSY", 1008),
    ("INVALID_STATE", 1008),
    ("MEMORY_UNDO_CONFLICT", 1008),
    ("MEMORY_UNDO_ALREADY_DONE", 1008),
    ("PLUGIN_INVALID", 1009),
    ("PLUGIN_LOAD_FAILED", 1010),
    ("PROTOCOL_MISMATCH", 1011),
    ("PLUGIN_INTEGRITY", 1012),
    ("PLUGIN_PERMISSION_DENIED", 1013),
    ("PERMISSION_DENIED", 1013),
    ("PLUGIN_NETWORK", 1014),
    ("METHOD_NOT_FOUND", -32601),
    ("CONFIG_SYNC_INVALID", 1002),
    ("CONFIG_SYNC_LIMIT_EXCEEDED", 1002),
    ("CONFIG_SYNC_UNSUPPORTED", 1002),
    ("CONFIG_SYNC_CRYPTO", 1002),
    ("CONFIG_SYNC_MAPPING_REQUIRED", 1002),
    ("CONFIG_SYNC_VERSION_SKEW", 1002),
    ("CONFIG_SYNC_SKIPPED_SYMLINK", 1002),
    ("CONFIG_SYNC_LOCKED", 1001),
    ("CONFIG_SYNC_CONFLICT", 1008),
    ("CONFIG_SYNC_SECURITY", 1013),
    ("TURN_RUNNING", 1000),
    ("CONFIG_SYNC_AUTH", 1000),
    ("CONFIG_SYNC_DEPENDENCY", 1000),
    ("CONFIG_SYNC_IO", 1000),
    ("CONFIG_SYNC_NETWORK", 1000),
    ("CONFIG_SYNC_RATE_LIMIT", 1000),
    ("CONFIG_SYNC_REDIRECT", 1000),
    ("CONFIG_SYNC_REMOTE", 1000),
    ("CONFIG_SYNC_SERVER", 1000),
    ("CONFIG_SYNC_TIMEOUT", 1000),
    ("MCP_INVALID", 1015),
    ("PLAN_INTERNAL", 1015),
    ("PLAN_REQUIRES_INTERACTIVE_SESSION", 1015),
    ("PLAN_SESSION_NOT_FOUND", 1015),
    ("PLAN_WORKSPACE_REQUIRED", 1015),
    ("PLAN_APPROVAL_TIMEOUT", 1015),
    ("PLAN_APPROVAL_STALE", 1015),
    ("PLAN_APPROVAL_INTERRUPTED", 1015),
    ("PLAN_EXECUTION_INTERRUPTED", 1015),
    ("SKILL_INVALID", 1016),
    ("SUBAGENT_INVALID", 1017),
    ("CAPABILITY_INVALID", 1018),
    ("PLUGIN_CANCELLED", 1019),
    ("WORKTREE_NOT_GIT", 1025),
    ("WORKTREE_CONFLICT", 1025),
    ("WORKTREE_PROJECT_DIRTY", 1025),
    ("WORKTREE_MISSING", 1025),
    ("WORKTREE_REMOTE_UNSUPPORTED", 1025),
    ("MEMORY_EMPTY_CONTENT", 1026),
    ("MEMORY_CONTENT_TOO_LARGE", 1026),
    ("MEMORY_RATIONALE_TOO_LARGE", 1026),
    ("MEMORY_INVALID_FIELD", 1026),
    ("MEMORY_CREDENTIAL_DETECTED", 1026),
    ("MEMORY_PROVENANCE_REQUIRED", 1026),
    ("MEMORY_TOMBSTONED", 1026),
    // The item ledger (ADR bot-home-items-waits §5): an item with live work
    // cannot be finished, and a closed item only takes comments. Both are
    // refusals a caller acts on, so neither travels as INTERNAL.
    ("ITEM_HAS_LIVE_WORK", 1027),
    ("ITEM_CLOSED", 1027),
    ("HOST_OVERLOADED", -32029),
    ("HOST_RPC_TIMEOUT", -32030),
];

/// Slots whose `errorCode` the spec table records as a documented family: codes
/// that share one slot without being listed one by one. A wildcard covers every
/// code starting with its prefix.
pub(crate) const FAMILIES: &[(&str, i64)] = &[("PLAN_", 1015), ("WORKTREE_", 1025)];

/// The slot of one `errorCode`, or `None` when no row and no family covers it.
///
/// §7 also keeps `NOT_FOUND` on the legacy 1003 slot for old callers. Nothing in
/// this crate answers that slot: a missing entity reports 1007, the slot the
/// current table gives the same string.
pub(crate) fn slot_of(error_code: &str) -> Option<i64> {
    if let Some((_, slot)) = SLOTS.iter().find(|(code, _)| *code == error_code) {
        return Some(*slot);
    }
    FAMILIES
        .iter()
        .find(|(prefix, _)| error_code.starts_with(prefix))
        .map(|(_, slot)| *slot)
}

/// One `errorCode` on its documented slot, with a message the caller can read.
///
/// The string is never replaced. A dynamic path hands over a code a domain layer
/// chose; rewriting it to `INTERNAL` would silently change what every caller of
/// that path receives. A code with no documented slot still travels as itself and
/// lands on the `INTERNAL` slot, which is the transport detail such a code gets,
/// and it is logged so the gap stays visible.
///
/// This fallback is a safety net, not a resting place: `errors_tests` scans the
/// crate's domain error prefixes and fails when one is neither registered nor
/// listed as intentionally unregistered.
pub(crate) fn host_error(error_code: &str, message: impl ToString) -> JsonRpcError {
    let message = message.to_string();
    let slot = match slot_of(error_code) {
        Some(slot) => slot,
        None => {
            tracing::warn!(
                error_code,
                "host RPC error code has no documented slot; answering the INTERNAL slot"
            );
            INTERNAL_SLOT
        }
    };
    JsonRpcError {
        code: slot,
        message,
        data: Some(json!({ "errorCode": error_code })),
    }
}

/// One `errorCode` with extra fields beside it, for a refusal that carries state
/// (the files a conflict named, for example).
pub(crate) fn host_error_with_data(
    error_code: &str,
    message: impl ToString,
    mut data: Value,
) -> JsonRpcError {
    let error = host_error(error_code, message);
    // The extra fields ride beside the code; the code itself is whatever
    // `host_error` answered, so the two halves cannot disagree.
    data["errorCode"] = json!(error_code);
    JsonRpcError {
        code: error.code,
        message: error.message,
        data: Some(data),
    }
}
pub(crate) fn invalid_params(message: impl ToString) -> JsonRpcError {
    host_error("INVALID_PARAMS", message)
}

pub(crate) fn invalid_argument(message: impl ToString) -> JsonRpcError {
    host_error("INVALID_ARGUMENT", message)
}

pub(crate) fn not_found(message: impl ToString) -> JsonRpcError {
    host_error("NOT_FOUND", message)
}

pub(crate) fn session_not_found(message: impl ToString) -> JsonRpcError {
    host_error("SESSION_NOT_FOUND", message)
}

pub(crate) fn conflict(message: impl ToString) -> JsonRpcError {
    host_error("CONFLICT", message)
}

pub(crate) fn unauthorized(message: impl ToString) -> JsonRpcError {
    host_error("UNAUTHORIZED", message)
}

pub(crate) fn unsupported(message: impl ToString) -> JsonRpcError {
    host_error("UNSUPPORTED", message)
}

/// A failure in the host itself. `error` is rendered, never re-wrapped: the
/// message is what the user sees in the transcript.
pub(crate) fn internal(error: impl ToString) -> JsonRpcError {
    host_error("INTERNAL", error.to_string())
}
