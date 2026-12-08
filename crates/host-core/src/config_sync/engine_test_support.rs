//! Shared fixtures for the two-device sync tests.
//!
//! Every case drives the real engine against the router fixture: a real vault
//! header, a real encrypted revision, real conditional writes. The global
//! capability roots are repointed per process, so a case cannot read or write
//! the machine's own `~/.agents`.
use super::*;
use crate::config_sync::transport::tests::{fixture, Fixture};

/// Every pending approval the page would show, as (entity key, digest, domain).
pub(crate) fn pending_approvals(value: &Value) -> Vec<(String, String, String)> {
    value
        .get("pendingApprovals")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|item| {
            (
                item.get("id")
                    .and_then(Value::as_str)
                    .expect("approval id")
                    .to_string(),
                item.get("digest")
                    .and_then(Value::as_str)
                    .expect("approval digest")
                    .to_string(),
                item.get("domain")
                    .and_then(Value::as_str)
                    .expect("approval domain")
                    .to_string(),
            )
        })
        .collect()
}

pub(crate) fn skipped_reasons(value: &Value) -> Vec<(String, String)> {
    value
        .get("skippedEntities")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|item| {
            (
                item.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                item.get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            )
        })
        .collect()
}

pub(crate) async fn configure_test_device(
    data_dir: &Path,
    endpoint: &str,
) -> Result<Arc<Mutex<AppState>>> {
    configure_test_device_mode(data_dir, endpoint, "sync", json!({})).await
}

pub(crate) async fn configure_test_device_mode(
    data_dir: &Path,
    endpoint: &str,
    mode: &str,
    extra: Value,
) -> Result<Arc<Mutex<AppState>>> {
    let state = Arc::new(Mutex::new(AppState::open(data_dir)?));
    // Two devices in one process must not share a global instruction file.
    {
        let mut guard = state.lock().await;
        guard.pi_agent_dir = data_dir.join("pi-agent");
    }
    connection::tests::create_router_provider(
        &*state.lock().await,
        &format!("{endpoint}/v1"),
        "fixture-access-key",
    )?;
    let mut input = json!({
        "deviceLabel": "test-device",
        "backupPassword": "portable-backup-password",
        "mode": mode,
        "categories": {
            "application": true,
            "providers": true,
            "credentials": true,
            "mcp": true,
            "skills": true,
            "subagents": true,
            "instructions": true,
        },
        "includeSecrets": true,
        "automaticSync": false,
    });
    if let (Some(object), Some(extra)) = (input.as_object_mut(), extra.as_object()) {
        object.extend(extra.clone());
    }
    configure(state.clone(), input).await?;
    Ok(state)
}

/// A running router fixture, kept alive for the whole case.
pub(crate) struct RouterFixture {
    pub(super) fixture: Fixture,
}

impl RouterFixture {
    pub(super) async fn start() -> Self {
        Self {
            fixture: fixture(false).await,
        }
    }

    pub(crate) fn endpoint(&self) -> &str {
        &self.fixture.endpoint
    }
}

impl Drop for RouterFixture {
    fn drop(&mut self) {
        self.fixture.task.abort();
    }
}

/// Run a test in a child process whose `HOME` and global capability root are a
/// temporary directory, so a case cannot touch the machine's own configuration.
pub(crate) fn run_in_isolated_process(test_name: &str) -> Result<bool> {
    const ISOLATED_PROCESS: &str = "MINIH_AGENT_CONFIG_SYNC_TEST_CHILD";
    if std::env::var(ISOLATED_PROCESS).as_deref() == Ok(test_name) {
        return Ok(false);
    }
    let agents_dir = tempfile::tempdir()?;
    let output = std::process::Command::new(std::env::current_exe()?)
        .args(["--exact", test_name, "--nocapture"])
        .env(ISOLATED_PROCESS, test_name)
        .env(crate::agent_capabilities::AGENTS_DIR_ENV, agents_dir.path())
        .env(
            crate::agent_capabilities::PI_AGENT_DIR_ENV,
            agents_dir.path().join("pi-agent"),
        )
        .env("HOME", agents_dir.path())
        .env("USERPROFILE", agents_dir.path())
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    // The child must have run this very test: a name that no longer matches
    // would otherwise report zero tests and pass here without running anything.
    anyhow::ensure!(
        output.status.success() && stdout.contains("1 passed; 0 failed"),
        "isolated config sync test did not run: {}\n{}",
        stdout,
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(true)
}

/// The remote revision currently published by a device.
pub(crate) async fn published_manifest(device: &Arc<Mutex<AppState>>) -> Result<RevisionManifest> {
    let (config, key) = {
        let state = device.lock().await;
        let config = load_config(&state)?.expect("configured device");
        let key = local_vault_key(&state, &config)?.expect("unlocked device");
        (config, key)
    };
    let account = configured_account(device, &config).await?;
    let transport = account_transport(&account).await?;
    let (head, _) = read_remote_head(&transport, &config, &key)
        .await?
        .expect("remote head");
    read_remote_manifest(&transport, &config, &key, &head.revision_id).await
}

/// App settings as the application itself sees them.
pub(crate) fn app_setting(state: &AppState, key: &str) -> Option<Value> {
    state
        .db
        .get_setting("app")
        .ok()
        .flatten()
        .and_then(|value| value.get(key).cloned())
}

pub(crate) fn entity_of<'a>(
    manifest: &'a RevisionManifest,
    domain: &str,
    prefix: &str,
) -> Option<&'a PortableEntity> {
    manifest.entities.iter().find(|entity| {
        entity.domain == domain
            && (entity.entity_id == prefix || entity.entity_id.starts_with(prefix))
    })
}

/// Approve every pending item on a device.
pub(crate) async fn approve_all(
    device: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
) -> Result<()> {
    let value = get_state(device.clone()).await?;
    for (id, digest, _) in pending_approvals(&value) {
        approve(
            device.clone(),
            json!({"approvalId": id, "digest": digest}),
            tx.clone(),
        )
        .await?;
    }
    Ok(())
}
