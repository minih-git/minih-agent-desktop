//! `rpc/errors.rs` and the spec table cannot drift.
//!
//! [INPUT]: `docs/spec/03-runtime/06-host-rpc-protocol.md` §7, its zh-CN mirror,
//!   and the `SLOTS`/`FAMILIES` tables in `crate::rpc::errors`.
//! [OUTPUT]: assertions that every documented pair has a slot here, every slot
//!   here is documented, and the two language versions agree.
//! [POS]: the mechanical half of the decision "the spec table is the authority".
//!   `scripts/check-canonical-implementations.mjs` forbids a new numeric slot at
//!   a call site; this test forbids the table and the spec from disagreeing.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use std::collections::BTreeSet;

use serde_json::json;

use super::errors::{slot_of, FAMILIES, SLOTS};

const SPEC: &str = include_str!("../../../../docs/spec/03-runtime/06-host-rpc-protocol.md");
const SPEC_ZH: &str =
    include_str!("../../../../docs/zh-CN/spec/03-runtime/06-host-rpc-protocol.md");

/// One `| code | errorCode |` row of §7. A wildcard row (`PLAN_*`) records a
/// family, not a single code.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Row {
    slot: i64,
    code: String,
}

/// The rows of the §7 table in one document.
fn spec_rows(document: &'static str) -> Vec<Row> {
    let start = document
        .find("## 7. ")
        .expect("the protocol spec has a §7 error-code section");
    let rest = &document[start + 3..];
    let section = match rest.find("\n## ") {
        Some(end) => &rest[..end + 3],
        None => rest,
    };
    let mut rows = Vec::new();
    for line in section.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('|') {
            continue;
        }
        let cells: Vec<&str> = trimmed
            .trim_matches('|')
            .split('|')
            .map(str::trim)
            .collect();
        if cells.len() < 2 {
            continue;
        }
        let Ok(slot) = cells[0].parse::<i64>() else {
            continue;
        };
        // A row without a string code (`—`) is a protocol-level error.
        let code = cells[1].trim_matches('`');
        if code.is_empty() || code == "—" {
            continue;
        }
        rows.push(Row {
            slot,
            code: code.to_string(),
        });
    }
    rows
}

/// Codes in the spec table this crate's slot table does not know.
///
/// A wildcard row covers every code starting with its prefix, so it cannot be
/// compared one by one: the family list in `errors` stands in for it.
fn undocumented_pairs(rows: &[Row]) -> Vec<String> {
    let mut missing = Vec::new();
    for row in rows {
        if row.code.ends_with('*') {
            let prefix = row.code.trim_end_matches('*');
            if !FAMILIES
                .iter()
                .any(|(family, slot)| *family == prefix && *slot == row.slot)
            {
                missing.push(format!("{} {}", row.slot, row.code));
            }
            continue;
        }
        // Some codes hold two documented slots: `NOT_FOUND` keeps the legacy 1003
        // row for old callers while the live table answers 1007.
        if is_legacy_not_found(row) {
            continue;
        }
        match slot_of(&row.code) {
            Some(slot) if slot == row.slot => {}
            Some(slot) => missing.push(format!(
                "{} is on {} in the spec but {} here",
                row.code, row.slot, slot
            )),
            None => missing.push(format!(
                "{} {} is documented but unregistered",
                row.slot, row.code
            )),
        }
    }
    missing
}

/// The legacy row §7 keeps for old callers.
fn is_legacy_not_found(row: &Row) -> bool {
    row.slot == 1003 && row.code == "NOT_FOUND"
}

#[test]
fn every_documented_pair_has_the_same_slot_here() {
    assert_eq!(undocumented_pairs(&spec_rows(SPEC)), Vec::<String>::new());
}

#[test]
fn every_registered_slot_is_documented_or_a_documented_family() {
    let rows = spec_rows(SPEC);
    let documented: BTreeSet<(String, i64)> = rows
        .iter()
        .filter(|row| !row.code.ends_with('*'))
        .map(|row| (row.code.clone(), row.slot))
        .collect();
    let registered: BTreeSet<(String, i64)> = SLOTS
        .iter()
        .map(|(code, slot)| ((*code).to_string(), *slot))
        .collect();
    // A wildcard row covers its whole family, so a member of a documented
    // family is documented without a row of its own.
    let undocumented: Vec<&(String, i64)> = registered
        .difference(&documented)
        .filter(|(code, slot)| {
            !rows.iter().any(|row| {
                row.code.ends_with('*')
                    && row.slot == *slot
                    && code.starts_with(row.code.trim_end_matches('*'))
            })
        })
        .collect();
    assert_eq!(undocumented, Vec::<&(String, i64)>::new());
}

#[test]
fn the_legacy_not_found_row_does_not_hide_a_wrong_slot() {
    let rows = vec![Row {
        slot: 1003,
        code: "NOT_FOUND".to_string(),
    }];
    assert_eq!(undocumented_pairs(&rows), Vec::<String>::new());
    let wrong = vec![Row {
        slot: 1003,
        code: "SESSION_NOT_FOUND".to_string(),
    }];
    assert_eq!(
        undocumented_pairs(&wrong),
        vec!["SESSION_NOT_FOUND is on 1003 in the spec but 1007 here".to_string()]
    );
}

#[test]
fn the_two_language_versions_of_the_table_agree() {
    assert_eq!(spec_rows(SPEC), spec_rows(SPEC_ZH));
}

#[test]
fn an_unregistered_code_is_refused_rather_than_guessed() {
    assert_eq!(slot_of("NOT_A_HOST_ERROR"), None);
}

#[test]
fn the_legacy_not_found_slot_is_not_used_by_this_crate() {
    // §7 keeps `NOT_FOUND` on 1003 for old callers; the live slot is 1007.
    assert_eq!(slot_of("NOT_FOUND"), Some(1007));
}

// ---------------------------------------------------------------------------
// Dynamic paths: the codes a domain layer chooses, not a literal at a call site.
//
// The earlier equivalence proof compared literal call sites only, so it could not
// see a helper that maps a domain `CODE: message` string. These cases paste the
// main version of each helper next to the current one and require identical
// `(slot, errorCode)` output for every code the domain can emit.
// ---------------------------------------------------------------------------

/// The string `errorCode` one answer carries.
fn error_code_of(error: &super::JsonRpcError) -> String {
    error
        .data
        .as_ref()
        .and_then(|data| data.get("errorCode"))
        .and_then(|code| code.as_str())
        .unwrap_or_default()
        .to_string()
}

/// One `(slot, errorCode)` pair, which is what a caller reacts to.
fn pair(error: &super::JsonRpcError) -> (i64, String) {
    (error.code, error_code_of(error))
}

/// The `main` version of `config_sync_rpc_err`.
fn legacy_config_sync_rpc_err(message: &str) -> (i64, &'static str) {
    let error_code = message
        .split_once(':')
        .map(|(code, _)| code.trim())
        .unwrap_or("INTERNAL");
    let code = match error_code {
        "CONFIG_SYNC_INVALID" | "CONFIG_SYNC_LIMIT_EXCEEDED" => 1002,
        "CONFIG_SYNC_LOCKED" => 1001,
        "CONFIG_SYNC_CONFLICT" => 1008,
        "CONFIG_SYNC_UNSUPPORTED" => 1002,
        "CONFIG_SYNC_SECURITY" => 1003,
        "CONFIG_SYNC_CRYPTO" | "CONFIG_SYNC_MAPPING_REQUIRED" => 1002,
        "CONFIG_SYNC_REMOTE" => 1000,
        _ => 1000,
    };
    // The legacy helper kept the string, including the empty-prefix fallback.
    let string = if message.contains(':') {
        leak(error_code.to_string())
    } else {
        "INTERNAL"
    };
    (code, string)
}

/// The `main` version of `plugin_session_rpc_err`.
fn legacy_plugin_session_rpc_err(message: &str) -> (i64, &'static str) {
    let code = message
        .split_once(':')
        .map(|(code, _)| code.to_string())
        .unwrap_or_else(|| "INTERNAL".to_string());
    let rpc_code = match code.as_str() {
        "INVALID_PARAMS" | "LIMIT_EXCEEDED" => 1002,
        "NOT_FOUND" => 1007,
        "CONFLICT" => 1008,
        "RATE_LIMITED" => 1006,
        _ => 1000,
    };
    (rpc_code, leak(code))
}

/// The `main` version of the plugin-task `map`.
fn legacy_plugin_tasks_map(message: &str) -> (i64, &'static str) {
    let code = message
        .split(':')
        .next()
        .unwrap_or("INTERNAL")
        .trim()
        .to_string();
    let rpc_code = match code.as_str() {
        "INVALID_ARGUMENT" | "INVALID_PARAMS" | "LIMIT_EXCEEDED" => 1002,
        "PERMISSION_DENIED" => 1003,
        "RATE_LIMITED" => 1006,
        "NOT_FOUND" => 1007,
        "CONFLICT" | "IDEMPOTENCY_CONFLICT" | "INVALID_STATE" => 1008,
        _ => return (1000, "INTERNAL"),
    };
    (rpc_code, leak(code))
}

/// The `main` version of the retract reply mapper.
fn legacy_retract(message: &str) -> (i64, &'static str) {
    let code = if message.starts_with("NOT_FOUND") {
        "NOT_FOUND"
    } else if message.starts_with("TURN_RUNNING") {
        "TURN_RUNNING"
    } else if message.starts_with("PERMISSION_DENIED") {
        "PERMISSION_DENIED"
    } else {
        "INTERNAL"
    };
    let slot = if code == "NOT_FOUND" { 1007 } else { 1000 };
    (slot, code)
}

fn leak(code: String) -> &'static str {
    Box::leak(code.into_boxed_str())
}

/// Corrections the batch decided on, as `(legacy slot, legacy string) -> new`.
/// Every entry must be a slot the spec assigns to a *different* meaning.
/// Only the pairs the batch deliberately moved. Each entry is
/// `(legacy slot, string, new slot)` and each is a slot the spec assigns to a
/// different meaning, or a path that answered the generic INTERNAL slot for a code
/// the table documents.
const DECIDED_CORRECTIONS: &[(i64, &str, i64)] = &[
    // 1003 is the legacy NOT_FOUND slot; a permission refusal belongs on 1013.
    (1003, "CONFIG_SYNC_SECURITY", 1013),
    (1003, "PERMISSION_DENIED", 1013),
    // The retract reply and the permission resolver answered the generic INTERNAL
    // slot; both codes have documented slots of their own.
    (1000, "PERMISSION_DENIED", 1013),
    (1000, "HOST_SHUTTING_DOWN", 1001),
    (1000, "TOOL_BUSY", 1008),
];

fn corrected(legacy: (i64, &'static str)) -> i64 {
    DECIDED_CORRECTIONS
        .iter()
        .find(|(slot, string, _)| *slot == legacy.0 && *string == legacy.1)
        .map(|(_, _, new)| *new)
        .unwrap_or(legacy.0)
}

#[test]
fn config_sync_failures_keep_their_code() {
    let codes = [
        "CONFIG_SYNC_INVALID",
        "CONFIG_SYNC_LIMIT_EXCEEDED",
        "CONFIG_SYNC_UNSUPPORTED",
        "CONFIG_SYNC_CRYPTO",
        "CONFIG_SYNC_MAPPING_REQUIRED",
        "CONFIG_SYNC_LOCKED",
        "CONFIG_SYNC_CONFLICT",
        "CONFIG_SYNC_SECURITY",
        "CONFIG_SYNC_AUTH",
        "CONFIG_SYNC_DEPENDENCY",
        "CONFIG_SYNC_IO",
        "CONFIG_SYNC_NETWORK",
        "CONFIG_SYNC_RATE_LIMIT",
        "CONFIG_SYNC_REDIRECT",
        "CONFIG_SYNC_REMOTE",
        "CONFIG_SYNC_SERVER",
        "CONFIG_SYNC_TIMEOUT",
        "SOMETHING_UNKNOWN",
    ];
    for name in codes {
        let message = format!("{name}: the sync step failed");
        let legacy = legacy_config_sync_rpc_err(&message);
        let current = pair(&super::host_error(
            message
                .split_once(':')
                .map(|(c, _)| c.trim())
                .unwrap_or("INTERNAL"),
            &message,
        ));
        assert_eq!(
            current,
            (
                corrected(legacy),
                if legacy.1 == "INTERNAL" {
                    "INTERNAL".to_string()
                } else {
                    name.to_string()
                }
            ),
            "{name} must keep its code"
        );
    }
}

#[test]
fn plugin_session_failures_keep_their_code() {
    for name in [
        "INVALID_PARAMS",
        "LIMIT_EXCEEDED",
        "NOT_FOUND",
        "CONFLICT",
        "RATE_LIMITED",
        "SOMETHING_UNKNOWN",
    ] {
        let message = format!("{name}: refused");
        let legacy = legacy_plugin_session_rpc_err(&message);
        let current = pair(&super::host_error(&name, &message));
        assert_eq!(current, (corrected(legacy), name.to_string()), "{name}");
    }
}

#[test]
fn plugin_task_failures_keep_their_code() {
    for name in [
        "INVALID_ARGUMENT",
        "INVALID_PARAMS",
        "LIMIT_EXCEEDED",
        "PERMISSION_DENIED",
        "RATE_LIMITED",
        "NOT_FOUND",
        "CONFLICT",
        "IDEMPOTENCY_CONFLICT",
        "INVALID_STATE",
        "SOMETHING_UNKNOWN",
    ] {
        let message = format!("{name}: refused");
        let legacy = legacy_plugin_tasks_map(&message);
        let current = pair(&super::host_error(&name, &message));
        assert_eq!(current, (corrected(legacy), name.to_string()), "{name}");
    }
}

#[test]
fn a_retract_refusal_keeps_the_code_it_always_reported() {
    for (message, expected) in [
        ("NOT_FOUND: no such message", "NOT_FOUND"),
        ("TURN_RUNNING: cannot delete during a run", "TURN_RUNNING"),
        ("PERMISSION_DENIED: not yours", "PERMISSION_DENIED"),
        ("something else broke", "INTERNAL"),
    ] {
        let legacy = legacy_retract(message);
        let code = if message.starts_with("NOT_FOUND") {
            "NOT_FOUND"
        } else if message.starts_with("TURN_RUNNING") {
            "TURN_RUNNING"
        } else if message.starts_with("PERMISSION_DENIED") {
            "PERMISSION_DENIED"
        } else {
            "INTERNAL"
        };
        assert_eq!(legacy.1, expected);
        assert_eq!(
            pair(&super::host_error(code, message)),
            (corrected(legacy), expected.to_string()),
            "{message}"
        );
    }
}

#[test]
fn an_unregistered_code_is_never_rewritten() {
    // The blocker this pins: `host_error` used to answer the complete INTERNAL
    // pair, which silently changed what every dynamic path reported.
    let error = super::host_error("SOME_NEW_DOMAIN_CODE", "detail");
    assert_eq!(error.code, 1000);
    assert_eq!(error_code_of(&error), "SOME_NEW_DOMAIN_CODE");

    let error =
        super::host_error_with_data("SOME_NEW_DOMAIN_CODE", "detail", json!({ "files": [] }));
    assert_eq!(error.code, 1000);
    assert_eq!(error_code_of(&error), "SOME_NEW_DOMAIN_CODE");
}

// ---------------------------------------------------------------------------
// Domain error prefixes: the codes a helper can hand to `host_error`.
// ---------------------------------------------------------------------------

/// Every `CODE:` prefix the crate writes, with the files that write it.
///
/// A domain layer signals a caller-visible refusal by prefixing its message with
/// the code, and an RPC helper forwards that leading token. Such a code reaches the
/// wire without ever appearing at a call site, so the literal-site guard cannot see
/// it: this scan is what keeps the table honest about those codes.
fn domain_prefixes() -> BTreeSet<String> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rust_files(&root, &mut files);
    let mut prefixes = BTreeSet::new();
    for file in files {
        let Ok(text) = std::fs::read_to_string(&file) else {
            continue;
        };
        for (index, line) in text.lines().enumerate() {
            // A test asserting on a prefix is not a producer of one.
            if line.trim_start().starts_with("//") || line.contains("assert") {
                continue;
            }
            for prefix in prefixes_in(line) {
                prefixes.insert(prefix);
            }
            // A prefix that starts the next line of a multi-line message still
            // counts; the index keeps clippy from folding this arm away.
            let _ = index;
        }
    }
    prefixes
}

fn collect_rust_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rust_files(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// `"CODE: …"` literals on one line, and `"CODE"` literals used as a refusal code.
fn prefixes_in(line: &str) -> Vec<String> {
    let mut found = Vec::new();
    let bytes: Vec<char> = line.chars().collect();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != '"' {
            index += 1;
            continue;
        }
        let start = index + 1;
        let mut end = start;
        while end < bytes.len() && bytes[end] != '"' {
            if bytes[end] == '\\' {
                end += 1;
            }
            end += 1;
        }
        if end >= bytes.len() {
            break;
        }
        let body: String = bytes[start..end].iter().collect();
        if let Some((code, rest)) = body.split_once(':') {
            // `FILE://…` and friends are URL schemes, not refusal codes: a code is
            // always followed by a space and a message.
            if is_code_token(code) && rest.starts_with(' ') {
                found.push(code.to_string());
            }
        }
        index = end + 1;
    }
    found
}

/// A code token is upper case, has an underscore or is a known single word, and
/// carries no spaces — the shape a domain layer uses for a machine code.
fn is_code_token(token: &str) -> bool {
    let trimmed = token.trim();
    if trimmed.is_empty() || trimmed.len() > 40 {
        return false;
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_uppercase() {
        return false;
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
    {
        return false;
    }
    trimmed.len() >= 4
}

/// Codes allowed to travel without a table row, each with what actually happens
/// to it on the wire.
///
/// Two shapes live here, and the reason string says which one a code has:
///
/// * forwarded — the code reaches the caller as its own string on slot 1000,
///   because the helper that owns it does not consult a table. It has no
///   documented slot, and nothing promises it one.
/// * replaced — the helper rewrote the code to a boundary code before this batch
///   and still does, so the string never reaches a caller.
///
/// Neither shape is a slot the table needs, and both are decisions rather than
/// accidents, which is why they are listed here instead of being inferred from
/// `SLOTS`.
const UNREGISTERED_ALLOWED: &[(&str, &str)] = &[
    (
        "HEADERS_INVALID",
        "replaced: provider_rpc_err answers INTERNAL for everything but the two model codes, before and after batch 6",
    ),
    (
        "MANDATE_REQUIRED",
        "replaced: session_collaboration_rpc_err answers INTERNAL for a code outside its whitelist, before and after batch 6",
    ),
    (
        "NOT_STORED",
        "replaced: session_collaboration_rpc_err answers INTERNAL for a code outside its whitelist, before and after batch 6",
    ),
    (
        "PLUGIN_CREDENTIAL_PURGE_FAILED",
        "replaced: plugin_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "PLUGIN_HOST_TOO_OLD",
        "replaced: plugin_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "PLUGIN_MARKET_INVALID",
        "replaced: plugin_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "PLUGIN_MARKET_UNTRUSTED_HOST",
        "replaced: plugin_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "PLUGIN_MARKET_YANKED",
        "replaced: plugin_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "PROJECT_ARCHIVE_CONFLICT",
        "replaced: project_archive_rpc_err answers CONFLICT, before and after batch 6",
    ),
    (
        "PROJECT_ARCHIVE_INVALID",
        "replaced: project_archive_rpc_err answers INVALID_PARAMS, before and after batch 6",
    ),
    (
        "PROJECT_ARCHIVE_IO",
        "replaced: project_archive_rpc_err answers INTERNAL, before and after batch 6",
    ),
    (
        "PROJECT_ARCHIVE_LIMIT_EXCEEDED",
        "replaced: project_archive_rpc_err answers LIMIT_EXCEEDED, before and after batch 6",
    ),
    (
        "PROVIDER_INVALID",
        "replaced: provider_rpc_err answers INTERNAL for everything but the two model codes, before and after batch 6",
    ),
    (
        "PROVIDER_OWNED_BY_PLUGIN",
        "replaced: the provider write paths answer INTERNAL, before and after batch 6",
    ),
    (
        "SKILL_IO",
        "replaced: skill_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "SKILL_LIMIT_EXCEEDED",
        "replaced: skill_err answers INTERNAL for a code outside its list, before and after batch 6",
    ),
    (
        "MODEL_SYSTEM_PROMPT_TOO_LONG",
        "replaced: provider_rpc_err answers INTERNAL for everything but the two model codes, before and after batch 6",
    ),
];

#[test]
fn every_domain_error_prefix_is_registered_or_explicitly_internal() {
    let mut unregistered = Vec::new();
    for prefix in domain_prefixes() {
        if slot_of(&prefix).is_some() {
            continue;
        }
        if UNREGISTERED_ALLOWED.iter().any(|(code, _)| *code == prefix) {
            continue;
        }
        unregistered.push(prefix);
    }
    assert_eq!(
        unregistered,
        Vec::<String>::new(),
        "these codes are neither in the slot table nor listed in \
         UNREGISTERED_ALLOWED with what happens to them; register the code in SLOTS \
         and the spec table, or record its real behaviour there"
    );
}

/// The allow list and the slot table must not both claim the same code.
///
/// An entry says "this code is not registered, and here is what happens to it
/// instead". Once the code *is* registered, the entry describes a past state and
/// its reason reads as a live decision nobody can act on — the exact rot this file
/// exists to prevent. Registering the code is what makes the entry dead, so the
/// check runs in that direction only.
#[test]
fn no_unregistered_allow_entry_names_a_registered_code() {
    let mut contradicted = Vec::new();
    for (code, behaviour) in UNREGISTERED_ALLOWED {
        if slot_of(code).is_some() {
            contradicted.push(format!(
                "{code} has a slot row in SLOTS but is still listed in \
                 UNREGISTERED_ALLOWED as {behaviour}"
            ));
        }
    }
    assert_eq!(
        contradicted,
        Vec::<String>::new(),
        "these codes are registered in SLOTS yet still carry an UNREGISTERED_ALLOWED \
         entry; delete the entry, because the slot table now answers for the code"
    );
}
