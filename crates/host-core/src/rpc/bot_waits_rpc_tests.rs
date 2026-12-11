//! [INPUT]: `super::handle` through `rpc::handle_request` — the real router —
//!   and one bot whose session row exists, so every call is the one Main makes.
//! [OUTPUT]: the surface's rules as cases: what a wait needs, what it costs when
//!   there are too many, that firing and cancelling are idempotent, that an event
//!   fires a wait on a task that hangs off no item, and that a quiet item is
//!   called back once.
//! [POS]: `bot_waits`' proof. It lives beside the module because the rules are
//!   the module: a test that drove a helper would not say what the host answers.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{handle_request, AppState, JsonRpcError};
use crate::bot_waits::rules::CHECK_BACK_AFTER_MS;
use crate::db::now_ms;
use crate::sessions;

struct Route {
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    bot: String,
}

impl Route {
    fn new() -> Route {
        let dir = tempfile::tempdir().unwrap().keep();
        let mut app = AppState::open(&dir).unwrap();
        app.handshook = true;
        let profile = json!({
            "name": "Repo steward",
            "duty": "Watch CI, PRs and releases.",
            "permissionMode": "ask",
            "mustAsk": [],
            "observe": false,
            "firstRunAt": "2026-12-01T00:00:00.000Z",
        });
        let bot = sessions::create_session_with_options(
            &app.db,
            sessions::SessionCreateOptions {
                title: Some("Repo steward".into()),
                mode: Some("agent".into()),
                permission_mode: Some("ask".into()),
                role: Some("bot".into()),
                bot_profile_json: Some(profile.to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        Route {
            state: Arc::new(Mutex::new(app)),
            tx,
            bot: bot.id,
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, JsonRpcError> {
        handle_request(self.state.clone(), method, params, self.tx.clone()).await
    }

    /// A timed wait, the smallest thing the surface accepts.
    async fn create_timed(&self, minutes: i64) -> Value {
        let by = now_ms() + minutes * 60 * 1000;
        self.call(
            "botWaits.create",
            json!({
                "botSessionId": self.bot,
                "title": "check the relay",
                "prompt": "if it passed, close the item; otherwise report the failure",
                "by": by,
            }),
        )
        .await
        .unwrap()["wait"]
            .clone()
    }

    async fn event_wait(&self, task_id: &str, stages: Value) -> Value {
        self.call(
            "botWaits.create",
            json!({
                "botSessionId": self.bot,
                "title": "the task reached a stage",
                "prompt": "read the task and say what is next",
                "on": { "taskStage": { "taskId": task_id, "stages": stages } },
            }),
        )
        .await
        .unwrap()["wait"]
            .clone()
    }

    async fn status(&self, id: &str) -> String {
        let state = self.state.lock().await;
        state
            .db
            .conn()
            .query_row(
                "SELECT status FROM bot_waits WHERE id = ?1",
                rusqlite::params![id],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// A second bot in the same database, so "another bot's item" is a real
    /// neighbour rather than a different file with colliding numbers.
    async fn add_bot(&self) -> String {
        let state = self.state.lock().await;
        let profile = json!({
            "name": "Review steward",
            "duty": "Watch the reviews.",
            "permissionMode": "ask",
            "mustAsk": [],
            "observe": false,
            "firstRunAt": "2026-12-01T00:00:00.000Z",
        });
        sessions::create_session_with_options(
            &state.db,
            sessions::SessionCreateOptions {
                title: Some("Review steward".into()),
                mode: Some("agent".into()),
                permission_mode: Some("ask".into()),
                role: Some("bot".into()),
                bot_profile_json: Some(profile.to_string()),
                ..Default::default()
            },
        )
        .unwrap()
        .id
    }

    async fn arm_task_stage_hook(&self, task_id: &str, stage: &str) {
        let state = self.state.lock().await;
        crate::bot_items::hooks::on_task_stage(state.db.conn(), task_id, stage, 1).unwrap();
    }
}

#[tokio::test]
async fn a_timed_wait_is_armed_and_due_at_its_deadline() {
    let route = Route::new();
    let wait = route.create_timed(10).await;
    assert_eq!(wait["status"], "armed");
    let by = wait["byAt"].as_i64().unwrap();
    assert_eq!(wait["expiresAt"], by);

    let early = route
        .call("botWaits.due", json!({ "now": by - 1000 }))
        .await
        .unwrap();
    assert_eq!(early["fired"], 0);

    let on_time = route
        .call("botWaits.due", json!({ "now": by }))
        .await
        .unwrap();
    assert_eq!(on_time["fired"], 1);
    assert_eq!(on_time["bots"], json!([route.bot]));
    assert_eq!(route.status(wait["id"].as_str().unwrap()).await, "fired");
}

#[tokio::test]
async fn a_wait_needs_an_event_or_a_deadline() {
    let route = Route::new();
    let refused = route
        .call(
            "botWaits.create",
            json!({ "botSessionId": route.bot, "title": "nothing", "prompt": "nothing" }),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "INVALID_ARGUMENT");
}

#[tokio::test]
async fn a_signal_wait_answers_unsupported_until_v2_1() {
    let route = Route::new();
    let refused = route
        .call(
            "botWaits.create",
            json!({
                "botSessionId": route.bot,
                "title": "mail arrives",
                "prompt": "read it",
                "on": { "signal": { "from": "mail" } },
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "UNSUPPORTED");
}

#[tokio::test]
async fn a_bot_may_hold_fifty_armed_waits_and_not_one_more() {
    let route = Route::new();
    for _ in 0..50 {
        route.create_timed(10).await;
    }
    let refused = route
        .call(
            "botWaits.create",
            json!({
                "botSessionId": route.bot,
                "title": "one too many",
                "prompt": "come back",
                "by": now_ms() + 600_000,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "LIMIT_EXCEEDED");
}

#[tokio::test]
async fn cancelling_twice_is_one_cancellation_and_nothing_fires() {
    let route = Route::new();
    let wait = route.create_timed(10).await;
    let id = wait["id"].as_str().unwrap();
    let first = route
        .call(
            "botWaits.cancel",
            json!({ "botSessionId": route.bot, "id": id }),
        )
        .await
        .unwrap();
    assert_eq!(first["cancelled"], true);
    let second = route
        .call(
            "botWaits.cancel",
            json!({ "botSessionId": route.bot, "id": id }),
        )
        .await
        .unwrap();
    assert_eq!(second["cancelled"], false);
    assert_eq!(route.status(id).await, "cancelled");

    let due = route
        .call("botWaits.due", json!({ "now": now_ms() + 3_600_000 }))
        .await
        .unwrap();
    assert_eq!(due["fired"], 0);
}

#[tokio::test]
async fn a_fired_wait_is_delivered_once_and_then_settled() {
    let route = Route::new();
    // The deadline clears `MIN_LEAD_MS` by minutes, not by the test's own clock
    // sample: the host samples `now` a moment after this line, so a deadline
    // sitting exactly on the bound is refused whenever that gap is not zero.
    let wait = route.create_timed(5).await;
    let id = wait["id"].as_str().unwrap();
    route
        .call("botWaits.due", json!({ "now": now_ms() + 10 * 60_000 }))
        .await
        .unwrap();

    let owed = route
        .call("botWaits.mail.owed", json!({ "limit": 10 }))
        .await
        .unwrap();
    let batches = owed["batches"].as_array().unwrap();
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0]["botSessionId"], route.bot.as_str());
    assert_eq!(batches[0]["waits"][0]["id"], id);
    // The reason travels with the wait, so the card can say "the time came" —
    // and it says the deadline passed, not that an event arrived.
    let reason: Value = serde_json::from_str(
        batches[0]["waits"][0]["firedReasonJson"]
            .as_str()
            .expect("the reason is stored as JSON text"),
    )
    .unwrap();
    assert_eq!(reason["kind"], "deadline");

    let settled = route
        .call("botWaits.mail.sent", json!({ "ids": [id] }))
        .await
        .unwrap();
    assert_eq!(settled["settled"], 1);
    let after = route
        .call("botWaits.mail.owed", json!({ "limit": 10 }))
        .await
        .unwrap();
    assert_eq!(after["batches"], json!([]));
}

#[tokio::test]
async fn two_waits_of_one_bot_are_delivered_in_one_batch() {
    let route = Route::new();
    route.create_timed(2).await;
    route.create_timed(3).await;
    route
        .call("botWaits.due", json!({ "now": now_ms() + 10 * 60_000 }))
        .await
        .unwrap();
    let owed = route
        .call("botWaits.mail.owed", json!({ "limit": 10 }))
        .await
        .unwrap();
    let batches = owed["batches"].as_array().unwrap();
    assert_eq!(batches.len(), 1, "one bot, one wake-up");
    assert_eq!(batches[0]["waits"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn an_event_fires_the_wait_even_when_the_task_hangs_off_no_item() {
    let route = Route::new();
    let wait = route
        .event_wait("task-without-item", json!(["failed"]))
        .await;
    let id = wait["id"].as_str().unwrap();
    assert_eq!(wait["status"], "armed");

    // The same hook `task_stage::move_stage` calls, inside its own transaction.
    route
        .arm_task_stage_hook("task-without-item", "failed")
        .await;
    assert_eq!(route.status(id).await, "fired");

    // A second write of the same stage is not a second firing.
    let state = route.state.lock().await;
    let again =
        crate::bot_items::hooks::on_task_stage(state.db.conn(), "task-without-item", "failed", 2)
            .unwrap();
    assert!(again.is_none());
    assert_eq!(
        state
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM bot_waits WHERE status = 'fired'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn a_stage_the_wait_did_not_name_fires_nothing() {
    let route = Route::new();
    let wait = route.event_wait("task-1", json!(["person/accept"])).await;
    route.arm_task_stage_hook("task-1", "blocked").await;
    assert_eq!(route.status(wait["id"].as_str().unwrap()).await, "armed");
}

#[tokio::test]
async fn a_quiet_waiting_item_is_called_back_once() {
    let route = Route::new();
    let item = route
        .call(
            "botItems.add",
            json!({ "botSessionId": route.bot, "title": "Ship the parser" }),
        )
        .await
        .unwrap();
    let number = item["item"]["number"].as_i64().unwrap();
    route
        .call(
            "botItems.set",
            json!({
                "botSessionId": route.bot,
                "number": number,
                "status": "waiting",
                "waitingNote": "the upstream release",
                "expectedVersion": item["item"]["version"],
            }),
        )
        .await
        .unwrap();
    let item_id = item["item"]["id"].as_str().unwrap().to_owned();
    // Backdate the silence: three days is the rule, so make it three days plus a
    // minute without waiting for a clock.
    {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .execute(
                "UPDATE bot_items SET last_activity_at = ?2 WHERE id = ?1",
                rusqlite::params![item_id, now_ms() - CHECK_BACK_AFTER_MS - 60_000],
            )
            .unwrap();
    }

    let first = route.call("botWaits.due", json!({})).await.unwrap();
    assert_eq!(first["checkedBack"], 1);
    assert_eq!(first["bots"], json!([route.bot]));

    let second = route.call("botWaits.due", json!({})).await.unwrap();
    assert_eq!(
        second["checkedBack"], 0,
        "the same silence is checked back once"
    );
}

#[tokio::test]
async fn an_item_with_a_wait_watching_it_is_not_checked_back() {
    let route = Route::new();
    let item = route
        .call(
            "botItems.add",
            json!({ "botSessionId": route.bot, "title": "Ship the parser" }),
        )
        .await
        .unwrap();
    let number = item["item"]["number"].as_i64().unwrap();
    route
        .call(
            "botItems.set",
            json!({
                "botSessionId": route.bot,
                "number": number,
                "status": "waiting",
                "waitingNote": "the upstream release",
                "expectedVersion": item["item"]["version"],
            }),
        )
        .await
        .unwrap();
    route
        .call(
            "botWaits.create",
            json!({
                "botSessionId": route.bot,
                "title": "the release lands",
                "prompt": "check the item",
                "itemNumber": number,
                "by": now_ms() + 86_400_000,
            }),
        )
        .await
        .unwrap();
    {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .execute(
                "UPDATE bot_items SET last_activity_at = ?1 WHERE number = ?2",
                rusqlite::params![now_ms() - CHECK_BACK_AFTER_MS - 60_000, number],
            )
            .unwrap();
    }
    let due = route.call("botWaits.due", json!({})).await.unwrap();
    assert_eq!(
        due["checkedBack"], 0,
        "a wait is the bot's own answer to the silence"
    );
}

#[tokio::test]
async fn a_wait_on_a_closed_item_is_refused_and_on_another_bots_item_is_not_found() {
    let route = Route::new();
    let item = route
        .call(
            "botItems.add",
            json!({ "botSessionId": route.bot, "title": "Ship the parser" }),
        )
        .await
        .unwrap();
    let number = item["item"]["number"].as_i64().unwrap();

    // Another bot, same database: the number names an item, but not its item.
    let other = route.add_bot().await;
    let refused = route
        .call(
            "botWaits.create",
            json!({
                "botSessionId": other,
                "title": "watch theirs",
                "prompt": "look",
                "itemNumber": number,
                "by": now_ms() + 600_000,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "NOT_FOUND");

    // A closed item is refused as closed: a wait on it could never pay off.
    route
        .call(
            "botItems.close",
            json!({ "botSessionId": route.bot, "number": number, "outcome": "done" }),
        )
        .await
        .unwrap();
    let closed = route
        .call(
            "botWaits.create",
            json!({
                "botSessionId": route.bot,
                "title": "watch it",
                "prompt": "look",
                "itemNumber": number,
                "by": now_ms() + 600_000,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(closed.data.unwrap()["errorCode"], "ITEM_CLOSED");
}

#[tokio::test]
async fn the_list_puts_armed_waits_first_and_ended_ones_after() {
    let route = Route::new();
    let armed = route.create_timed(30).await;
    let ended = route.create_timed(5).await;
    route
        .call(
            "botWaits.cancel",
            json!({ "botSessionId": route.bot, "id": ended["id"] }),
        )
        .await
        .unwrap();
    let listed = route
        .call("botWaits.list", json!({ "botSessionId": route.bot }))
        .await
        .unwrap();
    let ids: Vec<&str> = listed["waits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|wait| wait["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        [armed["id"].as_str().unwrap(), ended["id"].as_str().unwrap()]
    );
}
