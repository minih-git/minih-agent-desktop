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

/// The two capture groups large enough to own a module each.
#[path = "domains_capture_skills.rs"]
mod skills;
#[path = "domains_capture_instructions.rs"]
mod instructions;

use instructions::capture_instructions;
use skills::capture_skills;
pub(crate) use instructions::{
    global_instruction_path_for_sync, remove_instruction_file, write_instruction_file,
};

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
