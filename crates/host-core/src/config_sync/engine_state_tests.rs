//! What the settings page can read without a capture, and how a failed read is
//! reported.
//!
//! `public_state` is the page's only source of truth: it must answer without
//! scanning the disk, and a local state it cannot decrypt must become data
//! (`stateError`) instead of a failed request. Otherwise the page has nothing to
//! show and has to guess, which is how a local read error used to be reported as
//! "connect an account".
use super::engine_test_support::{configure_test_device, run_in_isolated_process, RouterFixture};
use super::*;

fn key_of(state: &AppState) -> Result<(StoredConfig, VaultKey)> {
    let config = load_config(state)?.expect("configured device");
    let key = local_vault_key(state, &config)?.expect("unlocked device");
    Ok((config, key))
}

#[tokio::test]
async fn public_state_never_captures_and_reports_a_failure_as_data() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::state_tests::public_state_never_captures_and_reports_a_failure_as_data",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    // No capture has run in this process yet, and reading the page still works.
    let before = get_state(device.clone()).await?;
    assert_eq!(before["configured"], true);
    assert!(
        before.get("preview").is_none(),
        "the page does not capture to draw itself: {before}"
    );
    assert_eq!(before["accountConnected"], true);
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let after = get_state(device.clone()).await?;
    assert!(
        after.get("preview").is_some(),
        "a sync leaves a capture the page can read: {after}"
    );
    assert!(
        after
            .get("devices")
            .is_some_and(|devices| devices.as_array().is_some_and(|items| items.len() == 1)),
        "the vault reports this device: {after}"
    );
    // A state read that cannot decrypt its pending bundle still answers, and
    // says why, instead of failing the request.
    {
        let (config, _key) = {
            let state = device.lock().await;
            key_of(&state)?
        };
        let mut state = device.lock().await;
        let foreign = VaultKey([7u8; 32]);
        let poisoned = encrypt_object(
            &foreign,
            "local-pending",
            &config.vault_id,
            b"{\"approvals\":[]}",
        )?;
        atomic_write(&local_path(&state, "pending.bin")?, &poisoned)?;
        let value = public_state(&mut state)?;
        assert!(
            value.get("stateError").is_some(),
            "an unreadable local state is reported, not raised: {value}"
        );
        assert_eq!(value["accountConnected"], true);
        assert_eq!(value["configured"], true);
        clear_pending(&state)?;
    }
    Ok(())
}
