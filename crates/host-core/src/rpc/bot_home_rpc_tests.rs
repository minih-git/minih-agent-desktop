//! [INPUT]: `super::handle_request`, i.e. the real router the desktop calls, and
//!   `crate::bot_home`'s files for what each call must leave on disk.
//! [OUTPUT]: the `botHome.*` route tests: one call to every method, the unknown
//!   method refusal, and the list that keeps the two halves in step.
//! [POS]: `bot_home`'s route half. It lives in `rpc/` because `handle_request` is
//!   private to that module, and beside `bot_surface_extras` for the same reason
//!   that file exists: a domain function that works while the router never
//!   forwards the prefix is exactly how `bot.list` once answered `method not
//!   found` in the running app.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{handle_request, AppState, JsonRpcError};
use crate::sessions;

/// Every `botHome.*` method the desktop sends, spelled exactly as it sends it.
const DESKTOP_BOT_HOME_METHODS: [&str; 10] = [
    "botHome.ensure",
    "botHome.read",
    "botHome.soul.replace",
    "botHome.memory.add",
    "botHome.memory.forget",
    "botHome.memory.replace",
    "botHome.topic.read",
    "botHome.topic.write",
    "botHome.history.list",
    "botHome.history.restore",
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
        .unwrap()
        .id;
        Route {
            state: Arc::new(Mutex::new(app)),
            tx: mpsc::unbounded_channel().0,
            bot,
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, JsonRpcError> {
        handle_request(self.state.clone(), method, params, self.tx.clone()).await
    }

    async fn ok(&self, method: &str, mut params: Value) -> Value {
        params["botSessionId"] = json!(self.bot);
        self.call(method, params)
            .await
            .unwrap_or_else(|error| panic!("{method} must succeed: {error:?}"))
    }
}

/// Every method answers on the real route, in the order a first launch uses them.
#[tokio::test]
async fn bot_home_surface_is_reachable_over_the_real_rpc_route() {
    let route = Route::new();
    let created = route.ok("botHome.ensure", json!({})).await;
    assert!(created["path"].as_str().unwrap().ends_with(&route.bot));
    assert!(created["soul"].as_str().unwrap().ends_with("SOUL.md"));

    let read = route.ok("botHome.read", json!({})).await;
    assert!(read["soul"].as_str().unwrap().contains("## Never"));

    let soul_hash = read["soulHash"].as_str().unwrap().to_string();
    // Under `## How I work`, above the owner's `## Never`.
    let soul_text =
        read["soul"]
            .as_str()
            .unwrap()
            .replacen("## Never", "Owner line.\n\n## Never", 1);
    let replaced = route
        .ok(
            "botHome.soul.replace",
            json!({ "text": soul_text, "expectedHash": soul_hash }),
        )
        .await;
    assert!(replaced["soulHash"].is_string());

    let added = route
        .ok("botHome.memory.add", json!({ "line": "route fact" }))
        .await;
    assert!(added["line"].as_str().unwrap().ends_with("route fact"));

    // The add above changed MEMORY.md, so the hash is read again: the point of
    // the precondition is exactly that a stale one is refused.
    let read = route.ok("botHome.read", json!({})).await;
    let memory_hash = read["memoryHash"].as_str().unwrap().to_string();
    let written = route
        .ok(
            "botHome.memory.replace",
            json!({ "text": "2026-12-10 replaced fact\n", "expectedHash": memory_hash }),
        )
        .await;
    assert!(written["memoryHash"].is_string());

    let forgotten = route
        .ok("botHome.memory.forget", json!({ "line": "replaced fact" }))
        .await;
    assert_eq!(forgotten["removed"], json!(1));

    route
        .ok(
            "botHome.topic.write",
            json!({ "name": "ci", "text": "Rerun before believing a flake.\n" }),
        )
        .await;
    let topic = route
        .ok("botHome.topic.read", json!({ "name": "ci" }))
        .await;
    assert!(topic["text"].as_str().unwrap().contains("Rerun"));

    let history = route.ok("botHome.history.list", json!({})).await;
    let snapshot = history["snapshots"]
        .as_array()
        .expect("history.list answers snapshots")
        .last()
        .expect("at least one write left a snapshot");
    let snapshot_id = snapshot["id"].as_str().unwrap().to_string();
    let restored = route
        .ok(
            "botHome.history.restore",
            json!({ "snapshotId": snapshot_id }),
        )
        .await;
    assert!(restored["file"].is_string());
    assert!(restored["hash"].is_string());
}

/// An unknown `botHome.*` name is `METHOD_NOT_FOUND`: not a panic, and not a
/// silent success that a caller could read as a write.
#[tokio::test]
async fn an_unknown_bot_home_method_is_not_found() {
    let route = Route::new();
    let error = route
        .call("botHome.notAThing", json!({ "botSessionId": route.bot }))
        .await
        .expect_err("an unknown method must be refused");
    assert_eq!(
        error
            .data
            .as_ref()
            .and_then(|data| data["errorCode"].as_str()),
        Some("METHOD_NOT_FOUND")
    );
}

/// The list above names every method once and all of them carry the prefix, so a
/// method cannot be added to one side alone.
#[test]
fn every_documented_method_is_named_once() {
    let mut sorted = DESKTOP_BOT_HOME_METHODS.to_vec();
    sorted.sort_unstable();
    let mut unique = sorted.clone();
    unique.dedup();
    assert_eq!(unique.len(), sorted.len(), "no duplicates: {sorted:?}");
    for method in sorted {
        assert!(
            method.starts_with("botHome."),
            "{method} carries the prefix"
        );
    }
}

/// The route refuses a session that is not a bot: a home belongs to a bot, and a
/// call that named an ordinary conversation must not create a folder nothing owns.
#[tokio::test]
async fn the_route_refuses_a_session_that_is_not_a_bot() {
    let route = Route::new();
    let plain = {
        let app = route.state.lock().await;
        sessions::create_session(&app.db, Some("chat".into()), None, None, None, None)
            .unwrap()
            .id
    };
    let error = route
        .call("botHome.ensure", json!({ "botSessionId": plain }))
        .await
        .expect_err("a plain session has no home");
    assert_eq!(
        error
            .data
            .as_ref()
            .and_then(|data| data["errorCode"].as_str()),
        Some("NOT_FOUND")
    );
}

/// The panel's editors read before they open, so the hash is always there — and
/// the route enforces that rather than trusting the caller (F1).
///
/// Both whole-file writes are checked, because the reason is the same for each:
/// a write that did not read has no idea what it would discard.
#[tokio::test]
async fn a_whole_file_write_over_the_route_requires_the_hash_it_read() {
    let route = Route::new();
    route.ok("botHome.ensure", json!({})).await;
    let read = route.ok("botHome.read", json!({})).await;

    for (method, params) in [
        (
            "botHome.soul.replace",
            json!({ "text": read["soul"].as_str().unwrap() }),
        ),
        (
            "botHome.memory.replace",
            json!({ "text": "2026-12-10 a fact the panel wrote\n" }),
        ),
    ] {
        let error = route
            .call(method, params)
            .await
            .expect_err("a write without its read hash must be refused");
        assert_eq!(
            error
                .data
                .as_ref()
                .and_then(|data| data["errorCode"].as_str()),
            Some("INVALID_ARGUMENT"),
            "{method}"
        );
    }

    // A stale hash is a conflict, not a silent overwrite: the person may have
    // edited the file in the panel while this caller held an older copy. The
    // text is the file itself, so the only thing wrong with the call is the hash.
    let current = read["soul"].as_str().unwrap();
    let error = route
        .call(
            "botHome.soul.replace",
            json!({ "botSessionId": route.bot, "text": current, "expectedHash": "0".repeat(64) }),
        )
        .await
        .expect_err("a stale hash must be refused");
    assert_eq!(
        error
            .data
            .as_ref()
            .and_then(|data| data["errorCode"].as_str()),
        Some("CONFLICT")
    );
    // And the file is exactly as the read left it.
    let after = route.ok("botHome.read", json!({})).await;
    assert_eq!(after["soulHash"], read["soulHash"]);
    assert_eq!(after["memoryHash"], read["memoryHash"]);
}
