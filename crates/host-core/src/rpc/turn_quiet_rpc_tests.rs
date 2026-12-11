//! [INPUT]: `super::handle_request` — the real router — and a turn row the case
//!   writes itself, because `turns.origin` is what decides the answer.
//! [OUTPUT]: `session.endTurn`'s silence rule at the wire: a host turn's quiet
//!   request is granted, an owner turn's is refused, and a turn with no origin
//!   is refused with it. Each case also reads the notification table back, so
//!   the assertion is what the person would see rather than the parameter.
//! [POS]: the quiet route's proof (ADR bot-home-items-waits §9). It lives beside
//!   the module and beside `bot_items_dispatch_tests` for the same reason: the
//!   rule is enforced in Rust, and every test that stood in for the host with a
//!   stub could not tell a granted request from a refused one.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{handle_request, AppState};
use crate::sessions;

struct Route {
    app: AppState,
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    session: String,
}

impl Route {
    fn new() -> Route {
        let dir = tempfile::tempdir().unwrap().keep();
        let mut app = AppState::open(&dir).unwrap();
        app.handshook = true;
        let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        Route {
            app: {
                // A second handle onto the same data directory, for reading back
                // what the route wrote. The route holds the live one.
                AppState::open(&dir).unwrap()
            },
            state,
            tx,
            session: session.id,
        }
    }

    /// One running turn carrying `origin`, written the way the host writes it.
    fn turn(&self, origin: Option<&str>) -> String {
        let turn = sessions::begin_turn(
            &self.app.db,
            &self.session,
            None,
            None,
            origin.unwrap_or("owner"),
        )
        .unwrap();
        if origin.is_none() {
            self.app
                .db
                .conn()
                .execute("UPDATE turns SET origin = NULL WHERE id = ?1", [&turn])
                .unwrap();
        }
        turn
    }

    async fn end(&self, turn: &str, quiet: bool) -> Value {
        handle_request(
            self.state.clone(),
            "session.endTurn",
            json!({ "turnId": turn, "status": "completed", "quiet": quiet }),
            self.tx.clone(),
        )
        .await
        .unwrap()
    }

    /// `session.turnEnding`, the question a push asks after the close.
    async fn ending(&self, turn: &str) -> Value {
        handle_request(
            self.state.clone(),
            "session.turnEnding",
            json!({ "turnId": turn }),
            self.tx.clone(),
        )
        .await
        .unwrap()
    }

    /// The notification rows a settlement left behind, read from the host's own
    /// table rather than from the response.
    fn notifications(&self) -> i64 {
        self.app
            .db
            .conn()
            .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
            .unwrap()
    }
}

#[tokio::test]
async fn a_quiet_request_on_a_host_turn_is_granted_and_writes_no_notification() {
    let route = Route::new();
    let turn = route.turn(Some("host"));
    let response = route.end(&turn, true).await;
    assert_eq!(response["quiet"], json!(true));
    assert_eq!(response["ok"], json!(true));
    assert!(response.get("notification").is_none());
    assert_eq!(route.notifications(), 0);
}

#[tokio::test]
async fn a_quiet_request_on_an_owner_turn_is_refused_and_the_person_is_told() {
    // The person typed the words that produced this reply: silence is not theirs
    // to ask for, and Main asking anyway changes nothing.
    let route = Route::new();
    let turn = route.turn(Some("owner"));
    let response = route.end(&turn, true).await;
    // Absent rather than false: the response keeps the shape every caller saw
    // before silence existed, and only a granted request adds to it.
    assert!(
        response.get("quiet").is_none(),
        "an owner turn reported silence"
    );
    assert_eq!(response["ok"], json!(true));
    assert!(response.get("notification").is_some());
    assert_eq!(route.notifications(), 1);
}

#[tokio::test]
async fn a_quiet_request_on_a_turn_with_no_origin_is_refused() {
    // Fail closed: an origin this build cannot name is not the host's.
    let route = Route::new();
    let turn = route.turn(None);
    let response = route.end(&turn, true).await;
    assert!(
        response.get("quiet").is_none(),
        "a turn with no origin reported silence"
    );
    assert_eq!(route.notifications(), 1);
}

#[tokio::test]
async fn a_host_turn_that_did_not_ask_for_quiet_still_notifies() {
    // The old behavior, unchanged: only an explicit request can be quiet.
    let route = Route::new();
    let turn = route.turn(Some("host"));
    let response = route.end(&turn, false).await;
    assert!(response.get("quiet").is_none());
    assert_eq!(route.notifications(), 1);
}

#[tokio::test]
async fn a_turn_that_has_not_ended_is_not_reported_quiet() {
    // The push races the settlement, and a guess here would silence an answer
    // whose verdict is still being written.
    let route = Route::new();
    let turn = route.turn(Some("host"));
    let ending = route.ending(&turn).await;
    assert_eq!(ending["ending"]["status"], json!("running"));
    assert_eq!(ending["ending"]["quiet"], json!(false));
}

#[tokio::test]
async fn a_settled_quiet_turn_reports_the_verdict_the_push_obeys() {
    let route = Route::new();
    let turn = route.turn(Some("host"));
    route.end(&turn, true).await;
    let ending = route.ending(&turn).await;
    assert_eq!(ending["ending"]["quiet"], json!(true));
    assert_eq!(ending["ending"]["status"], json!("completed"));
}

#[tokio::test]
async fn a_settled_owner_turn_reports_not_quiet() {
    let route = Route::new();
    let turn = route.turn(Some("owner"));
    route.end(&turn, true).await;
    assert_eq!(route.ending(&turn).await["ending"]["quiet"], json!(false));
}

#[tokio::test]
async fn an_unknown_turn_has_no_ending_to_report() {
    let route = Route::new();
    assert_eq!(route.ending("missing").await["ending"], json!(null));
}
