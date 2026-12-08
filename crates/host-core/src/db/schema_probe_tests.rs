//! [INPUT]: `super::*` — the connection a probe is handed.
//! [OUTPUT]: the behaviour table for `has_column` and `has_table`.
//! [POS]: proves the one probe answers what the fourteen deleted copies answered,
//!   on a real temp SQLite file, and that a `Transaction` reaches it through
//!   `Deref` exactly as a `Connection` does.
//!
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use super::*;

/// A temp file holding one table with two columns.
fn fixture() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let conn = Connection::open(dir.path().join("probe.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TABLE widget (
           id    INTEGER PRIMARY KEY,
           label TEXT NOT NULL
         );",
    )
    .unwrap();
    (dir, conn)
}

#[test]
fn a_present_column_and_a_present_table_are_both_found() {
    let (_dir, conn) = fixture();
    assert!(has_column(&conn, "widget", "id").unwrap());
    assert!(has_column(&conn, "widget", "label").unwrap());
    assert!(has_table(&conn, "widget").unwrap());
}

#[test]
fn an_absent_column_and_an_absent_table_are_both_refused() {
    let (_dir, conn) = fixture();
    assert!(!has_column(&conn, "widget", "missing").unwrap());
    assert!(!has_column(&conn, "no_such_table", "id").unwrap());
    assert!(!has_table(&conn, "no_such_table").unwrap());
    // A table name is never mistaken for a view, an index, or a trigger.
    conn.execute_batch("CREATE VIEW widget_view AS SELECT id FROM widget;")
        .unwrap();
    assert!(!has_table(&conn, "widget_view").unwrap());
}

#[test]
fn a_transaction_reaches_the_same_probe_as_its_connection() {
    let (_dir, conn) = fixture();
    let tx = conn.unchecked_transaction().unwrap();
    // This is the call shape every migration step uses.
    assert!(has_column(&tx, "widget", "id").unwrap());
    // A column added inside the transaction is visible to the next probe, which
    // is what makes an additive step idempotent on a re-run.
    tx.execute_batch("ALTER TABLE widget ADD COLUMN note TEXT;")
        .unwrap();
    assert!(has_column(&tx, "widget", "note").unwrap());
    assert!(!has_column(&tx, "widget", "note2").unwrap());
}

#[test]
fn a_probe_matches_the_query_each_deleted_copy_wrote() {
    // The fourteen copies spelled one of two queries by hand. Comparing against
    // the same SQL through the same handle is what proves the canonical functions
    // did not quietly change the question they ask.
    let (_dir, conn) = fixture();
    let column_by_hand = |table: &str, column: &str| -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            rusqlite::params![table, column],
            |row| row.get(0),
        )
        .unwrap()
    };
    let table_by_hand = |table: &str| -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            rusqlite::params![table],
            |row| row.get(0),
        )
        .unwrap()
    };
    for (table, column) in [
        ("widget", "id"),
        ("widget", "label"),
        ("widget", "absent"),
        ("absent", "id"),
    ] {
        assert_eq!(
            has_column(&conn, table, column).unwrap(),
            column_by_hand(table, column),
            "column {table}.{column}"
        );
    }
    for table in ["widget", "absent", "sqlite_master"] {
        assert_eq!(
            has_table(&conn, table).unwrap(),
            table_by_hand(table),
            "table {table}"
        );
    }
}
