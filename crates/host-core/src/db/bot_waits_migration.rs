//! Schema v47 -> v48: who typed the words of a turn, and the waits a bot arms
//! for itself (ADR bot-home-items-waits §7 and §9).
//!
//! A turn has an **origin**: `owner` when the person's own message opened it,
//! `host` when Main started it on its own — item mail, the greeting, a wake-up.
//! The fact lives on the turn row because that is the only copy every reader
//! can reach: Main used to keep it in a map keyed by the Agent Host's queue id
//! while every tool call carried the durable turn id, so the lookup missed and
//! the dispatcher fell back to `owner` — a failure that opened the ceiling
//! instead of closing it. The queue row carries the same value so a turn
//! restored after a restart keeps the origin it was enqueued with.
//!
//! Every statement here is additive: nullable columns that a long-lived file
//! gains without a rewrite, and `IF NOT EXISTS` tables. A re-run is a no-op, and
//! the fresh-schema path executes the same text through [`turn_origin_ddl`].

use super::schema_probe::has_column;
use super::*;
use rusqlite::Transaction;

/// The definition both origin columns share. A value outside the two names the
/// rule is a naming mistake, not a third kind of turn, so the column refuses it
/// wherever it is written.
pub(crate) const TURN_ORIGIN_DEFINITION: &str = "TEXT CHECK (origin IN ('owner', 'host'))";

/// The two tables that carry a turn's origin: the durable turn row the host
/// reads, and the queue row that outlives a restart.
pub(crate) const TURN_ORIGIN_TABLES: [&str; 2] = ["turns", "turn_queue"];

/// The `ALTER TABLE` statements the fresh schema applies, so a new file ends up
/// with exactly the shape the migration produces.
pub(crate) fn turn_origin_ddl() -> String {
    TURN_ORIGIN_TABLES
        .iter()
        .map(|table| format!("ALTER TABLE {table} ADD COLUMN origin {TURN_ORIGIN_DEFINITION};"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Apply the v48 shape inside the caller's transaction.
pub(crate) fn migrate_v47_to_v48_tx(tx: &Transaction<'_>) -> Result<()> {
    for table in TURN_ORIGIN_TABLES {
        // A file created from the current fresh schema, or a step that stopped
        // before its stamp, is completed rather than restarted.
        if !has_column(tx, table, "origin")? {
            tx.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN origin {TURN_ORIGIN_DEFINITION};"
            ))
            .map_err(|error| anyhow!("add {table}.origin: {error}"))?;
        }
    }
    tx.pragma_update(None, "user_version", 48i64)?;
    Ok(())
}

/// Run the step on a real file: back up the v47 file, then one transaction that
/// either produces the v48 shape and stamps it, or changes nothing.
pub(crate) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 47)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v47_to_v48_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v47 to v48 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Database, SCHEMA_VERSION};

    fn database() -> (tempfile::TempDir, Database, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        (dir, db, path)
    }

    fn version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    fn column(conn: &Connection, table: &str, name: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            params![table, name],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn violations(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    fn insert_session(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO sessions (id, title, role, created_at, updated_at)
             VALUES (?1, 'Repo steward', 'bot', 1, 1)",
            params![id],
        )
        .unwrap();
    }

    fn insert_turn(conn: &Connection, id: &str, session: &str, origin: Option<&str>) {
        conn.execute(
            "INSERT INTO turns (id, session_id, status, started_at, origin)
             VALUES (?1, ?2, 'running', 1, ?3)",
            params![id, session, origin],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turn_queue (id, session_id, principal, input_hash, content,
                 permission_mode, position, created_at, origin)
             VALUES (?1, ?2, 'desktop', 'hash', 'hello', 'ask', 1, 1, ?3)",
            params![format!("queue-{id}"), session, origin],
        )
        .unwrap();
    }

    #[test]
    fn a_new_file_is_born_at_v48_with_both_origin_columns() {
        let (_dir, db, _path) = database();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        assert_eq!(SCHEMA_VERSION, 48);
        for table in TURN_ORIGIN_TABLES {
            assert!(
                column(db.conn(), table, "origin"),
                "{table}.origin is missing"
            );
        }
        assert_eq!(violations(db.conn()), 0);
    }

    #[test]
    fn upgrading_from_v47_keeps_every_row_and_adds_the_columns() {
        let (_dir, db, _path) = database();
        db.conn()
            .execute_batch(
                "DROP INDEX IF EXISTS idx_turn_queue_idempotency;
                 ALTER TABLE turn_queue DROP COLUMN origin;
                 ALTER TABLE turns DROP COLUMN origin;
                 PRAGMA user_version = 47;",
            )
            .unwrap();
        insert_session(db.conn(), "bot-1");
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at)
                 VALUES ('turn-1', 'bot-1', 'completed', 5)",
                [],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO turn_queue (id, session_id, principal, input_hash, content,
                     permission_mode, position, created_at)
                 VALUES ('queue-1', 'bot-1', 'desktop', 'hash', 'hello', 'ask', 1, 6)",
                [],
            )
            .unwrap();
        let before = violations(db.conn());

        let tx = db.conn().unchecked_transaction().unwrap();
        migrate_v47_to_v48_tx(&tx).unwrap();
        tx.commit().unwrap();

        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        for table in TURN_ORIGIN_TABLES {
            assert!(
                column(db.conn(), table, "origin"),
                "{table}.origin is missing"
            );
        }
        // Nothing was rewritten: the old rows are still there with a NULL origin.
        let turns: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM turns", [], |row| row.get(0))
            .unwrap();
        let queued: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM turn_queue", [], |row| row.get(0))
            .unwrap();
        assert_eq!((turns, queued), (1, 1));
        let origin: Option<String> = db
            .conn()
            .query_row("SELECT origin FROM turns WHERE id = 'turn-1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(origin, None);
        assert_eq!(violations(db.conn()), before);
    }

    #[test]
    fn the_column_refuses_a_third_kind_of_turn() {
        let (_dir, db, _path) = database();
        insert_session(db.conn(), "bot-1");
        let refused = db.conn().execute(
            "INSERT INTO turns (id, session_id, status, started_at, origin)
             VALUES ('turn-1', 'bot-1', 'running', 1, 'system')",
            [],
        );
        assert!(
            refused.is_err(),
            "a third origin value must not be storable"
        );
    }

    #[test]
    fn running_the_step_twice_changes_nothing() {
        let (_dir, db, _path) = database();
        insert_session(db.conn(), "bot-1");
        insert_turn(db.conn(), "turn-1", "bot-1", Some("host"));
        let tx = db.conn().unchecked_transaction().unwrap();
        migrate_v47_to_v48_tx(&tx).unwrap();
        tx.commit().unwrap();
        // The stamp is already v48, but the step must still be a no-op: the
        // columns exist and the rows keep their values.
        let origin: Option<String> = db
            .conn()
            .query_row("SELECT origin FROM turns WHERE id = 'turn-1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(origin.as_deref(), Some("host"));
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
    }
}
