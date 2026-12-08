//! What a parameter reader does, stated once.
//!
//! [INPUT]: `super::params` and the three copies it replaced
//!   (`conversation_archive/rpc.rs`, `rpc/memory_rpc.rs`,
//!   `rpc/plugin_tasks_rpc.rs`), whose disagreements these cases pin.
//! [OUTPUT]: assertions that a stray-whitespace value is trimmed before it is used
//!   and trimmed away to nothing is refused, that an absent and an empty optional
//!   stay distinct, and that a bounded read names its bound.
//! [POS]: the behaviour half of the batch-7 decision; the guard half is the
//!   `rpc-param-reader` concept in `docs/architecture/canonical-implementations.json`.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use serde_json::json;

use super::params::{
    integer_array, optional_bool, optional_i64, optional_str, optional_text, required_str,
    required_text, string_array,
};

fn code(error: &super::JsonRpcError) -> String {
    error
        .data
        .as_ref()
        .and_then(|data| data.get("errorCode"))
        .and_then(|code| code.as_str())
        .unwrap_or_default()
        .to_string()
}

#[test]
fn a_required_string_comes_back_trimmed() {
    // B5: the learned-memory reader returned the untrimmed text and then looked
    // an id up with the spaces still in it, so an existing id read as missing.
    let params = json!({ "id": "  mem_01J  " });
    assert_eq!(required_str(&params, "id").unwrap(), "mem_01J");
}

#[test]
fn a_whitespace_only_required_string_is_refused() {
    let params = json!({ "id": "   " });
    let error = required_str(&params, "id").unwrap_err();
    assert_eq!(error.code, 1002);
    assert_eq!(code(&error), "INVALID_PARAMS");
    assert_eq!(error.message, "id is required");
}

#[test]
fn a_missing_or_non_string_required_value_names_the_key() {
    for params in [json!({}), json!({ "id": 7 }), json!({ "id": null })] {
        let error = required_str(&params, "id").unwrap_err();
        assert_eq!(error.code, 1002);
        assert_eq!(error.message, "id is required");
    }
}

#[test]
fn a_bounded_read_names_the_bound_it_refused() {
    let params = json!({ "title": "a".repeat(11) });
    let error = required_text(&params, "title", 10).unwrap_err();
    assert_eq!(error.code, 1002);
    assert_eq!(error.message, "title must be 1 to 10 characters");

    let params = json!({ "title": "  short  " });
    assert_eq!(required_text(&params, "title", 10).unwrap(), "short");
}

#[test]
fn a_bounded_read_counts_code_points_not_bytes() {
    // A four-byte emoji is one character to the caller who typed it.
    let params = json!({ "title": "😀😀" });
    assert_eq!(required_text(&params, "title", 2).unwrap(), "😀😀");
    assert!(required_text(&params, "title", 1).is_err());
}

#[test]
fn an_absent_optional_and_an_empty_one_stay_distinct() {
    // An update uses `Some("")` to clear a stored value; folding that into
    // `None` would turn "clear this" into "leave it alone".
    assert_eq!(optional_str(&json!({}), "rationale").unwrap(), None);
    assert_eq!(
        optional_str(&json!({ "rationale": null }), "rationale").unwrap(),
        None
    );
    assert_eq!(
        optional_str(&json!({ "rationale": "" }), "rationale").unwrap(),
        Some("")
    );
    assert_eq!(
        optional_str(&json!({ "rationale": " x " }), "rationale").unwrap(),
        Some(" x ")
    );
}

#[test]
fn an_optional_identifier_refuses_a_blank_one() {
    assert_eq!(optional_text(&json!({}), "cursor", 8).unwrap(), None);
    assert_eq!(
        optional_text(&json!({ "cursor": "  c1  " }), "cursor", 8).unwrap(),
        Some("c1")
    );
    let error = optional_text(&json!({ "cursor": "  " }), "cursor", 8).unwrap_err();
    assert_eq!(error.message, "cursor is required");
    let error = optional_text(&json!({ "cursor": 3 }), "cursor", 8).unwrap_err();
    assert_eq!(error.message, "cursor must be a string");
    let error = optional_text(&json!({ "cursor": "123456789" }), "cursor", 8).unwrap_err();
    assert_eq!(error.message, "cursor must be 1 to 8 characters");
}

#[test]
fn an_optional_integer_refuses_a_non_integer() {
    assert_eq!(optional_i64(&json!({}), "limit").unwrap(), None);
    assert_eq!(
        optional_i64(&json!({ "limit": 20 }), "limit").unwrap(),
        Some(20)
    );
    let error = optional_i64(&json!({ "limit": "20" }), "limit").unwrap_err();
    assert_eq!(error.message, "limit must be an integer");
}

#[test]
fn an_optional_boolean_refuses_a_lookalike() {
    assert_eq!(optional_bool(&json!({}), "flag").unwrap(), None);
    assert_eq!(
        optional_bool(&json!({ "flag": false }), "flag").unwrap(),
        Some(false)
    );
    for lookalike in [json!("true"), json!(1)] {
        let error = optional_bool(&json!({ "flag": lookalike }), "flag").unwrap_err();
        assert_eq!(error.message, "flag must be a boolean");
    }
}

#[test]
fn an_absent_array_is_empty_and_a_wrong_element_names_the_rule() {
    assert_eq!(integer_array(&json!({}), "ids").unwrap(), Vec::<i64>::new());
    assert_eq!(
        integer_array(&json!({ "ids": [1, 2] }), "ids").unwrap(),
        vec![1, 2]
    );
    let error = integer_array(&json!({ "ids": [1, "2"] }), "ids").unwrap_err();
    assert_eq!(error.message, "ids must contain integers");

    assert_eq!(
        string_array(&json!({}), "ids").unwrap(),
        Vec::<String>::new()
    );
    let error = string_array(&json!({ "ids": "x" }), "ids").unwrap_err();
    assert_eq!(error.message, "ids must be an array");
}
