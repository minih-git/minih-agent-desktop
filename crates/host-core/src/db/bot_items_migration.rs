//! Schema v46 -> v47: the bot's item ledger, the questions it asks, its event
//! timeline with the owed/sent mail flag, and the two columns that put a task
//! under an item (ADR bot-home-items-waits §5).
//!
//! An **item** is one deliverable or one decision a bot owes its owner. It has a
//! status the host derives, a completion standard, the tasks and pull requests
//! hanging off it, and a timeline. A question the item is waiting on is its own
//! row, so "who was asked what, and was it answered" is a fact rather than a
//! sentence in a transcript. An event carries `mail = 'owed'` when the bot has
//! not yet been told about it, and `sent` once Main delivered it — the flag is
//! what makes a delivery at-least-once instead of best-effort.
//!
//! Every statement is additive: four tables that did not exist and two nullable
//! columns on `tasks`. No row is rewritten, so a long-lived file keeps
//! everything it had, and `IF NOT EXISTS` makes a re-run a no-op. The only
//! constraint the fresh schema and this step must agree on is the whole point of
//! [`BOT_ITEMS_DDL`] living here: both paths execute the same text.

use super::schema_probe::has_column;
use super::*;
use rusqlite::Transaction;

/// The four tables and their indexes, verbatim for the fresh schema and the
/// v46 -> v47 step so the two cannot drift.
///
/// `bot_items.number` is the integer a person reads — "item 3" — and it is
/// unique per bot, so a snapshot number can never name two items. The bounds the
/// host enforces are written beside the columns they bound, because a CHECK is
/// the only copy of a rule that survives a caller that forgot to read the code.
pub(crate) const BOT_ITEMS_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS bot_items (
  id                 TEXT PRIMARY KEY,
  bot_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- Counts from 1 inside one bot. What the person reads, not a rowid.
  number             INTEGER NOT NULL CHECK (number >= 1),
  -- The conversation the item was opened in; NULL when it came from a briefing.
  origin_session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  title              TEXT NOT NULL CHECK (
                       length(title) > 0 AND length(title) <= 120
                       AND instr(title, char(0)) = 0
                     ),
  -- Markdown. The standard the owner reads to decide whether it is finished.
  description        TEXT,
  done_means         TEXT,
  status             TEXT NOT NULL CHECK (status IN (
                       'planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'
                     )),
  -- Required while `status = 'waiting'`: an item that is waiting must say on what.
  waiting_note       TEXT,
  close_note         TEXT,
  version            INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  last_activity_at   INTEGER NOT NULL,
  closed_at          INTEGER,
  UNIQUE (bot_session_id, number)
);
CREATE INDEX IF NOT EXISTS idx_bot_items_open
  ON bot_items(bot_session_id, status, last_activity_at DESC);

CREATE TABLE IF NOT EXISTS bot_item_links (
  item_id  TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('task', 'pr', 'url')),
  -- A task id, a full pull-request URL, or a URL.
  ref      TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, kind, ref)
);

CREATE TABLE IF NOT EXISTS bot_item_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  -- created / status / comment / answer / link / task_stage / closed / ...
  kind       TEXT NOT NULL,
  actor      TEXT NOT NULL CHECK (actor IN ('bot', 'person', 'host')),
  data_json  TEXT NOT NULL CHECK (length(data_json) <= 8192),
  -- NULL for an event the bot has no reason to hear about; the two other values
  -- are the delivery ledger Main drains and settles.
  mail       TEXT CHECK (mail IN ('owed', 'sent')),
  -- `task-stage:<taskId>:<stageSeq>` and its siblings: one event per fact even
  -- when the writing path runs twice.
  dedupe_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_item_events_owed
  ON bot_item_events(id) WHERE mail = 'owed';
CREATE INDEX IF NOT EXISTS idx_bot_item_events_item
  ON bot_item_events(item_id, id DESC);

CREATE TABLE IF NOT EXISTS bot_item_questions (
  id              TEXT PRIMARY KEY,
  item_id         TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  -- One line, ends in a question mark. The card shows exactly this.
  ask             TEXT NOT NULL CHECK (
                    length(ask) > 0 AND length(ask) <= 140
                    AND instr(ask, char(0)) = 0
                  ),
  -- 0 to 4 answers of up to 80 characters each, as a JSON array.
  options_json    TEXT NOT NULL,
  -- Index into `options_json`, or NULL when nothing is recommended.
  recommended     INTEGER,
  opened_at       INTEGER NOT NULL,
  answered_at     INTEGER,
  answer_event_id INTEGER,
  -- Set when a newer set of questions replaced this one unanswered.
  superseded_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bot_item_questions_open
  ON bot_item_questions(item_id) WHERE answered_at IS NULL AND superseded_at IS NULL;
"#;

/// `(column, definition)` for the columns this step adds to `tasks`.
pub(crate) const TASK_ITEM_COLUMNS: [(&str, &str); 2] = [
    // The item a task was dispatched for. NULL for a task somebody started
    // directly, and `SET NULL` on delete so dismissing a task never blocks.
    (
        "item_id",
        "TEXT REFERENCES bot_items(id) ON DELETE SET NULL",
    ),
    // The definition a worker runs under when the item named one, so a
    // dispatched task can be a different role than the bot that dispatched it.
    ("worker_definition", "TEXT"),
];

/// The partial index the close guard and the item detail both read: the live
/// tasks of one item.
pub(crate) const TASK_ITEM_INDEX: &str = "CREATE INDEX IF NOT EXISTS idx_tasks_item
  ON tasks(item_id) WHERE item_id IS NOT NULL;";

/// The `ALTER TABLE` statements for the fresh schema, so a new file ends up with
/// exactly the shape the migration produces.
pub(crate) fn bot_items_task_ddl() -> String {
    TASK_ITEM_COLUMNS
        .iter()
        .map(|(column, definition)| format!("ALTER TABLE tasks ADD COLUMN {column} {definition};"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Apply the v47 shape inside the caller's transaction.
pub(crate) fn migrate_v46_to_v47_tx(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(BOT_ITEMS_DDL)
        .map_err(|error| anyhow!("create the bot item tables: {error}"))?;
    for (column, definition) in TASK_ITEM_COLUMNS {
        // A file created from the current fresh schema, or a step that stopped
        // before its stamp, is completed rather than restarted.
        if !has_column(tx, "tasks", column)? {
            tx.execute_batch(&format!(
                "ALTER TABLE tasks ADD COLUMN {column} {definition};"
            ))
            .map_err(|error| anyhow!("add tasks.{column}: {error}"))?;
        }
    }
    tx.execute_batch(TASK_ITEM_INDEX)
        .map_err(|error| anyhow!("create idx_tasks_item: {error}"))?;
    tx.pragma_update(None, "user_version", 47i64)?;
    Ok(())
}

/// Run the step on a real file: back up the v46 file, then one transaction that
/// either produces the v47 shape and stamps it, or changes nothing.
pub(crate) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 46)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v46_to_v47_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v46 to v47 migration; backup {} remains",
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

    fn table(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            params![name],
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

    /// Leave a file exactly as v46 wrote it: the four tables and the two columns
    /// gone, and real rows in the tables that matter still there.
    fn downgrade_to_v46(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_tasks_item;
             ALTER TABLE tasks DROP COLUMN worker_definition;
             ALTER TABLE tasks DROP COLUMN item_id;
             DROP TABLE IF EXISTS bot_item_questions;
             DROP TABLE IF EXISTS bot_item_events;
             DROP TABLE IF EXISTS bot_item_links;
             DROP TABLE IF EXISTS bot_items;
             PRAGMA user_version = 46;",
        )
        .unwrap();
    }

    fn insert_bot(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO sessions (id, title, role, created_at, updated_at)
             VALUES (?1, 'Repo steward', 'bot', 1, 1)",
            params![id],
        )
        .unwrap();
    }

    fn insert_task(conn: &Connection, id: &str, employee: &str) {
        conn.execute(
            "INSERT INTO sessions (id, title, role, created_at, updated_at)
             VALUES (?1, 'Task', 'task', 1, 1)",
            params![format!("{id}-session")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, employee_session_id, session_id, title, origin, stage, created_at)
             VALUES (?1, ?2, ?3, 'Existing task', 'direct', 'working', 1)",
            params![id, employee, format!("{id}-session")],
        )
        .unwrap();
    }

    /// Every table and column this step is responsible for, so one list proves
    /// both halves.
    fn shape(conn: &Connection) -> Vec<(String, Vec<(String, String, bool, Option<String>)>)> {
        let mut tables: Vec<String> = conn
            .prepare(
                "SELECT name FROM sqlite_master
                  WHERE type='table' AND name IN
                        ('bot_items','bot_item_links','bot_item_events','bot_item_questions')
                  ORDER BY name",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<String>>>()
            .unwrap();
        tables.push("tasks".to_string());
        tables
            .into_iter()
            .map(|name| {
                let columns = conn
                    .prepare(
                        "SELECT name, type, \"notnull\", dflt_value
                           FROM pragma_table_info(?1) ORDER BY name",
                    )
                    .unwrap()
                    .query_map(params![name], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                    })
                    .unwrap()
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .unwrap();
                (name, columns)
            })
            .collect()
    }

    #[test]
    fn an_empty_file_is_created_at_the_schema_head_with_the_four_tables() {
        let (_dir, db, _path) = database();
        let conn = db.conn();
        assert_eq!(version(conn), SCHEMA_VERSION);
        // The four tables are v47's gift; later steps only add their own.
        for name in [
            "bot_items",
            "bot_item_links",
            "bot_item_events",
            "bot_item_questions",
        ] {
            assert!(table(conn, name), "{name} is missing from a fresh file");
        }
        for name in ["item_id", "worker_definition"] {
            assert!(column(conn, "tasks", name), "tasks.{name} is missing");
        }
        assert_eq!(violations(conn), 0);
    }

    #[test]
    fn an_existing_v46_file_gains_the_tables_and_keeps_its_rows() {
        let (_dir, db, path) = database();
        let conn = db.conn();
        downgrade_to_v46(conn);
        insert_bot(conn, "bot");
        insert_task(conn, "task", "bot");
        let sessions_before: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        drop(db);

        let db = Database::open(&path).unwrap();
        let conn = db.conn();
        assert_eq!(version(conn), SCHEMA_VERSION);
        assert!(crate::db::migration_backup_path(&path, 46).exists());
        assert!(table(conn, "bot_items"));
        assert!(column(conn, "tasks", "item_id"));
        assert!(column(conn, "tasks", "worker_definition"));
        // Nothing a v46 file held moved: no row was rewritten or dropped.
        let sessions_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(sessions_after, sessions_before);
        let (id, title, item): (String, String, Option<String>) = conn
            .query_row(
                "SELECT id, title, item_id FROM tasks WHERE id = 'task'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(id, "task");
        // The row is the one v46 wrote: the migration adds shapes, it does not
        // touch a task. `stage` is left to the startup fence, which is a
        // different step with its own tests.
        assert_eq!(title, "Existing task");
        // No backfill: a task from before this version was dispatched for
        // nothing an item records, and guessing one would claim an intent
        // nobody expressed.
        assert!(item.is_none());
        assert_eq!(violations(conn), 0);
    }

    #[test]
    fn the_step_is_idempotent_and_matches_the_fresh_schema() {
        let (dir, db, path) = database();
        let conn = db.conn();
        downgrade_to_v46(conn);
        for _ in 0..2 {
            let tx = conn.unchecked_transaction().unwrap();
            migrate_v46_to_v47_tx(&tx).unwrap();
            tx.commit().unwrap();
        }
        assert_eq!(version(conn), 47);
        assert!(column(conn, "tasks", "item_id"));
        drop(db);

        let db = Database::open(&path).unwrap();
        let fresh = Database::open(&dir.path().join("fresh.sqlite")).unwrap();
        assert_eq!(shape(db.conn()), shape(fresh.conn()));
    }
}
