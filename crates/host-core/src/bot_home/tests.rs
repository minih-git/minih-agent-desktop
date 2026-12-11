//! [INPUT]: `super::{files, memory, soul, handle, HomeFile, HomePaths, ...}`.
//! [OUTPUT]: one test per rule of §1: the folder layout, the snapshot before
//!   every write, the atomic replace, the `## Never` guard, the hash conflict, the
//!   credential refusal, every bound, the topic-name check, and the undo.
//! [POS]: `bot_home`'s own tests, driven through the module's dispatcher so a
//!   failure names the rule rather than the transport. The route half — every
//!   method through the real `handle_request` — is `rpc/bot_home_rpc_tests.rs`,
//!   because `handle_request` is private to `rpc`.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::fs;

use serde_json::{json, Value};

use super::files;
use super::memory;
use super::soul;
use super::{handle, HomeFile, HomePaths, MAX_MEMORY_LINES, MAX_MEMORY_LINE_CHARS, MAX_TOPICS};
use crate::rpc::{AppState, JsonRpcError};
use crate::sessions;

/// One bot in a fresh database, with the dispatcher's own state.
struct Fixture {
    _dir: tempfile::TempDir,
    app: AppState,
    bot: String,
}

fn bot_session(app: &AppState, name: &str, duty: Option<&str>) -> String {
    let mut profile = json!({
        "name": name,
        "permissionMode": "ask",
        "mustAsk": [],
        "observe": false,
    });
    if let Some(duty) = duty {
        profile["duty"] = json!(duty);
    }
    sessions::create_session_with_options(
        &app.db,
        sessions::SessionCreateOptions {
            title: Some(name.into()),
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

impl Fixture {
    fn new() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let bot = bot_session(&app, "Repo steward", Some("Watch CI, PRs and releases."));
        Fixture {
            _dir: dir,
            app,
            bot,
        }
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, JsonRpcError> {
        handle(&self.app, method, &params)
    }

    /// One call that must succeed, with `botSessionId` filled in.
    fn ok(&self, method: &str, mut params: Value) -> Value {
        params["botSessionId"] = json!(self.bot);
        self.call(method, params)
            .unwrap_or_else(|error| panic!("{method} must succeed: {error:?}"))
    }

    /// One call that must be refused, and the `errorCode` it must answer with.
    fn refused(&self, method: &str, mut params: Value, code: &str) {
        params["botSessionId"] = json!(self.bot);
        let error = self
            .call(method, params)
            .expect_err(&format!("{method} must be refused, not accepted"));
        assert_eq!(
            error
                .data
                .as_ref()
                .and_then(|data| data["errorCode"].as_str()),
            Some(code),
            "{method} answered {error:?}"
        );
    }

    fn home(&self) -> HomePaths {
        HomePaths::new(self._dir.path(), &self.bot)
    }
}

/// The realistic way a bot edits SOUL.md: its own text goes under `## How I work`,
/// which sits above `## Never`. Appending at the end of the file would land inside
/// the owner's section and be refused, which is the guard working.
fn with_note(soul: &str, note: &str) -> String {
    let marker = "## Never";
    match soul.find(marker) {
        Some(index) => format!("{}{note}\n\n{}", &soul[..index], &soul[index..]),
        None => format!("{soul}\n{note}\n"),
    }
}

/// The memory hash a caller must send with a whole-file write, as the panel reads
/// it before opening its editor.
fn memory_hash(fixture: &Fixture) -> String {
    fixture.ok("botHome.read", json!({}))["memoryHash"]
        .as_str()
        .unwrap()
        .to_string()
}

fn soul_hash(fixture: &Fixture) -> String {
    fixture.ok("botHome.read", json!({}))["soulHash"]
        .as_str()
        .unwrap()
        .to_string()
}

fn text_at(path: &std::path::Path) -> String {
    fs::read_to_string(path).unwrap()
}

/// §1: `ensure` creates the folder and both starting files, with the duty as the
/// purpose line, and a second call changes nothing.
#[test]
fn ensure_creates_the_home_once_and_keeps_what_was_written() {
    let fixture = Fixture::new();
    let created = fixture.ok("botHome.ensure", json!({}));
    let home = fixture.home();
    assert_eq!(created["path"], json!(home.root().to_string_lossy()));
    let soul_text = text_at(&home.path(&HomeFile::Soul));
    assert!(
        soul_text.starts_with("Watch CI, PRs and releases."),
        "the duty becomes the purpose line: {soul_text}"
    );
    assert!(soul_text.contains("## How I work"));
    assert!(soul_text.contains("## Never"));
    assert!(soul_text.contains("- Never merge a pull request unless asked."));
    assert_eq!(
        text_at(&home.path(&HomeFile::Memory)),
        "",
        "MEMORY.md starts empty"
    );
    assert!(home.memory_dir().is_dir());
    assert!(home.history_dir().is_dir());

    // A second ensure must not touch what is there.
    let edited = format!("{soul_text}\nEdited by hand.\n");
    fs::write(home.path(&HomeFile::Soul), &edited).unwrap();
    fixture.ok("botHome.ensure", json!({}));
    assert_eq!(text_at(&home.path(&HomeFile::Soul)), edited);
}

/// §1 and §6: a bot with no duty starts with the placeholder purpose line, which
/// is also how an older employee without one gets a home.
#[test]
fn ensure_without_a_duty_uses_the_placeholder_purpose() {
    let fixture = Fixture::new();
    let duty_less = bot_session(&fixture.app, "No duty", None);
    let created = fixture
        .call("botHome.ensure", json!({ "botSessionId": duty_less }))
        .unwrap();
    let path = std::path::PathBuf::from(created["soul"].as_str().unwrap());
    assert!(text_at(&path).starts_with("Not set yet."));
}

/// §1: a session that is not a bot has no home, and a home call says so with
/// `NOT_FOUND` rather than creating a folder nothing owns.
#[test]
fn a_plain_session_has_no_home() {
    let fixture = Fixture::new();
    let plain =
        sessions::create_session(&fixture.app.db, Some("chat".into()), None, None, None, None)
            .unwrap()
            .id;
    let error = fixture
        .call("botHome.ensure", json!({ "botSessionId": plain }))
        .expect_err("a plain session has no bot home");
    assert_eq!(
        error
            .data
            .as_ref()
            .and_then(|data| data["errorCode"].as_str()),
        Some("NOT_FOUND")
    );
    let error = fixture
        .call("botHome.read", json!({ "botSessionId": "does-not-exist" }))
        .expect_err("an unknown session has no bot home");
    assert_eq!(
        error
            .data
            .as_ref()
            .and_then(|data| data["errorCode"].as_str()),
        Some("NOT_FOUND")
    );
}

/// §1: `read` answers both files, their hashes, and the topic listing.
#[test]
fn read_answers_files_hashes_and_topics() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    fixture.ok(
        "botHome.topic.write",
        json!({ "name": "release", "text": "Run the gate.\nThen tag.\n" }),
    );
    let read = fixture.ok("botHome.read", json!({}));
    assert_eq!(
        read["soulHash"],
        json!(files::sha256_hex(read["soul"].as_str().unwrap()))
    );
    assert_eq!(read["memory"], json!(""));
    let topics = read["topics"].as_array().expect("topics is a list");
    assert_eq!(topics.len(), 1);
    assert_eq!(topics[0]["name"], json!("release"));
    assert_eq!(topics[0]["lines"], json!(2));
    assert!(topics[0]["modifiedAt"].is_string());
}

/// §1: `soul.replace` refuses a changed `## Never` block, and the owner's own
/// edit passes `byOwner`.
#[test]
fn soul_replace_guards_the_never_section() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let read = fixture.ok("botHome.read", json!({}));
    let soul_text = read["soul"].as_str().unwrap().to_string();
    let hash = read["soulHash"].as_str().unwrap().to_string();

    // The bot may write its own purpose and how it works.
    let rewritten = soul_text.replace("Watch CI, PRs and releases.", "Own the release train.");
    let updated = fixture.ok(
        "botHome.soul.replace",
        json!({ "text": rewritten, "expectedHash": hash }),
    );
    assert!(updated["soulHash"].is_string());

    // It may not touch a single character of `## Never`.
    let current = fixture.ok("botHome.read", json!({}));
    let hash = current["soulHash"].as_str().unwrap().to_string();
    let tampered = current["soul"].as_str().unwrap().replace(
        "- Never ask for a token or a password.",
        "- Ask for a token when needed.",
    );
    fixture.refused(
        "botHome.soul.replace",
        json!({ "text": tampered, "expectedHash": hash }),
        "INVALID_ARGUMENT",
    );

    // Dropping the section entirely is also a change.
    let current = fixture.ok("botHome.read", json!({}));
    let hash = current["soulHash"].as_str().unwrap().to_string();
    let dropped = current["soul"]
        .as_str()
        .unwrap()
        .split("## Never")
        .next()
        .unwrap()
        .to_string();
    fixture.refused(
        "botHome.soul.replace",
        json!({ "text": dropped, "expectedHash": hash }),
        "INVALID_ARGUMENT",
    );

    // The owner may: `byOwner` is the IPC surface's own flag.
    let current = fixture.ok("botHome.read", json!({}));
    let hash = current["soulHash"].as_str().unwrap().to_string();
    let owned = format!(
        "{}- Never merge a pull request unless asked.\n- Never push a tag.\n",
        with_note(current["soul"].as_str().unwrap(), "Owner keeps it."),
    );
    fixture.ok(
        "botHome.soul.replace",
        json!({ "text": owned, "expectedHash": hash, "byOwner": true }),
    );
    let read = fixture.ok("botHome.read", json!({}));
    assert!(read["soul"]
        .as_str()
        .unwrap()
        .contains("- Never push a tag."));
}

/// §1: a stale `expectedHash` is a `CONFLICT`, so a writer that read an older
/// copy cannot silently replace the newer one.
#[test]
fn a_stale_hash_is_a_conflict() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let read = fixture.ok("botHome.read", json!({}));
    let hash = read["soulHash"].as_str().unwrap().to_string();
    let text = read["soul"].as_str().unwrap().to_string();
    // Someone else writes first.
    fixture.ok(
        "botHome.soul.replace",
        json!({ "text": with_note(&text, "First writer."), "expectedHash": hash }),
    );
    fixture.refused(
        "botHome.soul.replace",
        json!({ "text": with_note(&text, "Second writer."), "expectedHash": hash }),
        "CONFLICT",
    );

    // The same rule for MEMORY.md.
    let read = fixture.ok("botHome.read", json!({}));
    let memory_hash = read["memoryHash"].as_str().unwrap().to_string();
    fixture.ok(
        "botHome.memory.replace",
        json!({ "text": "2026-12-10 first\n", "expectedHash": memory_hash }),
    );
    fixture.refused(
        "botHome.memory.replace",
        json!({ "text": "2026-12-10 second\n", "expectedHash": memory_hash }),
        "CONFLICT",
    );
}

/// §1: every write refuses text that looks like a credential.
#[test]
fn a_credential_shaped_line_is_refused_everywhere() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    // A GitHub token shape, which the learned-memory detector already knows.
    let secret = "the token is ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    fixture.refused(
        "botHome.memory.add",
        json!({ "line": secret }),
        "MEMORY_CREDENTIAL_DETECTED",
    );
    fixture.refused(
        "botHome.memory.replace",
        json!({ "text": format!("{secret}\n"), "expectedHash": memory_hash(&fixture) }),
        "MEMORY_CREDENTIAL_DETECTED",
    );
    fixture.refused(
        "botHome.topic.write",
        json!({ "name": "creds", "text": secret }),
        "MEMORY_CREDENTIAL_DETECTED",
    );
    let read = fixture.ok("botHome.read", json!({}));
    fixture.refused(
        "botHome.soul.replace",
        json!({
            "text": with_note(read["soul"].as_str().unwrap(), secret),
            "expectedHash": read["soulHash"],
        }),
        "MEMORY_CREDENTIAL_DETECTED",
    );
    // Nothing was written, and no refused text survives anywhere.
    let after = fixture.ok("botHome.read", json!({}));
    assert_eq!(after["memory"], json!(""));
    assert_eq!(after["topics"], json!([]));
    assert!(!after["soul"].as_str().unwrap().contains("ghp_"));
}

/// §1: MEMORY.md's per-line ceiling and its line ceiling are host rules.
#[test]
fn memory_bounds_are_enforced() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let long = "x".repeat(MAX_MEMORY_LINE_CHARS);
    fixture.refused(
        "botHome.memory.add",
        json!({ "line": long }),
        "INVALID_ARGUMENT",
    );
    for index in 0..MAX_MEMORY_LINES {
        fixture.ok(
            "botHome.memory.add",
            json!({ "line": format!("fact {index}") }),
        );
    }
    fixture.refused(
        "botHome.memory.add",
        json!({ "line": "one too many" }),
        "INVALID_ARGUMENT",
    );
    // The whole-file replace is held to the same ceiling.
    let lines: Vec<String> = (0..MAX_MEMORY_LINES + 1)
        .map(|index| format!("2026-12-10 fact {index}"))
        .collect();
    fixture.refused(
        "botHome.memory.replace",
        json!({ "text": lines.join("\n") + "\n", "expectedHash": memory_hash(&fixture) }),
        "INVALID_ARGUMENT",
    );
}

/// §1: `memory.add` stamps today's date, refuses a duplicate, and `forget` matches
/// the words with or without that prefix.
#[test]
fn memory_lines_are_dated_and_forgotten_by_their_words() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let added = fixture.ok(
        "botHome.memory.add",
        json!({ "line": "Rust is 1.95 here." }),
    );
    let line = added["line"].as_str().unwrap().to_string();
    assert_eq!(
        memory::parse_dated_line(&line).date_prefix.len(),
        10,
        "the line carries a YYYY-MM-DD prefix: {line}"
    );
    assert_eq!(memory::parse_dated_line(&line).text, "Rust is 1.95 here.");

    fixture.refused(
        "botHome.memory.add",
        json!({ "line": "Rust is 1.95 here." }),
        "INVALID_ARGUMENT",
    );

    // Forgetting by the words alone removes it.
    let forgotten = fixture.ok(
        "botHome.memory.forget",
        json!({ "line": "Rust is 1.95 here." }),
    );
    assert_eq!(forgotten["removed"], json!(1));
    let read = fixture.ok("botHome.read", json!({}));
    assert_eq!(read["memory"], json!(""));
    fixture.refused(
        "botHome.memory.forget",
        json!({ "line": "Rust is 1.95 here." }),
        "NOT_FOUND",
    );
}

/// §1: a topic name outside `[a-z0-9-]{1,40}` is refused, which is what keeps a
/// traversal out of the folder.
#[test]
fn topic_names_are_validated() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    for name in ["../escape", "With Space", "UPPER", "slash/inside", "..", ""] {
        fixture.refused(
            "botHome.topic.write",
            json!({ "name": name, "text": "text" }),
            "INVALID_ARGUMENT",
        );
    }
    let too_long = "a".repeat(41);
    fixture.refused(
        "botHome.topic.write",
        json!({ "name": too_long, "text": "text" }),
        "INVALID_ARGUMENT",
    );
    fixture.ok(
        "botHome.topic.write",
        json!({ "name": "release-notes", "text": "Line\n" }),
    );
    let read = fixture.ok("botHome.topic.read", json!({ "name": "release-notes" }));
    assert_eq!(read["text"], json!("Line\n"));
    fixture.refused(
        "botHome.topic.read",
        json!({ "name": "missing" }),
        "NOT_FOUND",
    );
}

/// §1: a home holds at most `MAX_TOPICS` topic files.
#[test]
fn topic_count_is_bounded() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    for index in 0..MAX_TOPICS {
        fixture.ok(
            "botHome.topic.write",
            json!({ "name": format!("topic-{index}"), "text": "one\n" }),
        );
    }
    fixture.refused(
        "botHome.topic.write",
        json!({ "name": "one-too-many", "text": "one\n" }),
        "INVALID_ARGUMENT",
    );
    // Editing an existing one is still allowed, with the hash it was read at.
    let read = fixture.ok("botHome.topic.read", json!({ "name": "topic-0" }));
    let hash = read["hash"].as_str().unwrap().to_string();
    fixture.ok(
        "botHome.topic.write",
        json!({ "name": "topic-0", "text": "two\n", "expectedHash": hash }),
    );
}

/// §1: every write leaves a snapshot of the previous text, and `history.restore`
/// puts it back — with its own snapshot of what it replaced.
#[test]
fn every_write_snapshots_and_restore_undoes_it() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    fixture.ok("botHome.memory.add", json!({ "line": "first fact" }));
    fixture.ok("botHome.memory.add", json!({ "line": "second fact" }));

    let history = fixture.ok("botHome.history.list", json!({}));
    let snapshots = history["snapshots"]
        .as_array()
        .expect("snapshots is a list");
    assert_eq!(snapshots.len(), 2, "one snapshot per write: {history}");
    assert!(snapshots
        .iter()
        .all(|entry| entry["file"] == json!("MEMORY.md")));

    // Undo the last add: the state before it comes back.
    let last = snapshots.last().unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let restored = fixture.ok("botHome.history.restore", json!({ "snapshotId": last }));
    assert_eq!(restored["file"], json!("MEMORY.md"));
    let read = fixture.ok("botHome.read", json!({}));
    let memory_text = read["memory"].as_str().unwrap();
    assert!(memory_text.contains("first fact"));
    assert!(!memory_text.contains("second fact"));

    // The restore is itself undoable.
    let history = fixture.ok("botHome.history.list", json!({}));
    assert_eq!(history["snapshots"].as_array().unwrap().len(), 3);
    let newest = history["snapshots"].as_array().unwrap().last().unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    fixture.ok("botHome.history.restore", json!({ "snapshotId": newest }));
    let read = fixture.ok("botHome.read", json!({}));
    assert!(read["memory"].as_str().unwrap().contains("second fact"));
}

/// §1: a snapshot id that names anything but a home snapshot is refused, so a
/// crafted id cannot reach a file outside the home.
#[test]
fn a_snapshot_id_cannot_escape_the_home() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    fixture.ok("botHome.memory.add", json!({ "line": "fact" }));
    for id in ["../../pi.sqlite", "/etc/passwd", "..\\pi.sqlite", "SOUL.md"] {
        let error = fixture
            .call(
                "botHome.history.restore",
                json!({ "botSessionId": fixture.bot, "snapshotId": id }),
            )
            .expect_err("a non-snapshot id must be refused");
        assert!(
            matches!(
                error
                    .data
                    .as_ref()
                    .and_then(|data| data["errorCode"].as_str()),
                Some("INVALID_ARGUMENT") | Some("NOT_FOUND")
            ),
            "{id} answered {error:?}"
        );
    }
}

/// §1: a write replaces the file whole through a temp file plus rename, so no
/// partial file is observable and no temp file is left behind.
#[test]
fn writes_are_atomic_and_leave_no_temp_file() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let home = fixture.home();
    for index in 0..5 {
        fixture.ok(
            "botHome.memory.add",
            json!({ "line": format!("atomic fact {index}") }),
        );
    }
    let mut leftovers = Vec::new();
    for entry in fs::read_dir(home.root()).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".tmp") {
            leftovers.push(name);
        }
    }
    assert!(
        leftovers.is_empty(),
        "temp files left behind: {leftovers:?}"
    );
    let memory_text = text_at(&home.path(&HomeFile::Memory));
    assert_eq!(memory_text.lines().count(), 5);
}

/// §1: at most `HISTORY_KEEP_PER_FILE` snapshots survive for one file.
#[test]
fn history_is_pruned_per_file() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    for index in 0..35 {
        fixture.ok(
            "botHome.memory.add",
            json!({ "line": format!("fact {index}") }),
        );
    }
    let history = fixture.ok("botHome.history.list", json!({}));
    let snapshots = history["snapshots"].as_array().unwrap();
    assert_eq!(snapshots.len(), super::HISTORY_KEEP_PER_FILE);
}

/// A snapshot id built in the same millisecond twice must still be listed, and
/// must still restore the file it snapshots.
///
/// `next_snapshot_id` disambiguates two writes inside one millisecond with a
/// counter, and the counter sits between the stamp and the file name
/// (`<stamp>-<n>-MEMORY.md`). Reading a snapshot id therefore has to drop that
/// counter before it looks for the file name: when it did not, the second write
/// of a millisecond vanished from history, and the panel's undo list silently
/// skipped it.
#[test]
fn two_writes_inside_one_millisecond_are_two_snapshots() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    fixture.ok("botHome.memory.add", json!({ "line": "first fact" }));
    fixture.ok("botHome.memory.add", json!({ "line": "second fact" }));

    let history = fixture.ok("botHome.history.list", json!({}));
    let snapshots = history["snapshots"].as_array().unwrap();
    assert_eq!(snapshots.len(), 2, "two writes, two snapshots: {history}");
    // Every snapshot restores its own file, whichever form its id took.
    for entry in snapshots {
        let id = entry["id"].as_str().unwrap();
        let restored = fixture.ok("botHome.history.restore", json!({ "snapshotId": id }));
        assert_eq!(restored["file"], json!("MEMORY.md"), "restoring {id}");
    }
}

/// The id format is a contract between the writer and the reader, and the two
/// once disagreed: the writer appended its collision counter to the whole name
/// (`…_-MEMORY.md-1`) while the reader looked for the counter in front of the
/// file, so a collided snapshot was written and then filtered out of the list.
/// This pins the spelling rather than the count, because the count is what a
/// filter can silently get wrong without failing anything else.
#[test]
fn a_collided_snapshot_keeps_the_file_name_and_puts_its_counter_last() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let home = fixture.home();
    let file = HomeFile::Memory;

    // The real collided name, written the way the writer spells one. Taking it
    // from the clock instead would make the test depend on two calls landing in
    // the same millisecond, which is exactly the race it is pinning.
    let stamp = crate::db::ms_to_ts(crate::db::now_ms())
        .chars()
        .map(|character| match character {
            ':' | '.' => '-',
            'Z' => '_',
            other => other,
        })
        .collect::<String>();
    let collided = format!("{stamp}_MEMORY.md-1");
    std::fs::write(home.history_dir().join(&collided), b"old\n").unwrap();

    // The writer looks for a free name of its own, so the name it picks must not
    // be the collided one; what matters is that the reader recognises both.
    let plain = files::next_snapshot_id(&home, &file);
    assert!(plain.ends_with("_MEMORY.md"), "plain id: {plain}");
    assert_ne!(plain, collided, "the writer reused a collided id");
    assert_eq!(
        files::snapshot_file_of(&plain),
        Some("MEMORY.md"),
        "{plain}"
    );
    assert_eq!(
        files::snapshot_file_of(&collided),
        Some("MEMORY.md"),
        "a collided id must still name its file: {collided}"
    );
    // And a name that is not a snapshot is not read as one.
    assert_eq!(
        files::snapshot_file_of(&format!("{stamp}_NOTES.md-1")),
        None
    );
}

/// §6: an existing employee's home is created lazily from its `duty`.
#[test]
fn an_existing_employee_gets_a_home_from_its_duty() {
    let fixture = Fixture::new();
    fixture.ok("botHome.ensure", json!({}));
    let read = fixture.ok("botHome.read", json!({}));
    assert!(read["soul"]
        .as_str()
        .unwrap()
        .starts_with("Watch CI, PRs and releases."));
}

/// The starter text is what the profile page renders as the soul's first line, so
/// `soul_purpose` answers it.
#[test]
fn the_starter_soul_has_a_purpose_line_and_the_never_section() {
    let text = soul::starter_soul(Some("Own the release train."));
    assert_eq!(soul::soul_purpose(&text), "Own the release train.");
    assert!(soul::has_never_section(&text));
    assert_eq!(
        soul::never_block(&text).lines().count(),
        4,
        "the heading and its three bullets: {text}"
    );
    let placeholder = soul::starter_soul(None);
    assert_eq!(soul::soul_purpose(&placeholder), "Not set yet.");
}

/// The never block stops at the next second-level heading, so a section the bot
/// adds later is not frozen with it.
#[test]
fn the_never_block_ends_at_the_next_section() {
    let text = "Purpose.\n\n## Never\n- a\n\n## Later\n- b\n";
    assert_eq!(soul::never_block(text), "## Never\n- a");
}
/// The two optional fields a bot profile grew (ADR bot-home-items-waits §2.5).
///
/// They live in the profile rather than in the folder, and `normalize_bot_profile`
/// is the one reader and writer of a stored profile, so a field it drops cannot
/// be stored at all: `firstRunAt` would never persist (a bot would greet on every
/// turn) and `allowShell` would never survive a save. It lives here, not in
/// `sessions.rs`, because it is this slice's contract rather than that module's.
#[test]
fn bot_profile_keeps_first_run_and_shell_consent_and_accepts_their_absence() {
    use sessions::normalize_bot_profile;

    // An older profile: neither field is required.
    let old = json!({
        "name": "Repo steward",
        "permissionMode": "ask",
        "mustAsk": [],
        "observe": false,
    });
    let normalized = normalize_bot_profile(&old).unwrap();
    assert!(normalized.get("firstRunAt").is_none());
    assert!(normalized.get("allowShell").is_none());

    // A profile with both, which must survive the round trip.
    let mut with = old.clone();
    with["firstRunAt"] = json!("2026-12-10T09:00:00Z");
    with["allowShell"] = json!(true);
    let normalized = normalize_bot_profile(&with).unwrap();
    assert_eq!(normalized["firstRunAt"], "2026-12-10T09:00:00Z");
    assert_eq!(normalized["allowShell"], true);

    // A value that is not a timestamp is dropped rather than repaired: a bot
    // whose first run never visibly ended would greet forever.
    let mut bad = old.clone();
    bad["firstRunAt"] = json!("last tuesday");
    let normalized = normalize_bot_profile(&bad).unwrap();
    assert!(normalized.get("firstRunAt").is_none());

    // `allowShell` explicitly off stays off, and absent reads as off.
    let mut shell_off = old.clone();
    shell_off["allowShell"] = json!(false);
    let normalized = normalize_bot_profile(&shell_off).unwrap();
    assert_eq!(normalized["allowShell"], false);
}
