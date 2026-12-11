//! [INPUT]: the `turns` row a settlement names — its `origin` — and whether the
//!   caller asked for quiet. Nothing else: the reply's text is the caller's
//!   business, because the host never reads a model's answer.
//! [OUTPUT]: `effective_quiet` — the one decision four outlets obey, plus the
//!   audit record of what was asked and what was granted.
//! [POS]: the quiet half of a turn settlement (ADR bot-home-items-waits §9). It
//!   sits between `sessions::end_turn_settling` and the four places a finished
//!   turn becomes visible: the notification row, the desktop's chime and native
//!   banner, the RACP push, and the unread badge.
//!
//! The rule is one sentence — a quiet turn is a turn the **host** started whose
//! answer the caller declared quiet — and it is here rather than in each outlet
//! because four copies of a security rule is four chances to disagree. The
//! origin is read from the turn row, which only the host writes: Main cannot
//! assert that a turn was the host's, and a renderer cannot reach this at all.
//!
//! Failing closed is the whole of it. A turn with no origin, an unknown origin,
//! no turn row, or a caller who did not ask for quiet yields `quiet == false`,
//! which is the old behavior: the person is notified. The reverse — treating an
//! unrecognized state as quiet — would silently swallow the answer to something
//! they asked for.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use crate::db::{params, Database, OptionalExtension, Result};
use serde::{Deserialize, Serialize};

/// The one turn origin that may be quiet. `owner` is the person themselves.
pub const ORIGIN_HOST: &str = "host";

/// What the caller asked for, and what the turn's own row allowed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietDecision {
    /// The effective answer: the four outlets skip only when this is `true`.
    pub quiet: bool,
    /// What the caller asked for, recorded so a refusal is visible in a log
    /// rather than merely absent.
    pub requested: bool,
    /// The turn row's origin, or `None` when the turn or its origin is absent.
    pub origin: Option<String>,
}

/// Whether this settlement may be quiet, and why.
///
/// `requested` is the caller's declaration; it is honoured only for a turn the
/// host itself opened. Anything else — an owner turn, a turn with no recorded
/// origin, a turn that does not exist — is not quiet, so the notification path
/// stays exactly as it was before this rule existed.
pub fn effective_quiet(db: &Database, turn_id: &str, requested: bool) -> Result<QuietDecision> {
    let origin: Option<Option<String>> = db
        .conn()
        .prepare_cached("SELECT origin FROM turns WHERE id = ?1")?
        .query_row(params![turn_id], |row| row.get(0))
        .optional()?;
    let origin = origin.flatten();
    let quiet = requested && origin.as_deref() == Some(ORIGIN_HOST);
    Ok(QuietDecision {
        quiet,
        requested,
        origin,
    })
}

/// How one turn ended, and whether its settlement was quiet.
///
/// This is the question a *push* asks after the turn has settled. The RACP
/// push is raised from the Agent Host's own close, which can run before the
/// durable settlement lands, so it cannot carry the verdict with it; it asks the
/// owner of the verdict instead of re-deriving it from the session's rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnEnding {
    /// `running`, or the terminal status the settlement wrote.
    pub status: String,
    /// Whether that settlement was quiet. A turn that has not ended is not quiet.
    pub quiet: bool,
}

/// What became of one turn, for a caller that only knows its id.
pub fn ending(db: &Database, turn_id: &str) -> Result<Option<TurnEnding>> {
    let row: Option<(String, Option<String>)> = db
        .conn()
        .prepare_cached("SELECT status, origin FROM turns WHERE id = ?1")?
        .query_row(params![turn_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    Ok(row.map(|(status, origin)| TurnEnding {
        quiet: status != "running" && origin.as_deref() == Some(ORIGIN_HOST),
        status,
    }))
}

/// The same decision, reading a transaction's own view of the turn.
///
/// `end_turn_settling` already holds an open transaction when it decides whether
/// to write the notification row, and a second connection's read inside that
/// window would see the row as it was before the settlement. One rule, two
/// readers, so the outlet inside the transaction cannot disagree with the three
/// outside it.
pub(crate) fn effective_quiet_in(
    tx: &rusqlite::Transaction<'_>,
    turn_id: &str,
    requested: bool,
) -> Result<QuietDecision> {
    let origin: Option<Option<String>> = tx
        .prepare_cached("SELECT origin FROM turns WHERE id = ?1")?
        .query_row(params![turn_id], |row| row.get(0))
        .optional()?;
    let origin = origin.flatten();
    let quiet = requested && origin.as_deref() == Some(ORIGIN_HOST);
    Ok(QuietDecision {
        quiet,
        requested,
        origin,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A database holding one running turn per requested `(turn id, origin)`.
    ///
    /// Each turn gets its own session: a session holds at most one running turn
    /// (the schema's own guarantee), and these cases are about the origin the
    /// turn row carries, not about queueing.
    fn db_with_turns(origins: &[(&str, Option<&str>)]) -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        for (turn_id, origin) in origins {
            let session =
                crate::sessions::create_session(&db, None, None, None, None, None).unwrap();
            db.conn()
                .execute(
                    "INSERT INTO turns (id, session_id, status, started_at, origin)
                     VALUES (?1, ?2, 'running', 1, ?3)",
                    params![turn_id, session.id, origin],
                )
                .unwrap();
        }
        (dir, db)
    }

    #[test]
    fn a_host_turn_that_asked_for_quiet_is_quiet() {
        let (_dir, db) = db_with_turns(&[("t", Some("host"))]);
        let decision = effective_quiet(&db, "t", true).unwrap();
        assert!(decision.quiet);
        assert_eq!(decision.origin.as_deref(), Some("host"));
    }

    #[test]
    fn an_owner_turn_is_never_quiet() {
        // The person's own question is always answered, whatever the caller says.
        let (_dir, db) = db_with_turns(&[("t", Some("owner"))]);
        let decision = effective_quiet(&db, "t", true).unwrap();
        assert!(!decision.quiet);
        assert!(decision.requested);
        assert_eq!(decision.origin.as_deref(), Some("owner"));
    }

    #[test]
    fn a_turn_with_no_origin_is_not_quiet() {
        // Fail closed: an origin this build does not know is not the host's.
        let (_dir, db) = db_with_turns(&[("t", None)]);
        let decision = effective_quiet(&db, "t", true).unwrap();
        assert!(!decision.quiet);
        assert_eq!(decision.origin, None);
    }

    #[test]
    fn a_turn_that_does_not_exist_is_not_quiet() {
        let (_dir, db) = db_with_turns(&[]);
        let decision = effective_quiet(&db, "missing", true).unwrap();
        assert!(!decision.quiet);
        assert_eq!(decision.origin, None);
    }

    #[test]
    fn a_host_turn_that_did_not_ask_for_quiet_is_not_quiet() {
        let (_dir, db) = db_with_turns(&[("t", Some("host"))]);
        let decision = effective_quiet(&db, "t", false).unwrap();
        assert!(!decision.quiet);
        assert!(!decision.requested);
    }

    #[test]
    fn a_settled_host_turn_reads_as_quiet_and_a_running_one_does_not() {
        // The push asks after the close, so a turn that has not settled yet is
        // never reported quiet — the answer would be a guess.
        let (_dir, db) = db_with_turns(&[("t", Some("host"))]);
        assert_eq!(
            ending(&db, "t").unwrap(),
            Some(TurnEnding {
                status: "running".into(),
                quiet: false
            })
        );
        db.conn()
            .execute("UPDATE turns SET status = 'completed' WHERE id = 't'", [])
            .unwrap();
        assert_eq!(
            ending(&db, "t").unwrap(),
            Some(TurnEnding {
                status: "completed".into(),
                quiet: true
            })
        );
    }

    #[test]
    fn a_settled_owner_turn_never_reads_as_quiet() {
        let (_dir, db) = db_with_turns(&[("t", Some("owner"))]);
        db.conn()
            .execute("UPDATE turns SET status = 'completed' WHERE id = 't'", [])
            .unwrap();
        assert_eq!(ending(&db, "t").unwrap().unwrap().quiet, false);
    }

    #[test]
    fn an_unknown_turn_has_no_ending() {
        let (_dir, db) = db_with_turns(&[]);
        assert_eq!(ending(&db, "missing").unwrap(), None);
    }

    #[test]
    fn the_transaction_reader_makes_the_same_decision() {
        let (_dir, db) =
            db_with_turns(&[("host-turn", Some("host")), ("owner-turn", Some("owner"))]);
        let tx = db.conn().unchecked_transaction().unwrap();
        assert!(effective_quiet_in(&tx, "host-turn", true).unwrap().quiet);
        assert!(!effective_quiet_in(&tx, "owner-turn", true).unwrap().quiet);
        assert!(!effective_quiet_in(&tx, "absent", true).unwrap().quiet);
    }
}
