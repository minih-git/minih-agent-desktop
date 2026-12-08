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
