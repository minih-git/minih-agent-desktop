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

/// The waits a bot arms for itself: the table and its two partial indexes,
/// verbatim for the fresh schema and the v47 -> v48 step so the two cannot
/// drift.
///
/// A **wait** is one promise to come back: "when PR #336's CI ends", "before
/// 15:40". `on_json` is the event filter and `by_at` the deadline; at least one
/// is present, so `expires_at` is always meaningful (the deadline, or creation
/// plus seven days). `status` is one-way — armed, then fired or cancelled —
/// and `mail` is the same owed/sent ledger the item events use, so a wake-up
/// survives a crash between firing and delivery.
pub(crate) const BOT_WAITS_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS bot_waits (
  id                 TEXT PRIMARY KEY,
  bot_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- The item this wait watches, when it watches one. `SET NULL` on delete so
  -- dismissing an item never strands a wait nobody can find.
  item_id            TEXT REFERENCES bot_items(id) ON DELETE SET NULL,
  -- One line the person reads in the Auto-run list ("PR #336's CI ends").
  title              TEXT NOT NULL CHECK (
                       length(title) > 0 AND length(title) <= 120
                       AND instr(title, char(0)) = 0
                     ),
  -- What to do when it fires, both outcomes written out.
  prompt             TEXT NOT NULL CHECK (
                       length(prompt) > 0 AND length(prompt) <= 2000
                       AND instr(prompt, char(0)) = 0
                     ),
  -- The event filter; NULL means a plain timed reminder.
  on_json            TEXT,
  -- The deadline in milliseconds; at least one of the two is present.
  by_at              INTEGER,
  -- `by_at`, or creation plus seven days: every wait has a moment it is due.
  expires_at         INTEGER NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('armed', 'fired', 'cancelled')),
  -- {kind:'event'|'deadline'|'expired', at, event?}
  fired_reason_json  TEXT,
  mail               TEXT CHECK (mail IN ('owed', 'sent')),
  -- Audit only: who typed the words of the turn that created it.
  created_turn_origin TEXT CHECK (created_turn_origin IN ('owner', 'host')),
  created_at         INTEGER NOT NULL,
  fired_at           INTEGER,
  cancelled_at       INTEGER,
  CHECK (on_json IS NOT NULL OR by_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_bot_waits_armed
  ON bot_waits(expires_at) WHERE status = 'armed';
CREATE INDEX IF NOT EXISTS idx_bot_waits_owed
  ON bot_waits(bot_session_id) WHERE mail = 'owed';
"#;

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
    // The waits a bot arms for itself. Additive and `IF NOT EXISTS`, so a file
    // that already ran this step keeps its rows.
    tx.execute_batch(BOT_WAITS_DDL)
        .map_err(|error| anyhow!("create the bot waits table: {error}"))?;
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

    fn table(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            params![name],
            |row| row.get(0),
        )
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
        assert!(
            table(db.conn(), "bot_waits"),
            "the waits a bot arms for itself need their table"
        );
        assert_eq!(violations(db.conn()), 0);
    }

    #[test]
    fn a_wait_needs_an_event_or_a_deadline_and_a_title_it_can_show() {
        let (_dir, db, _path) = database();
        insert_session(db.conn(), "bot-1");
        let insert = |on_json: Option<&str>, by_at: Option<i64>, title: &str| {
            db.conn().execute(
                "INSERT INTO bot_waits (id, bot_session_id, title, prompt, on_json, by_at,
                     expires_at, status, created_at)
                 VALUES (?1, 'bot-1', ?2, 'come back', ?3, ?4, 99, 'armed', 1)",
                params![format!("wait-{title}"), title, on_json, by_at],
            )
        };
        // Neither an event nor a deadline: nothing could ever make it due.
        assert!(insert(None, None, "nothing to wait for").is_err());
        // One of the two is enough.
        assert!(insert(Some("{}"), None, "an event").is_ok());
        assert!(insert(None, Some(99), "a deadline").is_ok());
        // The title is what the Auto-run list shows, so it has to be a line.
        assert!(insert(None, Some(99), &"x".repeat(121)).is_err());
    }

    #[test]
    fn upgrading_from_v47_keeps_every_row_and_adds_the_columns() {
        let (_dir, db, _path) = database();
        db.conn()
            .execute_batch(
                "DROP INDEX IF EXISTS idx_turn_queue_idempotency;
                 ALTER TABLE turn_queue DROP COLUMN origin;
                 ALTER TABLE turns DROP COLUMN origin;
                 DROP TABLE IF EXISTS bot_waits;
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
        assert!(table(db.conn(), "bot_waits"), "v48 creates the waits table");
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
