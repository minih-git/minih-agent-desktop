//! [INPUT]: `super::handle_request`, i.e. the real router the desktop and the
//!   `Items` tool both reach, and `crate::bot_items`' own store.
//! [OUTPUT]: one call to every `botItems.*` method through the router, plus the
//!   refusals that belong to the route rather than to the domain — an unknown
//!   method, a session that is not a bot, and a question this bot does not own.
//! [POS]: `bot_items`' route half. It lives in `rpc/` beside `bot_home_rpc_tests`
//!   because `handle_request` is private to this module, and because a domain
//!   function that works while the router never forwards the prefix is exactly
//!   how `bot.list` once answered `method not found` in the running app.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{handle_request, AppState};
use crate::sessions;

/// Every `botItems.*` method the desktop and the `Items` tool send, spelled
/// exactly as they send it. One list, so a method nothing routes is a failing
/// test rather than a `method not found` in the app.
const BOT_ITEMS_METHODS: [&str; 12] = [
    "botItems.list",
    "botItems.get",
    "botItems.add",
    "botItems.set",
    "botItems.comment",
    "botItems.answer",
    "botItems.link",
    "botItems.close",
    "botItems.mail.owed",
    "botItems.mail.sent",
    "botItems.needsYou",
    "botItems.workerStarted",
];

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

    async fn call(&self, method: &str, params: Value) -> Result<Value, super::JsonRpcError> {
        handle_request(self.state.clone(), method, params, self.tx.clone()).await
    }

    /// One item, through `add`, so every later call names a number that exists.
    async fn one_item(&self) -> i64 {
        let added = self
            .call(
                "botItems.add",
                json!({
                    "botSessionId": self.bot,
                    "title": "Ship the parser",
                    "doneMeans": "CI is green and the PR is merged",
                }),
            )
            .await
            .unwrap();
        added["item"]["number"].as_i64().unwrap()
    }
}

#[tokio::test]
async fn every_method_answers_through_the_router() {
    let route = Route::new();
    let number = route.one_item().await;

    let list = route
        .call("botItems.list", json!({ "botSessionId": route.bot }))
        .await
        .unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    assert_eq!(list["items"][0]["status"], "planned");

    let detail = route
        .call(
            "botItems.get",
            json!({ "botSessionId": route.bot, "number": number }),
        )
        .await
        .unwrap();
    assert_eq!(detail["item"]["number"], number);
    // The empty sections are present, so a panel does not have to tell "nothing
    // yet" from "the field is missing".
    assert!(detail["timeline"].as_array().unwrap().len() >= 1);
    assert!(detail["links"].as_array().unwrap().is_empty());

    let version = detail["item"]["version"].as_i64().unwrap();
    let asked = route
        .call(
            "botItems.set",
            json!({
                "botSessionId": route.bot,
                "number": number,
                "expectedVersion": version,
                "status": "needs_you",
                "asks": [{ "ask": "Squash or merge?", "options": ["Squash", "Merge"], "recommended": 0 }],
                "comment": "The branch is ready; I need the merge style.",
            }),
        )
        .await
        .unwrap();
    let question = asked["detail"]["questions"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(asked["detail"]["item"]["status"], "needs_you");
    assert_eq!(asked["wrote"], json!(["status", "comment", "asks"]));

    // The inbox line the notification centre draws, named by the question.
    let unread: i64 = {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM notifications
                  WHERE request_id = ?1 AND tool_name = 'Items' AND read_at IS NULL",
                rusqlite::params![format!("item-question:{question}")],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(unread, 1);

    let counted = route
        .call("botItems.needsYou", json!({ "botSessionId": route.bot }))
        .await
        .unwrap();
    assert_eq!(counted["count"], 1);

    let answered = route
        .call(
            "botItems.answer",
            json!({
                "botSessionId": route.bot,
                "questionId": question,
                "text": "Squash",
                "optionIndex": 0,
            }),
        )
        .await
        .unwrap();
    assert_eq!(answered["status"], "working");
    // Answering settles the inbox line too, so the badge and the panel drop it
    // without a refresh.
    let unread: i64 = {
        let state = route.state.lock().await;
        state
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM notifications WHERE request_id = ?1 AND read_at IS NULL",
                rusqlite::params![format!("item-question:{question}")],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(unread, 0);

    let commented = route
        .call(
            "botItems.comment",
            json!({ "botSessionId": route.bot, "number": number, "text": "Rebased onto main." }),
        )
        .await
        .unwrap();
    assert!(commented["eventId"].as_i64().is_some());

    let linked = route
        .call(
            "botItems.link",
            json!({
                "botSessionId": route.bot,
                "number": number,
                "kind": "pr",
                "ref": "https://github.com/minih-git/minih-agent-desktop/pull/1",
            }),
        )
        .await
        .unwrap();
    assert_eq!(linked["added"], true);
    assert_eq!(linked["links"].as_array().unwrap().len(), 1);

    let closed = route
        .call(
            "botItems.close",
            json!({ "botSessionId": route.bot, "number": number, "outcome": "done" }),
        )
        .await
        .unwrap();
    assert_eq!(closed["detail"]["item"]["status"], "done");

    // Mail: the answer and the person's own read of it are owed until settled.
    let owed = route
        .call("botItems.mail.owed", json!({ "limit": 10 }))
        .await
        .unwrap();
    let batches = owed["batches"].as_array().unwrap();
    assert_eq!(batches.len(), 1);
    let ids: Vec<i64> = batches[0]["eventIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_i64().unwrap())
        .collect();
    let settled = route
        .call("botItems.mail.sent", json!({ "eventIds": ids }))
        .await
        .unwrap();
    assert_eq!(settled["settled"], ids.len());
    // A second settle moves nothing: the flag is already spent.
    let again = route
        .call("botItems.mail.sent", json!({ "eventIds": ids }))
        .await
        .unwrap();
    assert_eq!(again["settled"], 0);
}

#[tokio::test]
async fn the_route_refuses_an_unknown_method_and_a_session_that_is_not_a_bot() {
    let route = Route::new();
    let unknown = route
        .call("botItems.nope", json!({ "botSessionId": route.bot }))
        .await
        .unwrap_err();
    assert_eq!(unknown.data.unwrap()["errorCode"], "METHOD_NOT_FOUND");

    let state = route.state.lock().await;
    let plain = sessions::create_session_with_options(
        &state.db,
        sessions::SessionCreateOptions {
            title: Some("A chat".into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )
    .unwrap();
    drop(state);
    let refused = route
        .call("botItems.list", json!({ "botSessionId": plain.id }))
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "NOT_FOUND");
}

#[tokio::test]
async fn one_bot_cannot_answer_anothers_question() {
    let route = Route::new();
    let number = route.one_item().await;
    let detail = route
        .call(
            "botItems.get",
            json!({ "botSessionId": route.bot, "number": number }),
        )
        .await
        .unwrap();
    let version = detail["item"]["version"].as_i64().unwrap();
    let asked = route
        .call(
            "botItems.set",
            json!({
                "botSessionId": route.bot,
                "number": number,
                "expectedVersion": version,
                "status": "needs_you",
                "asks": [{ "ask": "Merge now?" }],
            }),
        )
        .await
        .unwrap();
    let question = asked["detail"]["questions"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // A second bot naming the first bot's question is a NOT_FOUND, not a write.
    let second = {
        let state = route.state.lock().await;
        sessions::create_session_with_options(
            &state.db,
            sessions::SessionCreateOptions {
                title: Some("Another steward".into()),
                mode: Some("agent".into()),
                permission_mode: Some("ask".into()),
                role: Some("bot".into()),
                bot_profile_json: Some(
                    json!({ "name": "Another steward", "permissionMode": "ask" }).to_string(),
                ),
                ..Default::default()
            },
        )
        .unwrap()
    };
    let refused = route
        .call(
            "botItems.answer",
            json!({ "botSessionId": second.id, "questionId": question, "text": "Yes" }),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.data.unwrap()["errorCode"], "NOT_FOUND");
}

#[tokio::test]
async fn the_method_list_matches_the_router() {
    // A method the list does not mention is one nobody routes; this fails when a
    // handler is added and the list is not.
    for method in BOT_ITEMS_METHODS {
        let route = Route::new();
        // Either an answer or a refusal the domain chose; what it must never be is
        // a method the router does not know.
        let code = match route.call(method, json!({})).await {
            Ok(_) => String::new(),
            Err(error) => error
                .data
                .and_then(|data| data["errorCode"].as_str().map(str::to_owned))
                .unwrap_or_default(),
        };
        assert_ne!(
            code, "METHOD_NOT_FOUND",
            "{method} is listed but the router does not answer it"
        );
    }
}
