//! [INPUT]: a `rusqlite` handle that derefs to `Connection` — the live
//!   connection of an open file, or the `Transaction` a migration step runs in.
//! [OUTPUT]: `has_column` and `has_table`.
//! [POS]: the only schema probe in `db`. A migration asks whether a column or a
//!   table is already present before it adds it, so a re-run is idempotent and a
//!   file created by a newer build is not damaged.
//!
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use rusqlite::Connection;

use super::Result;

/// Whether `table` already has a column named `column`.
///
/// Two probes used to spell this query themselves in eleven files; the argument
/// binding was the only thing that ever differed, so the spelling lives here.
pub(crate) fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        rusqlite::params![table, column],
        |row| row.get(0),
    )?)
}

/// Whether the file already holds a table named `table`.
pub(crate) fn has_table(conn: &Connection, table: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        rusqlite::params![table],
        |row| row.get(0),
    )?)
}
