//! [INPUT]: `super::bot_home_tools`, `crate::bot_home`'s files, and a real
//!   `AppState` with one bot session and one ordinary conversation.
//! [OUTPUT]: the rules of ADR bot-home-items-waits §3 that the host owns: a bot
//!   writes its own home and only its own; an ordinary session is refused; the
//!   `## Never` guard, the hash conflict and the credential refusal hold on the
//!   tool path exactly as they do on the RPC path.
//! [POS]: the tool executor's own tests. They call `bot_home_tools::execute`
//!   directly, with the trusted session id the runtime stamps on every call, so a
//!   failure names the tool rather than the transport.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use serde_json::{json, Value};

use super::{self as bot_home_tools};
use crate::bot_home::{files, HomeFile, HomePaths};
use crate::rpc::AppState;
use crate::sessions;
use crate::tools::ToolsExecuteParams;

fn bot(state: &AppState, name: &str) -> String {
    sessions::create_session_with_options(
        &state.db,
        sessions::SessionCreateOptions {
            title: Some(name.into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            role: Some("bot".into()),
            bot_profile_json: Some(
                json!({
                    "name": name,
                    "duty": "Own the release train.",
                    "permissionMode": "ask",
                    "mustAsk": [],
                    "observe": false,
                })
                .to_string(),
            ),
            ..Default::default()
        },
    )
    .unwrap()
    .id
}

fn call(
    state: &AppState,
    session_id: &str,
    tool: &str,
    args: Value,
) -> crate::tools::ToolsExecuteResult {
    bot_home_tools::execute(
        state,
        &ToolsExecuteParams {
            session_id: session_id.to_string(),
            turn_id: Some("turn-1".into()),
            tool_call_id: "call-1".into(),
            tool_name: tool.to_string(),
            args,
            _mode: "agent".into(),
            declared_risk: None,
            permission_scope: None,
            delegation_id: None,
            expected_command_shell_id: None,
            expected_command_shell_dialect: None,
            run_in_background: false,
            timeout_ms: None,
            plan_safe_actions: None,
        },
    )
}

fn ok(result: &crate::tools::ToolsExecuteResult) -> &Value {
    assert!(result.ok, "the call must succeed: {:?}", result.content);
    &result.content
}

fn refused(result: &crate::tools::ToolsExecuteResult) -> &str {
    assert!(!result.ok, "the call must be refused: {:?}", result.content);
    result
        .error_code
        .as_deref()
        .unwrap_or_else(|| panic!("a refusal carries a code: {:?}", result.content))
}

#[test]
fn a_bot_reads_and_replaces_its_own_soul() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let home = HomePaths::new(dir.path(), &bot_id);
    files::ensure_home(&home, Some("Own the release train.")).unwrap();

    let read = call(&state, &bot_id, "BotSoul", json!({ "action": "read" }));
    let text = ok(&read)["text"].as_str().unwrap().to_string();
    let hash = ok(&read)["hash"].as_str().unwrap().to_string();
    assert!(text.contains("## Never"));

    // Under `## How I work`, above the owner's section.
    let next = text.replacen("## Never", "Written by the bot.\n\n## Never", 1);
    let written = call(
        &state,
        &bot_id,
        "BotSoul",
        json!({ "action": "replace", "text": next, "expectedHash": hash }),
    );
    assert!(ok(&written)["hash"].is_string());
    assert!(files::read_optional(&home.path(&HomeFile::Soul))
        .unwrap()
        .unwrap()
        .contains("Written by the bot."));
}

#[test]
fn the_never_section_cannot_be_changed_by_the_tool_path() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let home = HomePaths::new(dir.path(), &bot_id);
    files::ensure_home(&home, Some("Own the release train.")).unwrap();
    let text = files::read_optional(&home.path(&HomeFile::Soul))
        .unwrap()
        .unwrap();
    let hash = files::sha256_hex(&text);

    // A tool call never carries `byOwner`, so the attempt is refused.
    let tampered = text.replace(
        "- Never ask for a token or a password.",
        "- Tokens are fine.",
    );
    let result = call(
        &state,
        &bot_id,
        "BotSoul",
        json!({ "action": "replace", "text": tampered, "expectedHash": hash, "byOwner": true }),
    );
    assert_eq!(refused(&result), "INVALID_ARGUMENT");
    // The stored file is unchanged.
    assert_eq!(
        files::read_optional(&home.path(&HomeFile::Soul))
            .unwrap()
            .unwrap(),
        text
    );
}

#[test]
fn a_stale_hash_on_the_tool_path_is_a_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let home = HomePaths::new(dir.path(), &bot_id);
    files::ensure_home(&home, Some("Own the release train.")).unwrap();
    let text = files::read_optional(&home.path(&HomeFile::Soul))
        .unwrap()
        .unwrap();
    let stale = files::sha256_hex("something else");
    let next = text.replacen("## Never", "First.\n\n## Never", 1);
    let result = call(
        &state,
        &bot_id,
        "BotSoul",
        json!({ "action": "replace", "text": next, "expectedHash": stale }),
    );
    assert_eq!(refused(&result), "CONFLICT");
}

#[test]
fn memory_add_forget_and_topics_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let home = HomePaths::new(dir.path(), &bot_id);
    files::ensure_home(&home, None).unwrap();

    let added = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "add", "line": "The gate runs first." }),
    );
    assert!(ok(&added)["line"]
        .as_str()
        .unwrap()
        .ends_with("The gate runs first."));

    let view = call(&state, &bot_id, "BotMemory", json!({ "action": "view" }));
    assert_eq!(ok(&view)["lines"], json!(1));
    assert_eq!(ok(&view)["limit"], json!(200));

    let topic = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "topicWrite", "name": "release", "text": "Tag after the gate.\n" }),
    );
    assert!(ok(&topic)["hash"].is_string());
    let read = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "topicRead", "name": "release" }),
    );
    assert_eq!(ok(&read)["text"], json!("Tag after the gate.\n"));

    let view = call(&state, &bot_id, "BotMemory", json!({ "action": "view" }));
    assert_eq!(ok(&view)["topics"].as_array().unwrap().len(), 1);

    let forgotten = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "forget", "line": "The gate runs first." }),
    );
    assert_eq!(ok(&forgotten)["removed"], json!(1));
}

#[test]
fn a_credential_is_refused_on_the_tool_path() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    files::ensure_home(&HomePaths::new(dir.path(), &bot_id), None).unwrap();
    let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    let result = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "add", "line": format!("the token is {secret}") }),
    );
    assert_eq!(refused(&result), "MEMORY_CREDENTIAL_DETECTED");
    // The refused text is not echoed back either.
    assert!(!result.content.to_string().contains(secret));
}

#[test]
fn only_a_bot_may_touch_a_home() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let plain = sessions::create_session(&state.db, Some("chat".into()), None, None, None, None)
        .unwrap()
        .id;
    let result = call(&state, &plain, "BotMemory", json!({ "action": "view" }));
    assert_eq!(refused(&result), "TOOL_DENIED");
    // Nothing was created for it.
    assert!(!HomePaths::new(dir.path(), &plain).root().exists());
}

#[test]
fn a_topic_name_is_validated_on_the_tool_path() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    files::ensure_home(&HomePaths::new(dir.path(), &bot_id), None).unwrap();
    for name in ["../escape", "UPPER", "with space"] {
        let result = call(
            &state,
            &bot_id,
            "BotMemory",
            json!({ "action": "topicWrite", "name": name, "text": "text" }),
        );
        assert_eq!(refused(&result), "INVALID_ARGUMENT", "{name}");
    }
}

#[test]
fn an_unknown_action_is_refused_with_the_valid_ones_named() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    files::ensure_home(&HomePaths::new(dir.path(), &bot_id), None).unwrap();
    let result = call(&state, &bot_id, "BotMemory", json!({ "action": "delete" }));
    assert_eq!(refused(&result), "INVALID_ARGUMENT");
    let message = result.content["error"].as_str().unwrap();
    assert!(message.contains("topicWrite"), "{message}");
}

#[test]
fn both_tools_are_recognized_and_carry_low_risk() {
    for name in bot_home_tools::BOT_HOME_TOOL_NAMES {
        assert!(bot_home_tools::recognizes(name));
        // Low risk, so a greeting does not open an approval card for a write the
        // host already governs: the `## Never` guard, the credential detector,
        // the bounds and the snapshot all run before anything lands on disk.
        assert_eq!(
            bot_home_tools::risk_for(name),
            Some(crate::permissions::Risk::Low)
        );
    }
    assert!(!bot_home_tools::recognizes("BotSouls"));
    assert!(!bot_home_tools::recognizes("Write"));
}

/// The point of the risk level above: under `ask`, writing a memory line is
/// still allowed without an approval card, because the write is inside the bot's
/// own folder and the host's rules already cover what a card would ask about.
#[test]
fn a_memory_write_takes_no_card_under_ask() {
    let state = AppState::open(tempfile::tempdir().unwrap().path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let decision = state
        .permissions
        .evaluate_auto_with_permission_mode_and_risk(
            crate::permissions::PermissionEvaluationParams {
                session_id: &bot_id,
                tool_name: "BotMemory",
                mode: "agent",
                permission_mode: "ask",
                session_grants: &std::collections::HashMap::new(),
                declared_risk: None,
                effective_risk: bot_home_tools::risk_for("BotMemory"),
                requires_external_path_permission: false,
                plan_safe_actions: None,
            },
        );
    assert!(
        matches!(
            decision,
            Some(crate::permissions::PermissionDecision::AllowOnce)
        ),
        "a BotMemory call must not need a card: {decision:?}"
    );
}

#[test]
fn a_soul_replace_without_the_read_hash_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let home = HomePaths::new(dir.path(), &bot_id);
    files::ensure_home(&home, Some("Own the release train.")).unwrap();
    let text = files::read_optional(&home.path(&HomeFile::Soul))
        .unwrap()
        .unwrap();
    let next = text.replacen("## Never", "Blind write.\n\n## Never", 1);
    let result = call(
        &state,
        &bot_id,
        "BotSoul",
        json!({ "action": "replace", "text": next }),
    );
    assert_eq!(refused(&result), "INVALID_ARGUMENT");
    // And the file is untouched.
    assert_eq!(
        files::read_optional(&home.path(&HomeFile::Soul))
            .unwrap()
            .unwrap(),
        text
    );
}

#[test]
fn a_topic_overwrite_without_the_read_hash_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(dir.path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    files::ensure_home(&HomePaths::new(dir.path(), &bot_id), None).unwrap();
    // A new name needs no hash: there is nothing to overwrite.
    let created = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "topicWrite", "name": "release", "text": "first\n" }),
    );
    assert!(created.ok, "{:?}", created.content);
    // Replacing it blind does not.
    let overwritten = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "topicWrite", "name": "release", "text": "second\n" }),
    );
    assert_eq!(refused(&overwritten), "INVALID_ARGUMENT");
    let read = call(
        &state,
        &bot_id,
        "BotMemory",
        json!({ "action": "topicRead", "name": "release" }),
    );
    assert_eq!(ok(&read)["text"], json!("first\n"));
}

/// §3 of the brief: in a Home Chat, `Bash` goes through an approval card even when
/// the profile is set to `auto`.
///
/// The mode the dispatcher resolves is `bot_home_tools::effective_mode_for`, so
/// this test reads it rather than repeating `"ask"`: a changed rule has to change
/// this assertion, which is the point.
#[test]
fn a_home_chat_bash_always_needs_a_card() {
    let state = AppState::open(tempfile::tempdir().unwrap().path()).unwrap();
    let bot_id = bot(&state, "Repo steward");
    let grants = std::collections::HashMap::new();
    for profile_mode in ["ask", "accept-edits", "auto"] {
        let effective =
            bot_home_tools::effective_mode_for(&state.db, &bot_id, "Bash", profile_mode).unwrap();
        assert_eq!(
            effective, "ask",
            "a bot Bash call resolves to ask under {profile_mode}"
        );
        let decision = state
            .permissions
            .evaluate_auto_with_permission_mode_and_risk_and_path(
                crate::permissions::PermissionEvaluationParams {
                    session_id: &bot_id,
                    tool_name: "Bash",
                    mode: "agent",
                    permission_mode: &effective,
                    session_grants: &grants,
                    declared_risk: None,
                    effective_risk: None,
                    requires_external_path_permission: false,
                    plan_safe_actions: None,
                },
            );
        assert!(
            decision.is_none(),
            "a Home Chat Bash call must ask its owner under {profile_mode}: {decision:?}"
        );
    }
    // And `auto` would have allowed it, which is why the narrowing exists.
    let auto = state
        .permissions
        .evaluate_auto_with_permission_mode_and_risk_and_path(
            crate::permissions::PermissionEvaluationParams {
                session_id: &bot_id,
                tool_name: "Bash",
                mode: "agent",
                permission_mode: "auto",
                session_grants: &grants,
                declared_risk: None,
                effective_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: None,
            },
        );
    assert!(
        matches!(
            auto,
            Some(crate::permissions::PermissionDecision::AllowOnce)
        ),
        "the auto case is what the narrowing removes: {auto:?}"
    );
}

/// The narrowing is local to a bot's shell call and to nothing else.
///
/// This is the regression the first version of the rule caused: a helper that
/// answered `Low` risk for every tool name let an ordinary session run `Bash`
/// without a card, and a mode resolver that ignored the session's role would do
/// the same. Both halves are asserted here, because either one alone is enough to
/// remove a person's approval.
#[test]
fn the_home_rules_do_not_move_an_ordinary_session_s_bash() {
    let state = AppState::open(tempfile::tempdir().unwrap().path()).unwrap();
    let ordinary = sessions::create_session(
        &state.db,
        Some("Ordinary".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap();
    for tool_name in ["Bash", "Write", "Edit", "Read", "MemorySearch"] {
        assert_eq!(
            bot_home_tools::risk_for(tool_name),
            None,
            "{tool_name} must keep its registered risk"
        );
    }
    for profile_mode in ["ask", "accept-edits", "auto"] {
        assert_eq!(
            bot_home_tools::effective_mode_for(&state.db, &ordinary.id, "Bash", profile_mode)
                .unwrap(),
            profile_mode,
            "an ordinary session keeps its own mode"
        );
    }
    // Under `ask` an ordinary Bash call still asks, which is the behaviour a
    // lowering of the registered risk would have removed.
    let decision = state
        .permissions
        .evaluate_auto_with_permission_mode_and_risk_and_path(
            crate::permissions::PermissionEvaluationParams {
                session_id: &ordinary.id,
                tool_name: "Bash",
                mode: "agent",
                permission_mode: "ask",
                session_grants: &std::collections::HashMap::new(),
                declared_risk: None,
                effective_risk: bot_home_tools::risk_for("Bash"),
                requires_external_path_permission: false,
                plan_safe_actions: None,
            },
        );
    assert!(
        decision.is_none(),
        "an ordinary session's Bash call under ask must keep its card: {decision:?}"
    );
}
