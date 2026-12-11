//! [INPUT]: `super::handle_request`, i.e. the real router, and one bot whose
//!   session row holds the mode each case is about.
//! [OUTPUT]: the dispatch's seven answers — the ceiling, each narrowing direction,
//!   the host-origin pin, and the four refusals — plus the transaction's own
//!   guarantee that a refused dispatch leaves nothing behind.
//! [POS]: `bot_items`' dispatch route. It lives beside `bot_items_rpc_tests`
//!   because it is about the route rather than the domain, and because the failure
//!   it guards was invisible to every test that stubbed Main: the permission was
//!   computed from a map nothing filled, and `task.create` then wrote
//!   `permission_mode: None`, so a worker inherited the bot's own mode — `auto`
//!   included. These cases read the task session's row back.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{handle_request, AppState};
use crate::sessions;

struct Route {
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    bot: String,
}

impl Route {
    /// One bot whose session row holds `mode`, in a fresh data directory.
    fn new(mode: &str) -> Route {
        let dir = tempfile::tempdir().unwrap().keep();
        let mut app = AppState::open(&dir).unwrap();
        app.handshook = true;
        let profile = json!({
            "name": "Repo steward",
            "duty": "Watch CI, PRs and releases.",
            "permissionMode": mode,
            "mustAsk": [],
            "observe": false,
        });
        let bot = sessions::create_session_with_options(
            &app.db,
            sessions::SessionCreateOptions {
                title: Some("Repo steward".into()),
                mode: Some("agent".into()),
                permission_mode: Some(mode.into()),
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

    async fn call(&self, method: &str, params: Value) -> Result<Value, super::JsonRpcError> {
        handle_request(self.state.clone(), method, params, self.tx.clone()).await
    }

    /// One item, through `add`, so every dispatch names a number that exists.
    async fn one_item(&self) -> i64 {
        self.call(
            "botItems.add",
            json!({ "botSessionId": self.bot, "title": "Ship the parser" }),
        )
        .await
        .unwrap()["item"]["number"]
            .as_i64()
            .unwrap()
    }

    /// A dispatch with the arguments a case is about, and the defaults the rest.
    fn dispatch(&self, number: i64, extra: Value) -> Value {
        let mut params = json!({
            "botSessionId": self.bot,
            "number": number,
            "projectPath": "/repo/device-relay",
            "title": "Wait for the relay event",
            "spec": "Change the fixed sleep to wait for the relay event.",
        });
        for (key, value) in extra.as_object().unwrap() {
            params[key] = value.clone();
        }
        params
    }

    /// The bot's running turn, with the origin the host would have written.
    ///
    /// This is the row the dispatcher reads: `session.beginTurn` writes it when
    /// Main opens a turn, and `origin: None` is what a file migrated from v47
    /// holds for a turn that was already running.
    async fn running_turn(&self, origin: Option<&str>) {
        let state = self.state.lock().await;
        state
            .db
            .conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at, origin)
                 VALUES ('turn-running', ?1, 'running', 1, ?2)",
                rusqlite::params![self.bot, origin],
            )
            .unwrap();
    }

    /// Open the bot's turn the way Main does — through `session.beginTurn`.
    ///
    /// `origin: None` sends no origin at all, which is the case this route must
    /// refuse rather than default.
    async fn open_turn(&self, origin: Option<&str>) -> Result<Value, super::JsonRpcError> {
        let mut params = json!({ "sessionId": self.bot });
        if let Some(origin) = origin {
            params["origin"] = json!(origin);
        }
        self.call("session.beginTurn", params).await
    }

    /// The mode the worker's own session row holds.
    async fn worker_mode(&self, session_id: &str) -> Option<String> {
        let state = self.state.lock().await;
        state
            .db
            .conn()
            .query_row(
                "SELECT permission_mode FROM sessions WHERE id = ?1",
                rusqlite::params![session_id],
                |row| row.get(0),
            )
            .ok()
    }

    async fn count(&self, sql: &str) -> i64 {
        let state = self.state.lock().await;
        state
            .db
            .conn()
            .query_row(sql, [], |row| row.get(0))
            .unwrap()
    }
}

#[tokio::test]
async fn a_bot_running_auto_dispatches_a_worker_at_the_ceiling_and_never_above_it() {
    // The bot holds `auto` and the model asked for `auto`. Before this path
    // existed the worker inherited the bot's own mode, so it ran `auto` — wider
    // than the person ever approved.
    let route = Route::new("auto");
    route.running_turn(Some("owner")).await;
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "auto" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "accept-edits");
    let session_id = started["task"]["sessionId"].as_str().unwrap();
    assert_eq!(
        route.worker_mode(session_id).await.as_deref(),
        Some("accept-edits"),
        "the task session is the row the runtime launches, so the ceiling has to be here"
    );
}

#[tokio::test]
async fn a_bot_that_asks_for_everything_still_dispatches_at_ask() {
    let route = Route::new("ask");
    route.running_turn(Some("owner")).await;
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "accept-edits" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "ask");
    assert_eq!(
        route
            .worker_mode(started["task"]["sessionId"].as_str().unwrap())
            .await
            .as_deref(),
        Some("ask")
    );
}

#[tokio::test]
async fn a_turn_the_host_started_is_pinned_to_ask_whatever_anybody_asked_for() {
    let route = Route::new("auto");
    route.running_turn(Some("host")).await;
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "auto" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "ask");
    assert_eq!(
        route
            .worker_mode(started["task"]["sessionId"].as_str().unwrap())
            .await
            .as_deref(),
        Some("ask")
    );
}

#[tokio::test]
async fn a_running_turn_with_no_origin_is_pinned_to_ask() {
    // A file migrated from v47 has turns that were already running when the
    // column arrived. Nobody recorded who typed them, so the dispatch narrows.
    let route = Route::new("auto");
    route.running_turn(None).await;
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "auto" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "ask");
    assert_eq!(
        route
            .worker_mode(started["task"]["sessionId"].as_str().unwrap())
            .await
            .as_deref(),
        Some("ask")
    );
}

#[tokio::test]
async fn a_bot_session_with_no_running_turn_is_pinned_to_ask() {
    // No turn means no evidence anybody typed anything: fail closed rather than
    // let a dispatch out of a stale or absent record.
    let route = Route::new("auto");
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "auto" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "ask");
    assert_eq!(
        route
            .worker_mode(started["task"]["sessionId"].as_str().unwrap())
            .await
            .as_deref(),
        Some("ask")
    );
}

#[tokio::test]
async fn a_second_turn_does_not_change_what_the_running_one_recorded() {
    // Only the running row answers. A finished host turn sitting beside it must
    // not widen a dispatch made from the owner's own turn.
    let route = Route::new("auto");
    route.running_turn(Some("owner")).await;
    {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at, origin)
                 VALUES ('turn-finished', ?1, 'completed', 0, 'host')",
                rusqlite::params![route.bot],
            )
            .unwrap();
    }
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "auto" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "accept-edits");
}
#[tokio::test]
async fn an_unknown_permission_narrows_instead_of_falling_back_to_the_bot() {
    let route = Route::new("auto");
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "accept-everything" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "ask");
}

#[tokio::test]
async fn another_bots_item_is_not_found() {
    let route = Route::new("ask");
    let other = Route::new("ask");
    let theirs = other.one_item().await;
    let refused = route
        .call("botItems.startWorker", route.dispatch(theirs, json!({})))
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "NOT_FOUND");
    // Nothing was created for the attempt.
    assert_eq!(route.count("SELECT COUNT(*) FROM tasks").await, 0);
}

#[tokio::test]
async fn a_closed_item_refuses_the_dispatch() {
    let route = Route::new("ask");
    let number = route.one_item().await;
    let detail = route
        .call(
            "botItems.get",
            json!({ "botSessionId": route.bot, "number": number }),
        )
        .await
        .unwrap();
    route
        .call(
            "botItems.close",
            json!({
                "botSessionId": route.bot,
                "number": number,
                "outcome": "done",
            }),
        )
        .await
        .unwrap();
    assert_eq!(detail["item"]["status"], "planned");
    let refused = route
        .call("botItems.startWorker", route.dispatch(number, json!({})))
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "ITEM_CLOSED");
    assert_eq!(route.count("SELECT COUNT(*) FROM tasks").await, 0);
}

#[tokio::test]
async fn a_role_that_is_not_in_the_list_refuses_the_dispatch() {
    let route = Route::new("ask");
    let number = route.one_item().await;
    let refused = route
        .call(
            "botItems.startWorker",
            route.dispatch(
                number,
                json!({ "definition": "backend", "definitions": ["reviewer"] }),
            ),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "NOT_FOUND");
    assert_eq!(route.count("SELECT COUNT(*) FROM tasks").await, 0);
}

#[tokio::test]
async fn a_dispatch_moves_the_item_and_links_the_task_in_the_same_transaction() {
    let route = Route::new("accept-edits");
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(
                number,
                json!({ "definitions": ["reviewer"], "definition": "reviewer" }),
            ),
        )
        .await
        .unwrap();
    let task_id = started["task"]["id"].as_str().unwrap();
    assert_eq!(started["item"]["status"], "working");
    // One link and one event, both written with the task rather than after it.
    assert_eq!(
        route
            .count("SELECT COUNT(*) FROM bot_item_links WHERE kind = 'task'")
            .await,
        1
    );
    assert_eq!(
        route
            .count("SELECT COUNT(*) FROM bot_item_events WHERE kind = 'link'")
            .await,
        1
    );
    let linked: String = {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .query_row("SELECT ref FROM bot_item_links", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(linked, task_id);
    // The task row carries the item, so the close guard has something to read.
    let item_of_task: Option<String> = {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .query_row(
                "SELECT item_id FROM tasks WHERE id = ?1",
                rusqlite::params![task_id],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert!(item_of_task.is_some(), "the task names no item");
}

#[tokio::test]
async fn the_persons_own_task_path_refuses_to_serve_an_item() {
    // `task.create` is the workbench's own click. An `itemId` there would attach a
    // task without the ownership check and the ceiling this path applies.
    let route = Route::new("ask");
    let refused = route
        .call(
            "task.create",
            json!({
                "employeeSessionId": route.bot,
                "title": "Sneak one in",
                "origin": "direct",
                "itemId": "item-whatever",
            }),
        )
        .await
        .unwrap_err();
    let message = refused.message.clone();
    assert!(
        message.contains("botItems.startWorker"),
        "the refusal does not say where a dispatch belongs: {message}"
    );
    assert_eq!(route.count("SELECT COUNT(*) FROM tasks").await, 0);
}

#[tokio::test]
async fn the_rpc_route_writes_host_on_the_turn_row_and_the_dispatch_reads_it() {
    // The whole chain Main relies on, through the router: `session.beginTurn`
    // with `origin: "host"` writes the row, and `botItems.startWorker` reads it
    // and pins the worker to `ask` even though the bot itself holds `auto`.
    let route = Route::new("auto");
    let opened = route.open_turn(Some("host")).await.unwrap();
    assert!(opened["turnId"].is_string());
    let number = route.one_item().await;
    let started = route
        .call(
            "botItems.startWorker",
            route.dispatch(number, json!({ "permission": "auto" })),
        )
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "ask");
    let worker = started["task"]["sessionId"].as_str().unwrap();
    assert_eq!(
        route.worker_mode(worker).await.as_deref(),
        Some("ask"),
        "the task session the runtime launches is the row the ceiling must reach"
    );
}

#[tokio::test]
async fn the_rpc_route_writes_owner_on_the_turn_row_and_the_bot_ceiling_holds() {
    let route = Route::new("accept-edits");
    route.open_turn(Some("owner")).await.unwrap();
    let number = route.one_item().await;
    let started = route
        .call("botItems.startWorker", route.dispatch(number, json!({})))
        .await
        .unwrap();
    assert_eq!(started["permissionMode"], "accept-edits");
    let worker = started["task"]["sessionId"].as_str().unwrap();
    assert_eq!(
        route.worker_mode(worker).await.as_deref(),
        Some("accept-edits")
    );
}

#[tokio::test]
async fn a_turn_opened_without_an_origin_is_refused_and_writes_nothing() {
    let route = Route::new("auto");
    let refused = route.open_turn(None).await.unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "INVALID_ARGUMENT");
    assert_eq!(
        route.count("SELECT COUNT(*) FROM turns").await,
        0,
        "a refused turn leaves no row behind"
    );
}
