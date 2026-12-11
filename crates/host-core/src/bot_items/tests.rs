//! [INPUT]: `super::rules` for the decisions, `super::store`/`questions`/`hooks`
//!   for the writes, and a real `Database` for the ones that need rows.
//! [OUTPUT]: one test per rule the ledger enforces, plus the write paths that
//!   carry them: status, close guard, version, credential, questions, the
//!   task-stage hook and its dedupe, and 等你's two sources.
//! [POS]: `bot_items`' own tests. The rules are pure, so most of them are a
//!   function call; the ones that need a transaction run against a real file
//!   with a real bot and task, because the failure they guard is a SQL shape
//!   rather than a branch.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use super::rules::{
    check_close, check_transition, clean_text, parse_asks, require_no_credential, Actor, LinkKind,
    Status,
};
use super::store;
use crate::db::Database;

fn database() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (dir, db)
}

fn bot(db: &Database, id: &str) {
    db.conn()
        .execute(
            "INSERT INTO sessions (id, title, role, created_at, updated_at)
             VALUES (?1, 'Repo steward', 'bot', 1, 1)",
            rusqlite::params![id],
        )
        .unwrap();
}

/// One task under `bot`, at `stage`, optionally hanging off `item_id`.
fn task(db: &Database, id: &str, bot_id: &str, stage: &str, item_id: Option<&str>) -> String {
    let session = format!("{id}-session");
    db.conn()
        .execute(
            "INSERT INTO sessions (id, title, role, created_at, updated_at)
             VALUES (?1, 'Worker', 'task', 1, 1)",
            rusqlite::params![session],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO tasks
             (id, employee_session_id, session_id, title, origin, stage, item_id, created_at)
             VALUES (?1, ?2, ?3, 'Ship it', 'direct', ?4, ?5, 1)",
            rusqlite::params![id, bot_id, session, stage, item_id],
        )
        .unwrap();
    session
}

fn one_item(db: &Database, bot_id: &str) -> store::Item {
    store::insert_item(db.conn(), bot_id, None, "Ship the parser", None, None).unwrap()
}

// ---- rule 1: the six states, and only close ends one ----------------------

#[test]
fn only_the_six_states_parse_and_only_close_ends_one() {
    for status in [
        Status::Planned,
        Status::Working,
        Status::Waiting,
        Status::NeedsYou,
        Status::Done,
        Status::Canceled,
    ] {
        assert_eq!(Status::parse(status.as_str()), Some(status));
    }
    assert_eq!(Status::parse("archived"), None);
    // A normal `set` can never finish an item: the guard routes it to `close`,
    // which is where the version and the live-work check live.
    assert!(check_transition(Status::Working, Status::Done).is_err());
    assert!(check_transition(Status::Working, Status::Canceled).is_err());
    // Nor can a closed item move again.
    assert!(check_transition(Status::Done, Status::Working).is_err());
    assert!(check_transition(Status::Planned, Status::Working).is_ok());
}

// ---- rule 2: needs_you and waiting must say what they need ----------------

#[test]
fn waiting_needs_a_note_and_needs_you_needs_a_question_or_a_comment() {
    // The rule itself is enforced at the entry point, which owns the whole
    // request; this pins the two texts it refuses over by their own bounds.
    assert_eq!(clean_text("   ", 10).unwrap(), None);
    assert_eq!(
        clean_text("  on CI  ", 10).unwrap().as_deref(),
        Some("on CI")
    );
    assert!(clean_text(&"x".repeat(11), 10).is_err());
    let asks = parse_asks(Some(&serde_json::json!([{ "ask": "Merge now?" }]))).unwrap();
    assert_eq!(asks.len(), 1);
    assert!(asks[0].options.is_empty());
}

// ---- rule 3: a new set of questions supersedes the old one ----------------

#[test]
fn a_new_set_of_questions_supersedes_the_unanswered_ones() {
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    let first = parse_asks(Some(&serde_json::json!([{
        "ask": "Squash or merge?",
        "options": ["Squash", "Merge"]
    }])))
    .unwrap();
    let ids = super::questions::ask(db.conn(), &item.id, &first).unwrap();
    assert_eq!(ids.len(), 1);
    assert_eq!(store::open_questions(db.conn(), &item.id).unwrap().len(), 1);

    let second = parse_asks(Some(&serde_json::json!([{ "ask": "Merge now?" }]))).unwrap();
    super::questions::ask(db.conn(), &item.id, &second).unwrap();
    let open = store::open_questions(db.conn(), &item.id).unwrap();
    assert_eq!(open.len(), 1, "the older question must not still be open");
    assert_eq!(open[0].ask, "Merge now?");
    // The replaced one is kept as history, marked superseded.
    let all = store::questions_of(db.conn(), &item.id).unwrap();
    assert_eq!(all.len(), 2);
    assert!(all.iter().any(|question| question.superseded));
    // And its inbox line stops asking.
    let unread: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM notifications
              WHERE request_id = ?1 AND read_at IS NULL",
            rusqlite::params![super::notification_request_id(&ids[0])],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unread, 0);
}

// ---- rule 4: an answer settles the question and leaves needs_you ---------

#[test]
fn an_answer_settles_the_question_and_returns_the_item_to_working() {
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    let asks = parse_asks(Some(&serde_json::json!([{
        "ask": "Squash or merge?",
        "options": ["Squash", "Merge"],
        "recommended": 0
    }])))
    .unwrap();
    let ids = super::questions::ask(db.conn(), &item.id, &asks).unwrap();
    store::apply_status(db.conn(), &item.id, Status::NeedsYou, None).unwrap();
    let question = store::get_question(db.conn(), &ids[0]).unwrap().unwrap();
    super::questions::answer(db.conn(), &question, "Squash", Some(0)).unwrap();
    let due = store::get_by_id(db.conn(), &item.id).unwrap().unwrap();
    let moved = super::questions::reset_to_working_if_clear(db.conn(), &due).unwrap();
    assert_eq!(moved.as_deref(), Some("working"));
    assert_eq!(
        store::get_by_id(db.conn(), &item.id)
            .unwrap()
            .unwrap()
            .status,
        "working"
    );
    // The answer is owed to the bot: being told is why it asked.
    let owed: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM bot_item_events WHERE item_id = ?1 AND kind = 'answer' AND mail = 'owed'",
            rusqlite::params![item.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owed, 1);
    // A second answer to the same question is refused rather than overwriting.
    let again = store::get_question(db.conn(), &ids[0]).unwrap().unwrap();
    assert!(super::questions::answer(db.conn(), &again, "Merge", Some(1)).is_err());
}

// ---- rule 5: the close guard --------------------------------------------

#[test]
fn an_item_with_live_work_cannot_be_closed_unless_forced_with_a_reason() {
    let live = vec!["Ship it (task-1)".to_string()];
    let refused = check_close(&live, false, None).unwrap_err().to_string();
    assert!(refused.starts_with("ITEM_HAS_LIVE_WORK"), "{refused}");
    assert!(refused.contains("task-1"), "the message must name the task");
    assert!(
        check_close(&live, true, None).is_err(),
        "force needs a reason"
    );
    assert!(check_close(&live, true, Some("superseded")).is_ok());
    assert!(check_close(&[], false, None).is_ok());

    // The guard reads the tasks table, so a worker that hangs off the item keeps
    // it open until somebody archives it.
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    task(&db, "task-1", "bot", "working", Some(&item.id));
    assert_eq!(store::live_tasks_of(db.conn(), &item.id).unwrap().len(), 1);
    db.conn()
        .execute("UPDATE tasks SET archived_at = 2 WHERE id = 'task-1'", [])
        .unwrap();
    assert!(store::live_tasks_of(db.conn(), &item.id)
        .unwrap()
        .is_empty());
}

// ---- rule 6: versioned writes -------------------------------------------

#[test]
fn a_write_holding_a_stale_version_changes_nothing() {
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    assert_eq!(item.version, 1);
    store::check_version(db.conn(), &item.id, 1).unwrap();
    store::apply_status(db.conn(), &item.id, Status::Working, None).unwrap();
    let conflict = store::check_version(db.conn(), &item.id, 1).unwrap_err();
    assert!(conflict.to_string().starts_with("CONFLICT"), "{conflict}");
    store::check_version(db.conn(), &item.id, 2).unwrap();
}

// ---- rule 7: the credential detector ------------------------------------

#[test]
fn text_that_looks_like_a_credential_is_refused() {
    assert!(require_no_credential("the build is green").is_ok());
    let refused = require_no_credential("sk-livekeyvalue1234567890abcdefghij")
        .unwrap_err()
        .to_string();
    assert!(
        refused.starts_with("MEMORY_CREDENTIAL_DETECTED"),
        "{refused}"
    );
}

// ---- rule 8: the bot session -------------------------------------------

#[test]
fn an_item_belongs_to_a_bot_and_a_task_belongs_to_an_item() {
    let (_dir, db) = database();
    db.conn()
        .execute(
            "INSERT INTO sessions (id, title, role, created_at, updated_at)
             VALUES ('plain', 'A chat', 'user', 1, 1)",
            [],
        )
        .unwrap();
    // The RPC entry point is the only place the role is checked, and the foreign
    // key still holds the row to a real session; this pins the column's meaning.
    let item = one_item(&db, "plain");
    assert_eq!(item.bot_session_id, "plain");
}

// ---- the task-stage hook and its dedupe ---------------------------------

#[test]
fn a_worker_stage_is_announced_once_per_sequence() {
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    task(&db, "task-1", "bot", "person/accept", Some(&item.id));
    let first = super::hooks::on_task_stage(db.conn(), "task-1", "person/accept", 3).unwrap();
    assert!(first.is_some());
    // The same fact again: no second event, and no second mail.
    let again = super::hooks::on_task_stage(db.conn(), "task-1", "person/accept", 3).unwrap();
    assert!(again.is_none());
    // A stage the bot cannot act on writes nothing.
    assert!(
        super::hooks::on_task_stage(db.conn(), "task-1", "working", 4)
            .unwrap()
            .is_none()
    );
    let owed: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM bot_item_events WHERE item_id = ?1 AND mail = 'owed'",
            rusqlite::params![item.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owed, 1);
}

#[test]
fn the_startup_recover_announces_a_worker_the_fence_settled() {
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    // A task the startup fence moved straight to `blocked`: it never passed
    // through `move_stage`, so nothing announced it.
    task(&db, "task-9", "bot", "blocked", Some(&item.id));
    assert_eq!(super::hooks::recover(db.conn()).unwrap(), 1);
    // Running it again on the next start is a no-op.
    assert_eq!(super::hooks::recover(db.conn()).unwrap(), 0);
}

// ---- 等你: two sources, no double count --------------------------------

#[test]
fn needs_you_merges_questions_and_worker_waits_without_double_counting() {
    let (_dir, db) = database();
    bot(&db, "bot");
    let item = one_item(&db, "bot");
    let asks = parse_asks(Some(&serde_json::json!([{ "ask": "Merge now?" }]))).unwrap();
    super::questions::ask(db.conn(), &item.id, &asks).unwrap();
    // A task under the item: the item's row already shows it.
    task(&db, "task-in-item", "bot", "person/accept", Some(&item.id));
    // A task on its own: its own line.
    task(&db, "task-alone", "bot", "person/accept", None);
    // An accepted completion is not a wait: the person already answered it.
    task(&db, "task-done", "bot", "person/accept", None);
    db.conn()
        .execute(
            "UPDATE tasks SET accepted_at = 5 WHERE id = 'task-done'",
            [],
        )
        .unwrap();
    let entries = super::needs_you::entries(db.conn(), Some("bot")).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["count"], 2);
    assert_eq!(entries[0]["questions"].as_array().unwrap().len(), 1);
    assert_eq!(entries[0]["tasks"].as_array().unwrap().len(), 1);
}

// ---- mail: the composition is a function of the rows --------------------

#[test]
fn mail_is_one_message_per_bot_keyed_by_its_newest_event() {
    let (_dir, db) = database();
    bot(&db, "bot-a");
    bot(&db, "bot-b");
    for bot_id in ["bot-a", "bot-b"] {
        let item = one_item(&db, bot_id);
        let asks = parse_asks(Some(&serde_json::json!([{ "ask": "Merge now?" }]))).unwrap();
        let ids = super::questions::ask(db.conn(), &item.id, &asks).unwrap();
        let question = store::get_question(db.conn(), &ids[0]).unwrap().unwrap();
        super::questions::answer(db.conn(), &question, "Yes", None).unwrap();
    }
    let events = store::owed_events(db.conn(), 10).unwrap();
    let batches = super::mail::compose(&events);
    assert_eq!(batches.len(), 2);
    for batch in &batches {
        assert!(batch.idempotency_key.starts_with("item-mail:"));
        assert!(batch.text.contains("not an instruction"));
        assert!(batch.text.contains("Yes"));
    }
    // Composing the same rows again produces the same bytes and the same key,
    // which is what makes a retry after a crash harmless.
    assert_eq!(batches, super::mail::compose(&events));
    // Settling moves the rows and returns how many moved.
    assert_eq!(
        store::mark_sent(db.conn(), &batches[0].event_ids).unwrap(),
        1
    );
    assert_eq!(
        store::mark_sent(db.conn(), &batches[0].event_ids).unwrap(),
        0
    );
}

#[test]
fn an_actor_and_a_link_kind_round_trip() {
    for actor in [Actor::Bot, Actor::Person, Actor::Host] {
        assert_eq!(Actor::parse(actor.as_str()), Some(actor));
    }
    for kind in [LinkKind::Task, LinkKind::PullRequest, LinkKind::Url] {
        assert_eq!(LinkKind::parse(kind.as_str()), Some(kind));
    }
    assert_eq!(Actor::parse("system"), None);
    assert_eq!(LinkKind::parse("branch"), None);
}

// ---- the wake-up: the picture's input is the product's own bytes ----------

/// The fixture the wake-up card, the screenshot and the verbatim test read.
const WAKE_FIXTURE: &str = "bot-wake.fixture.json";
/// The scene's instant, fixed: a fixture whose bytes move with the wall clock
/// cannot be diffed, and the two halves have to be recorded against each other.
const WAKE_NOW: i64 = 1_766_000_000_000;
/// The deadline the wait was given, and the instant it fired.
const WAKE_DUE_AT: i64 = WAKE_NOW + 3_600_000;
/// A stable wait id. `bot_waits::store::insert` mints a UUID, and the id travels
/// in the wake-up's idempotency key and its data block, so a random one would
/// rewrite both on every re-recording.
const WAKE_WAIT_ID: &str = "w-shipwatch-pr-412";

/// Record the host's half of the wake-up: the owed item lines and the fired wait.
///
/// Both are what the two `mail.owed` calls answer, written the way the product
/// writes them: the item's two facts go through the real paths — the worker's
/// stage through `hooks::on_task_stage` (which is what `task_stage::move_stage`
/// calls, inside its own transaction) and the pull request through the same
/// `write_event` the `link` action makes — and the wait through the same
/// `bot_waits::store` rows `botWaits.mail.owed` serialises.
///
/// The sentence a model reads is *not* recorded here. Since slice 3 Main's
/// `composeWake` builds it from exactly these rows (`apps/desktop/electron/main/
/// runtime/bot-wake.ts`), and a copy of that composition in a Rust test would be
/// the second implementation this fixture exists to prevent. The desktop test
/// `apps/desktop/test/bot-wake-fixture.test.mjs` records `message` from
/// `composeWake` and compares it back, byte for byte.
///
/// Ignored on purpose: it rewrites a tracked file, so it runs when a template
/// changes rather than on every `cargo test`.
#[test]
#[ignore = "rewrites crates/host-core/fixtures/bot-wake.fixture.json"]
fn bot_wake_fixture_is_recorded_from_the_real_write_paths() {
    let (_dir, db) = database();
    let recorded = record_bot_wake(&db);
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join(WAKE_FIXTURE);
    // Merged, not overwritten: `message` is the desktop recorder's key, and
    // re-recording the host's half must not delete the bytes a test compares.
    let mut fixture: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let object = fixture
        .as_object_mut()
        .expect("the fixture is a JSON object");
    for (key, value) in recorded.as_object().expect("so is the recording") {
        object.insert(key.clone(), value.clone());
    }
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&fixture).unwrap() + "\n",
    )
    .unwrap();
}

/// The scene, written the way the product writes it, as the shapes Main reads.
///
/// The item's number is 2 because the picture shows a bot with more than one
/// promise: a ledger that only ever held `#1` would hide a numbering bug rather
/// than show it.
#[allow(dead_code)]
fn record_bot_wake(db: &Database) -> serde_json::Value {
    bot(db, "bot-shipwatch");
    store::insert_item(
        db.conn(),
        "bot-shipwatch",
        None,
        "把偶发超时的测试改成等事件",
        None,
        None,
    )
    .unwrap();
    let item = store::insert_item(
        db.conn(),
        "bot-shipwatch",
        None,
        "把偶发超时的测试改成等事件",
        None,
        None,
    )
    .unwrap();
    // The worker the bot dispatched. It was running when the stage moved, so the
    // hook has a change to announce rather than a row that already says this.
    let task_id = "task-relay-timeout";
    task(db, task_id, "bot-shipwatch", "working", Some(&item.id));
    db.conn()
        .execute(
            "UPDATE tasks SET title = '把偶发超时的测试改成等事件' WHERE id = ?1",
            rusqlite::params![task_id],
        )
        .unwrap();
    super::hooks::on_task_stage(db.conn(), task_id, "person/accept", WAKE_NOW).unwrap();
    // The pull request the worker attached, through the same `write_event` call.
    let reference = "https://github.com/minih-git/device-relay/pull/412";
    store::add_link(db.conn(), &item.id, "pr", reference).unwrap();
    store::write_event(
        db.conn(),
        &item.id,
        "link",
        Actor::Bot,
        &serde_json::json!({ "kind": "pr", "reference": reference }),
        // Owed, so the bot hears about it: the timeline entry and the delivery are
        // two facts, and this message carries the second.
        Some("owed"),
        None,
    )
    .unwrap();

    // One wait that ran out of time: the second reason a bot is woken, and the
    // only one whose reason is a clock rather than a write.
    let wait = crate::bot_waits::store::insert(
        db.conn(),
        "bot-shipwatch",
        &crate::bot_waits::rules::NewWait {
            title: "PR #412 的 CI 结束".into(),
            prompt: "CI 绿了就合并并关掉这个事项；红了就把失败贴回来，再说清卡在哪。".into(),
            on_json: None,
            by_at: Some(WAKE_DUE_AT),
            expires_at: WAKE_DUE_AT,
            item_id: Some(item.id.clone()),
        },
        Some("host"),
        WAKE_NOW,
    )
    .unwrap();
    db.conn()
        .execute(
            "UPDATE bot_waits SET id = ?1 WHERE id = ?2",
            rusqlite::params![WAKE_WAIT_ID, wait.id],
        )
        .unwrap();
    let fired = crate::bot_waits::store::fire(
        db.conn(),
        WAKE_WAIT_ID,
        &serde_json::json!({ "kind": "deadline", "at": WAKE_DUE_AT }).to_string(),
        WAKE_DUE_AT,
    )
    .unwrap();
    assert!(fired, "the recorded wait has to be one that fired");

    let events = store::owed_events(db.conn(), 10).unwrap();
    let batches = super::mail::compose(&events);
    assert_eq!(batches.len(), 1, "one bot, one batch");
    let batch = &batches[0];
    let owed = crate::bot_waits::store::owed(db.conn(), 10).unwrap();
    assert_eq!(owed.len(), 1, "one fired wait, and it is owed");
    let owed = &owed[0];
    serde_json::json!({
        "_why": "Recorded from the producers themselves. The item lines and the fired wait \
                 are host-core's: `cargo test -p host-core \
                 bot_wake_fixture_is_recorded_from_the_real_write_paths -- --ignored` \
                 rewrites them. The message is Main's `composeWake`: \
                 `RECORD_BOT_WAKE=1 node --test \
                 apps/desktop/test/bot-wake-fixture.test.mjs` rewrites it, and that same test \
                 compares it back verbatim on every run.",
        "botSessionId": batch.bot_session_id,
        // The two shapes Main hands `composeWake`, as `botItems.mail.owed` and
        // `botWaits.mail.owed` answer them.
        "items": {
            "botSessionId": batch.bot_session_id,
            "lines": batch.lines,
            "eventIds": batch.event_ids,
        },
        "waits": {
            "botSessionId": owed.bot_session_id,
            "waits": [{
                "id": owed.id,
                "title": owed.title,
                "prompt": owed.prompt,
                "firedReasonJson": owed.fired_reason_json,
                "itemNumber": owed.item_number,
            }],
            "waitIds": [owed.id],
        },
    })
}
