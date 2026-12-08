//! Capture: turn this device's global configuration into portable entities.
//!
//! Two rules shape everything here.
//!
//! **A failure belongs to one entity.** Reading one skill package, subagent or
//! instruction file can fail on its own — a linked skill folder, a file this
//! user cannot read, a package over a bound. Such a record is reported in
//! `skippedEntities` and keeps its acknowledged version; it never fails the
//! capture, and its absence is never read as a deletion. Before this rule, one
//! linked skill (`~/.agents/skills/ego-browser` from an installer) failed every
//! domain, and the Settings page could not even read its own state.
//!
//! **A capture can be narrowed to one entity.** Applying a revision has to know
//! whether the user changed one record since it was captured; walking every
//! skill package per entity made apply quadratic in the number of packages, so
//! [`capture_one`] reads exactly the record the merge is about to write.
use super::*;

/// Which entities one capture should produce. `Everything` is the ordinary run;
/// `Only` is the localized read apply performs before it writes one record.
#[derive(Clone, Copy)]
pub(crate) enum CaptureScope<'a> {
    Everything,
    Only(&'a str, &'a str),
}

impl CaptureScope<'_> {
    fn wants(&self, domain: &str, entity_id: &str) -> bool {
        match self {
            Self::Everything => true,
            Self::Only(wanted_domain, wanted_id) => {
                *wanted_domain == domain && *wanted_id == entity_id
            }
        }
    }

    fn wants_domain(&self, domain: &str) -> bool {
        match self {
            Self::Everything => true,
            Self::Only(wanted, _) => *wanted == domain,
        }
    }
}

fn skill_entity_id(record_id: &str) -> String {
    format!(
        "skill:{}",
        stable_id("skill", &format!("global:{record_id}"))
    )
}

fn mcp_entity_id(record_id: &str) -> String {
    format!(
        "mcp:global:{}",
        stable_id("id", &format!("global:{record_id}"))
    )
}

/// Everything a capture reports about one entity it could not read.
#[derive(Default)]
struct Skipped {
    entities: Vec<SkippedEntity>,
    /// Keys the tombstone derivation must treat as untouched.
    keys: BTreeSet<(String, String)>,
}

impl Skipped {
    fn add(&mut self, skipped: SkippedEntity) {
        if let Some(entity_id) = skipped.entity_id.clone() {
            self.keys
                .insert((skipped.domain.clone(), entity_id));
        }
        self.entities.push(skipped);
    }
}

fn capture_application(st: &AppState) -> Result<PortableEntity> {
    let mut settings = st.db.get_setting("app")?.unwrap_or_else(|| json!({}));
    if let Some(object) = settings.as_object_mut() {
        object.retain(|key, _| PORTABLE_APPLICATION_FIELDS.contains(&key.as_str()));
    }
    Ok(entity(
        DOMAIN_APPLICATION,
        "application",
        "Application preferences",
        settings,
        false,
        false,
        false,
        Vec::new(),
    ))
}

fn capture_providers(
    st: &AppState,
    scope: CaptureScope<'_>,
    skipped: &mut Skipped,
) -> Result<Vec<PortableEntity>> {
    let providers = crate::providers::list_providers(&st.db, &st.secrets, true)?;
    let mut result = Vec::new();
    for provider in providers {
        if provider.owner_plugin_id.is_some() {
            continue;
        }
        // The connected Minih Router account row is the backup transport's own
        // identity, not portable configuration. Each device links its own
        // account row; syncing it would duplicate the row and tombstone the
        // receiving device's working account.
        if provider
            .vendor_key
            .eq_ignore_ascii_case(crate::providers::MINIH_ROUTER_VENDOR_KEY)
        {
            continue;
        }
        let entity_id = format!("provider:{}", provider.id);
        if !scope.wants(DOMAIN_PROVIDERS, &entity_id) {
            continue;
        }
        let mut payload = serde_json::to_value(&provider)?;
        strip_keys(
            &mut payload,
            &[
                "hasSecret",
                "hasOauth",
                "enabled",
                "supportsVision",
                "createdAt",
                "updatedAt",
                "ownerPluginId",
            ],
        );
        let has_secret = provider.has_secret;
        result.push(entity(
            DOMAIN_PROVIDERS,
            entity_id,
            provider.name,
            payload,
            has_secret,
            has_secret,
            false,
            Vec::new(),
        ));
    }
    let _ = skipped;
    Ok(result)
}

/// Global MCP servers only. A server a device keeps for one project belongs to
/// that folder and travels through a project archive instead.
fn capture_mcp(
    st: &mut AppState,
    scope: CaptureScope<'_>,
    selection: &CategorySelection,
    include_secrets: bool,
) -> Result<Vec<PortableEntity>> {
    let mut result = Vec::new();
    if !scope.wants_domain(DOMAIN_MCP) {
        return Ok(result);
    }
    for record in st.mcp_servers.list(CapabilityLevel::Global, None)? {
        let mut payload = serde_json::to_value(&record)?;
        strip_keys(
            &mut payload,
            &["path", "projectPath", "createdAt", "updatedAt"],
        );
        let secret_bearing = !record.env.is_empty() || !record.headers.is_empty();
        if !selection.include_secrets(include_secrets) {
            if let Some(object) = payload.as_object_mut() {
                object.remove("env");
                object.remove("headers");
                if !record.env.is_empty() {
                    object.insert(
                        "envKeys".to_string(),
                        Value::Array(record.env.keys().cloned().map(Value::String).collect()),
                    );
                }
                if !record.headers.is_empty() {
                    object.insert(
                        "headerKeys".to_string(),
                        Value::Array(record.headers.keys().cloned().map(Value::String).collect()),
                    );
                }
            }
        }
        // The entity id keeps the global namespace it always had, so an
        // upgraded device acknowledges the same MCP definitions instead of
        // re-approving every one of them.
        let id = mcp_entity_id(&record.id);
        if !scope.wants(DOMAIN_MCP, &id) {
            continue;
        }
        result.push(entity(
            DOMAIN_MCP,
            id,
            record.label,
            payload,
            true,
            secret_bearing,
            false,
            Vec::new(),
        ));
    }
    Ok(result)
}

/// The global skill folders that are symbolic links, keyed by skill id.
///
/// A link is not a package this device can read: the installer that created it
/// owns the contents on every device, and reading through the link would publish
/// another tool's files. The scan reads the skills directory itself, so the link
/// is reported even though the catalog, quite correctly, does not resolve it.
fn linked_skill_roots() -> BTreeMap<String, String> {
    let mut linked = BTreeMap::new();
    let Ok(directory) = crate::agent_capabilities::capability_dir(
        CapabilityLevel::Global,
        None,
        "skills",
    ) else {
        return linked;
    };
    let Ok(entries) = fs::read_dir(&directory) else {
        return linked;
    };
    for entry in entries.flatten() {
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !metadata.file_type().is_symlink() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        linked.insert(name.clone(), name);
    }
    linked
}

/// Global skills only, with their bounded package resources.
///
/// A folder larger than one portable package is a decision, not a failure: the
/// skill is reported with the bound it broke, and `choices` says what the user
/// decided. Only `document` publishes it — as its `SKILL.md` alone, with a
/// `packageSkipped` marker so the receiving device leaves its own resources
/// untouched (ADR 0303 amendment 2). A folder that is a symbolic link is not
/// this device's to publish at all: the installer that owns the link manages it
/// on every device, so it is reported as `symlinkRoot` and nothing about it
/// travels or is deleted.
fn capture_skills(
    st: &mut AppState,
    key: &VaultKey,
    scope: CaptureScope<'_>,
    choices: &BTreeMap<String, String>,
    skipped: &mut Skipped,
) -> Result<(Vec<PortableEntity>, ResourceMap)> {
    let mut result = Vec::new();
    let mut resources = BTreeMap::new();
    if !scope.wants_domain(DOMAIN_SKILLS) {
        return Ok((result, resources));
    }
    let linked = linked_skill_roots();
    // A link is reported once, whether or not the catalog still lists it.
    for (id, name) in &linked {
        skipped.add(
            SkippedEntity::new(DOMAIN_SKILLS, name.clone(), "symlinkRoot")
                .with_entity_id(skill_entity_id(id)),
        );
    }
    for record in st.user_skills.list(CapabilityLevel::Global, None)? {
        let entity_id = skill_entity_id(&record.id);
        if !scope.wants(DOMAIN_SKILLS, &entity_id) {
            continue;
        }
        if linked.contains_key(&record.id) {
            continue;
        }
        let (package_files, overflow) = match st.user_skills.package_files(
            &record.id,
            CapabilityLevel::Global,
            None,
        ) {
            Ok(crate::user_skills::SkillPackageFiles::Complete(files)) => (files, None),
            Ok(crate::user_skills::SkillPackageFiles::OverLimit(overflow)) => {
                let choice = choices.get(&record.id).cloned();
                let reason = overflow.reason.as_str().to_string();
                skipped.add(
                    SkippedEntity::new(DOMAIN_SKILLS, record.name.clone(), &reason)
                        .with_entity_id(entity_id.clone())
                        .with_bound(overflow.actual, overflow.limit)
                        .with_choice(choice.clone()),
                );
                if choice.as_deref() != Some(SKILL_PACKAGE_CHOICE_DOCUMENT) {
                    // Undecided, or the user chose to leave it out: nothing of
                    // this skill travels, not even its document.
                    continue;
                }
                (Vec::new(), Some(overflow))
            }
            Err(error) => {
                // One unreadable package must not fail the whole capture, and
                // must not be republished as its old version either: skipping
                // it keeps whatever the vault already acknowledges.
                let reason = if error.to_string().contains("symbolic link") {
                    "symlinkRoot"
                } else {
                    "invalid"
                };
                skipped.add(
                    SkippedEntity::new(DOMAIN_SKILLS, record.name.clone(), reason)
                        .with_entity_id(entity_id),
                );
                continue;
            }
        };
        let bytes = match st
            .user_skills
            .read(&record.id, Some(CapabilityLevel::Global), None)
        {
            Ok(Some((_, body))) => body.into_bytes(),
            Ok(None) => {
                skipped.add(
                    SkippedEntity::new(DOMAIN_SKILLS, record.name.clone(), "unreadable")
                        .with_entity_id(entity_id),
                );
                continue;
            }
            Err(_) => {
                skipped.add(
                    SkippedEntity::new(DOMAIN_SKILLS, record.name.clone(), "unreadable")
                        .with_entity_id(entity_id),
                );
                continue;
            }
        };
        let resource_id = object_id(key, &bytes);
        resources.entry(resource_id.clone()).or_insert(bytes);
        let mut resource_ids = vec![resource_id.clone()];
        let mut package_descriptors = Vec::with_capacity(package_files.len());
        for (path, bytes) in package_files {
            let package_resource_id = object_id(key, &bytes);
            resources
                .entry(package_resource_id.clone())
                .or_insert(bytes);
            resource_ids.push(package_resource_id.clone());
            package_descriptors.push(json!({
                "path": path,
                "resourceId": package_resource_id,
            }));
        }
        let mut payload = serde_json::to_value(&record)?;
        strip_keys(
            &mut payload,
            &[
                "path",
                "projectPath",
                "workspacePath",
                "sizeBytes",
                "createdAt",
                "updatedAt",
            ],
        );
        if let Some(object) = payload.as_object_mut() {
            object.insert(
                "bodyResourceId".to_string(),
                Value::String(resource_id.clone()),
            );
            if !package_descriptors.is_empty() {
                object.insert(
                    "packageFiles".to_string(),
                    Value::Array(package_descriptors),
                );
            } else if let Some(overflow) = overflow {
                object.insert(
                    "packageSkipped".to_string(),
                    json!({
                        "reason": overflow.reason.as_str(),
                        "actual": overflow.actual,
                        "limit": overflow.limit,
                    }),
                );
            }
        }
        result.push(entity(
            DOMAIN_SKILLS,
            entity_id,
            record.name,
            payload,
            false,
            false,
            false,
            resource_ids,
        ));
    }
    Ok((result, resources))
}

fn capture_subagents(
    st: &mut AppState,
    key: &VaultKey,
    scope: CaptureScope<'_>,
    skipped: &mut Skipped,
) -> Result<(Vec<PortableEntity>, ResourceMap)> {
    let mut result = Vec::new();
    let mut resources = BTreeMap::new();
    if !scope.wants_domain(DOMAIN_SUBAGENTS) {
        return Ok((result, resources));
    }
    for record in st.user_subagents.list()? {
        let entity_id = format!("subagent:{}", record.id);
        if !scope.wants(DOMAIN_SUBAGENTS, &entity_id) {
            continue;
        }
        let bytes = match st.user_subagents.read(&record.id) {
            Ok(Some((_, body))) => body.into_bytes(),
            Ok(None) => {
                skipped.add(
                    SkippedEntity::new(DOMAIN_SUBAGENTS, record.name.clone(), "unreadable")
                        .with_entity_id(entity_id),
                );
                continue;
            }
            Err(_) => {
                skipped.add(
                    SkippedEntity::new(DOMAIN_SUBAGENTS, record.name.clone(), "unreadable")
                        .with_entity_id(entity_id),
                );
                continue;
            }
        };
        let resource_id = object_id(key, &bytes);
        resources.entry(resource_id.clone()).or_insert(bytes);
        let mut payload = serde_json::to_value(&record)?;
        strip_keys(
            &mut payload,
            &["path", "sizeBytes", "createdAt", "updatedAt"],
        );
        if let Some(object) = payload.as_object_mut() {
            object.insert(
                "bodyResourceId".to_string(),
                Value::String(resource_id.clone()),
            );
        }
        result.push(entity(
            DOMAIN_SUBAGENTS,
            entity_id,
            record.name,
            payload,
            false,
            false,
            false,
            vec![resource_id],
        ));
    }
    Ok((result, resources))
}

/// The one instruction file that belongs to the user rather than to a folder.
/// A linked file is reported, not silently ignored: an ignored file looks
/// exactly like a deleted one, and a deletion would propagate.
fn capture_instructions(
    st: &AppState,
    scope: CaptureScope<'_>,
    skipped: &mut Skipped,
) -> Result<Vec<PortableEntity>> {
    let mut result = Vec::new();
    if !scope.wants(DOMAIN_INSTRUCTIONS, "instructions:global") {
        return Ok(result);
    }
    let Some(path) = global_instruction_path(st) else {
        return Ok(result);
    };
    match read_instruction_file(&path) {
        Ok(Some(content)) => result.push(entity(
            DOMAIN_INSTRUCTIONS,
            "instructions:global",
            "Global instructions",
            json!({
                "scope": "global",
                "content": content,
            }),
            false,
            true,
            false,
            Vec::new(),
        )),
        Ok(None) => {}
        Err(error) => {
            let reason = if error.to_string().contains("symbolic link") {
                "symlinkRoot"
            } else {
                "unreadable"
            };
            skipped.add(
                SkippedEntity::new(DOMAIN_INSTRUCTIONS, "Global instructions", reason)
                    .with_entity_id("instructions:global"),
            );
        }
    }
    Ok(result)
}

fn global_instruction_path(st: &AppState) -> Option<PathBuf> {
    Some(st.pi_agent_dir.join("AGENTS.md"))
}

/// The global instruction file, or `None` when it is absent, empty or a link.
fn read_instruction_file(path: &Path) -> Result<Option<String>> {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return Ok(None);
    };
    if metadata.file_type().is_symlink() {
        bail!("CONFIG_SYNC_INVALID: instruction file is a symbolic link");
    }
    if !metadata.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(path)?;
    let content = String::from_utf8(bytes)
        .map_err(|_| anyhow::anyhow!("CONFIG_SYNC_INVALID: instruction file is not UTF-8"))?;
    if content.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(content))
}

pub(crate) fn global_instruction_path_for_sync(st: &AppState) -> Result<PathBuf> {
    global_instruction_path(st)
        .ok_or_else(|| anyhow::anyhow!("CONFIG_SYNC_INVALID: home directory is unavailable"))
}

pub(crate) fn write_instruction_file(path: &Path, content: &str) -> Result<()> {
    if fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(anyhow::anyhow!(
            "CONFIG_SYNC_INVALID: instruction file is a symbolic link"
        ));
    }
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("CONFIG_SYNC_INVALID: instruction path has no parent"))?;
    fs::create_dir_all(parent)?;
    let filename = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| anyhow::anyhow!("CONFIG_SYNC_INVALID: instruction path is invalid"))?;
    let temporary = parent.join(format!(".{filename}.{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, content.as_bytes())?;
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        anyhow::anyhow!("CONFIG_SYNC_IO: replace instruction file: {error}")
    })?;
    Ok(())
}

pub(crate) fn remove_instruction_file(path: &Path) -> Result<()> {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if metadata.file_type().is_symlink() {
        return Err(anyhow::anyhow!(
            "CONFIG_SYNC_INVALID: instruction file is a symbolic link"
        ));
    }
    if metadata.is_file() {
        fs::remove_file(path)?;
    }
    Ok(())
}

/// Automations that are not bound to a folder.
fn capture_automation(
    st: &mut AppState,
    scope: CaptureScope<'_>,
) -> Result<Vec<PortableEntity>> {
    let mut result = Vec::new();
    if !scope.wants_domain(DOMAIN_AUTOMATION) {
        return Ok(result);
    }
    for task in crate::scheduled::list_tasks(&st.db)? {
        if task.workspace_path.is_some() {
            continue;
        }
        let entity_id = format!("automation:{}", task.id);
        if !scope.wants(DOMAIN_AUTOMATION, &entity_id) {
            continue;
        }
        let mut payload = serde_json::to_value(&task)?;
        strip_keys(
            &mut payload,
            &[
                "createdAt",
                "updatedAt",
                "lastRunAt",
                "nextRunAt",
                "workspacePath",
                "enabled",
            ],
        );
        result.push(entity(
            DOMAIN_AUTOMATION,
            entity_id,
            task.title,
            payload,
            false,
            true,
            false,
            Vec::new(),
        ));
    }
    Ok(result)
}

fn portable_plugin_payload(payload: &Value, fallback_id: &str) -> Value {
    let mut portable = serde_json::Map::new();
    if let Some(source) = payload.as_object() {
        for key in [
            "id",
            "name",
            "version",
            "source",
            "description",
            "author",
            "marketplace",
            "autoUpdate",
        ] {
            if let Some(value) = source.get(key) {
                portable.insert(key.to_string(), value.clone());
            }
        }
    }
    portable
        .entry("id".to_string())
        .or_insert_with(|| Value::String(fallback_id.to_string()));
    Value::Object(portable)
}

fn capture_plugins(
    st: &AppState,
    scope: CaptureScope<'_>,
    plugin_intents: &BTreeMap<String, Value>,
) -> Result<Vec<PortableEntity>> {
    let mut result = Vec::new();
    if !scope.wants_domain(DOMAIN_PLUGINS) {
        return Ok(result);
    }
    let mut seen = BTreeMap::new();
    for plugin in st.plugins.list() {
        if plugin.bundled {
            continue;
        }
        let entity_id = format!("plugin:{}", plugin.id);
        seen.insert(plugin.id.clone(), ());
        if !scope.wants(DOMAIN_PLUGINS, &entity_id) {
            continue;
        }
        let mut payload = serde_json::to_value(&plugin)?;
        if let Some(object) = payload.as_object_mut() {
            object.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "id" | "name"
                        | "version"
                        | "source"
                        | "description"
                        | "author"
                        | "marketplace"
                        | "autoUpdate"
                )
            });
        }
        result.push(entity(
            DOMAIN_PLUGINS,
            entity_id,
            plugin.name,
            payload,
            false,
            false,
            false,
            Vec::new(),
        ));
    }
    for (plugin_id, payload) in plugin_intents {
        if seen.contains_key(plugin_id) {
            continue;
        }
        let entity_id = format!("plugin:{plugin_id}");
        if !scope.wants(DOMAIN_PLUGINS, &entity_id) {
            continue;
        }
        let label = payload
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(plugin_id)
            .to_string();
        result.push(entity(
            DOMAIN_PLUGINS,
            entity_id,
            label,
            portable_plugin_payload(payload, plugin_id),
            false,
            false,
            false,
            Vec::new(),
        ));
    }
    Ok(result)
}

/// Eight inputs because a capture is one pass over every domain, all of which
/// share the same configuration; bundling them would hide that.
#[allow(clippy::too_many_arguments)]
fn capture_with_scope(
    st: &mut AppState,
    key: &VaultKey,
    scope: CaptureScope<'_>,
    selection: &CategorySelection,
    include_secrets: bool,
    plugin_intents: &BTreeMap<String, Value>,
    skill_choices: &BTreeMap<String, String>,
) -> Result<LocalSnapshot> {
    let mut snapshot = LocalSnapshot {
        manifest: RevisionManifest {
            format: "minih-agent-config-revision".to_string(),
            version: 2,
            revision_id: Uuid::new_v4().to_string(),
            parents: Vec::new(),
            created_at: chrono::Utc::now().to_rfc3339(),
            entities: Vec::new(),
            resource_ids: Vec::new(),
        },
        resources: BTreeMap::new(),
        skipped_packages: Vec::new(),
        skipped_entities: Vec::new(),
    };
    let mut skipped = Skipped::default();
    if selection.is_selected(DOMAIN_APPLICATION) && scope.wants(DOMAIN_APPLICATION, "application")
    {
        snapshot.manifest.entities.push(capture_application(st)?);
    }
    if selection.is_selected(DOMAIN_PROVIDERS) {
        for mut provider in capture_providers(st, scope, &mut skipped)? {
            if selection.include_secrets(include_secrets) {
                let id = provider
                    .entity_id
                    .strip_prefix("provider:")
                    .unwrap_or_default();
                if let Some(secret) = st
                    .secrets
                    .get(&crate::providers::secret_ref_for_provider(id))?
                {
                    if let Some(object) = provider.payload.as_object_mut() {
                        object.insert("portableApiKey".into(), Value::String(secret));
                    }
                    refresh_digest(&mut provider);
                }
            }
            snapshot.manifest.entities.push(provider);
        }
    }
    if selection.is_selected(DOMAIN_MCP) {
        snapshot
            .manifest
            .entities
            .extend(capture_mcp(st, scope, selection, include_secrets)?);
    }
    if selection.is_selected(DOMAIN_SKILLS) {
        let (entities, resources) =
            capture_skills(st, key, scope, skill_choices, &mut skipped)?;
        snapshot.manifest.entities.extend(entities);
        snapshot.resources.extend(resources);
    }
    if selection.is_selected(DOMAIN_SUBAGENTS) {
        let (entities, resources) = capture_subagents(st, key, scope, &mut skipped)?;
        snapshot.manifest.entities.extend(entities);
        snapshot.resources.extend(resources);
    }
    if selection.is_selected(DOMAIN_INSTRUCTIONS) {
        snapshot
            .manifest
            .entities
            .extend(capture_instructions(st, scope, &mut skipped)?);
    }
    if selection.is_selected(DOMAIN_PLUGINS) {
        snapshot
            .manifest
            .entities
            .extend(capture_plugins(st, scope, plugin_intents)?);
    }
    if selection.is_selected(DOMAIN_PLUGIN_SETTINGS) {
        match crate::config_sync::plugin_settings::capture(st) {
            Ok(entities) => snapshot.manifest.entities.extend(
                entities
                    .into_iter()
                    .filter(|entity| scope.wants(DOMAIN_PLUGIN_SETTINGS, &entity.entity_id)),
            ),
            Err(error) => {
                // One plugin's saved settings are not the capture's business to
                // fail: the vault keeps whatever it already holds for it.
                skipped.add(
                    SkippedEntity::new(DOMAIN_PLUGIN_SETTINGS, "Plugin settings", "invalid")
                        .with_entity_id(format!(
                            "plugin-settings:{}",
                            error.to_string().chars().take(64).collect::<String>()
                        )),
                );
            }
        }
    }
    if selection.is_selected(DOMAIN_AUTOMATION) {
        snapshot
            .manifest
            .entities
            .extend(capture_automation(st, scope)?);
    }
    if selection.is_selected(DOMAIN_LEARNED_MEMORY) && scope.wants_domain(DOMAIN_LEARNED_MEMORY) {
        snapshot.manifest.entities.extend(
            crate::config_sync::learned_memory::capture_learned_memory(st)?
                .into_iter()
                .filter(|entity| scope.wants(DOMAIN_LEARNED_MEMORY, &entity.entity_id)),
        );
    }
    snapshot.manifest.entities.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
    snapshot.manifest.resource_ids = snapshot.resources.keys().cloned().collect();
    snapshot.skipped_packages = skipped
        .entities
        .iter()
        .filter(|entity| entity.domain == DOMAIN_SKILLS && entity.limit.is_some())
        .map(|entity| SkippedSkillPackage {
            id: entity
                .entity_id
                .as_deref()
                .unwrap_or_default()
                .to_string(),
            name: entity.name.clone(),
            reason: entity.reason.clone(),
            actual: entity.actual.unwrap_or_default(),
            limit: entity.limit.unwrap_or_default(),
            choice: entity.choice.clone(),
        })
        .collect();
    snapshot.skipped_entities = skipped.entities;
    Ok(snapshot)
}

/// Every key this capture could not read, for the tombstone derivation.
pub(crate) fn skipped_keys(snapshot: &LocalSnapshot) -> BTreeSet<(String, String)> {
    snapshot
        .skipped_entities
        .iter()
        .filter_map(|entity| {
            entity
                .entity_id
                .clone()
                .map(|entity_id| (entity.domain.clone(), entity_id))
        })
        .collect()
}

pub(crate) fn capture(
    st: &mut AppState,
    key: &VaultKey,
    selection: &CategorySelection,
    include_secrets: bool,
    plugin_intents: &BTreeMap<String, Value>,
    skill_choices: &BTreeMap<String, String>,
) -> Result<LocalSnapshot> {
    capture_with_scope(
        st,
        key,
        CaptureScope::Everything,
        selection,
        include_secrets,
        plugin_intents,
        skill_choices,
    )
}

/// Read exactly one record, the way apply checks it has not been edited since
/// the capture it merges.
///
/// `None` means this device no longer holds the record at all, which apply
/// treats as a concurrent local deletion rather than as an unchanged value.
#[allow(clippy::too_many_arguments)]
pub(crate) fn capture_one(
    st: &mut AppState,
    key: &VaultKey,
    selection: &CategorySelection,
    include_secrets: bool,
    plugin_intents: &BTreeMap<String, Value>,
    skill_choices: &BTreeMap<String, String>,
    domain: &str,
    entity_id: &str,
) -> Result<Option<PortableEntity>> {
    let snapshot = capture_with_scope(
        st,
        key,
        CaptureScope::Only(domain, entity_id),
        selection,
        include_secrets,
        plugin_intents,
        skill_choices,
    )?;
    if snapshot
        .skipped_entities
        .iter()
        .any(|entity| entity.entity_id.as_deref() == Some(entity_id))
    {
        // A record this device could not read is reported as absent: apply
        // leaves it alone instead of overwriting a state it cannot see.
        return Ok(None);
    }
    Ok(snapshot
        .manifest
        .entities
        .into_iter()
        .find(|entity| entity.domain == domain && entity.entity_id == entity_id))
}
