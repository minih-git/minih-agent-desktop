//! Writing a merged revision to this device.
//!
//! Two properties matter, and both were missing before this module's v2 shape.
//!
//! **One entity at a time, in dependency order.** Providers before the
//! application preferences that name them, plugins' settings only when the
//! plugin is installed, and a missing dependency defers that single entity
//! instead of failing the revision.
//!
//! **A per-entity concurrency check that costs one read.** Before writing an
//! entity, this device asks whether *that record* still looks the way the
//! capture said. The earlier code took a whole capture per entity — walking and
//! hashing every skill package once per entity — which made one sync quadratic
//! in the number of packages as well as wrong about what it was checking.
use super::baseline::{self, Baseline};
use super::domains::capture_one;
use super::merge_v2;
use crate::providers::{ProviderCreateInput, ProviderUpdateInput};
use rusqlite::OptionalExtension;
use super::*;

pub(crate) fn mapped_project_paths(
    config: &StoredConfig,
    payload: &Value,
) -> Result<Option<Vec<String>>> {
    let logical_ids = [
        payload.get("projectGroupLogicalId"),
        payload.get("projectLogicalId"),
        payload.get("workspaceProjectLogicalId"),
        payload.get("logicalId"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .collect::<Vec<_>>();
    if logical_ids.is_empty() {
        return Ok(None);
    }
    let paths = logical_ids
        .iter()
        .find_map(|logical_id| config.project_group_mappings.get(*logical_id).cloned())
        .or_else(|| {
            logical_ids.iter().find_map(|logical_id| {
                config
                    .project_mappings
                    .get(*logical_id)
                    .map(|path| vec![path.clone()])
            })
        })
        .ok_or_else(|| anyhow!("CONFIG_SYNC_MAPPING_REQUIRED: project folder is not mapped"))?;
    if paths.is_empty() {
        bail!("CONFIG_SYNC_MAPPING_REQUIRED: project folder is not mapped");
    }
    for path in &paths {
        if !Path::new(path).is_dir() {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: mapped project folder is unavailable");
        }
    }
    Ok(Some(paths))
}

fn mapped_project_path(config: &StoredConfig, payload: &Value) -> Result<Option<String>> {
    let Some(paths) = mapped_project_paths(config, payload)? else {
        return Ok(None);
    };
    let position = payload
        .get("projectRootPosition")
        .and_then(Value::as_u64)
        .map(|value| value as usize);
    if let Some(position) = position {
        if let Some(path) = paths.get(position) {
            return Ok(Some(path.clone()));
        }
        bail!("CONFIG_SYNC_MAPPING_REQUIRED: project root mapping is incomplete");
    }
    Ok(paths.into_iter().next())
}

fn required_resource(
    resources: &BTreeMap<String, Vec<u8>>,
    entity: &PortableEntity,
) -> Result<String> {
    let id = entity
        .resource_ids
        .first()
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: portable entity has no resource"))?;
    let bytes = resources
        .get(id)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_REMOTE: portable resource is missing"))?;
    String::from_utf8(bytes.clone()).context("portable resource is not UTF-8")
}

fn require_provider_reference(st: &AppState, value: &Value, context: &str) -> Result<()> {
    let Some(provider_id) = value.get("providerId").and_then(Value::as_str) else {
        return Ok(());
    };
    if providers::get_provider(&st.db, &st.secrets, provider_id)?.is_none() {
        bail!("CONFIG_SYNC_DEPENDENCY: {context} references missing provider {provider_id}");
    }
    Ok(())
}

pub(crate) fn validate_application_references(st: &AppState, payload: &Value) -> Result<()> {
    for provider_key in ["defaultProviderId", "promptEnhancementProviderId"] {
        let Some(provider_id) = payload.get(provider_key).and_then(Value::as_str) else {
            continue;
        };
        if providers::get_provider(&st.db, &st.secrets, provider_id)?.is_none() {
            bail!(
                "CONFIG_SYNC_DEPENDENCY: {provider_key} references missing provider {provider_id}"
            );
        }
    }
    if let Some(binding) = payload.get("imageGeneration") {
        require_provider_reference(st, binding, "imageGeneration")?;
    }
    if let Some(bindings) = payload
        .get("imageGenerationModels")
        .and_then(Value::as_array)
    {
        for binding in bindings {
            require_provider_reference(st, binding, "imageGenerationModels")?;
        }
    }
    if let Some(speech) = payload.get("speech").and_then(Value::as_object) {
        for (role, binding) in speech {
            require_provider_reference(st, binding, &format!("speech.{role}"))?;
        }
    }
    Ok(())
}

pub(crate) fn apply_entity(
    st: &mut AppState,
    config: &mut StoredConfig,
    resources: &BTreeMap<String, Vec<u8>>,
    entity: &PortableEntity,
) -> Result<()> {
    if entity.domain == domains::DOMAIN_APPLICATION {
        validate_application_references(st, &entity.payload)?;
        let mut current = st.db.get_setting("app")?.unwrap_or_else(|| json!({}));
        if let (Some(current), Some(incoming)) =
            (current.as_object_mut(), entity.payload.as_object())
        {
            for field in domains::PORTABLE_APPLICATION_FIELDS {
                if !incoming.contains_key(*field) {
                    current.remove(*field);
                }
            }
            current.extend(
                incoming
                    .iter()
                    .filter(|(name, _)| {
                        domains::PORTABLE_APPLICATION_FIELDS.contains(&name.as_str())
                    })
                    .map(|(name, value)| (name.clone(), value.clone())),
            );
        }
        return st.db.set_setting("app", &current);
    }
    if entity.domain == domains::DOMAIN_PROVIDERS {
        let provider_id = entity
            .payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entity.entity_id.strip_prefix("provider:"))
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: provider entity id is invalid"))?;
        if entity.deleted {
            let _ = providers::delete_provider(&st.db, &st.secrets, provider_id)?;
            return Ok(());
        }
        let mut payload = entity.payload.clone();
        let secret_value = config
            .include_secrets
            .then(|| {
                payload
                    .get("portableApiKey")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .flatten();
        if let Some(object) = payload.as_object_mut() {
            object.remove("portableApiKey");
            object.remove("secretValue");
            object.insert("id".into(), Value::String(provider_id.into()));
            if let Some(secret) = secret_value.as_ref() {
                object.insert("secretValue".into(), Value::String(secret.clone()));
            }
        }
        // A bundle from a peer on an older build, or a backup taken before the
        // header rule was tightened, can carry a value this build refuses. That
        // is dropped here — the rule `config_headers` already applies when
        // reading a store — so one stale row cannot fail the whole revision,
        // which is what the strict write the editor goes through would do.
        providers::retain_storable_headers(&mut payload);
        let exists = st
            .db
            .conn()
            .query_row(
                "SELECT 1 FROM providers WHERE id = ?1",
                rusqlite::params![provider_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        let missing_portable_secret = entity.secret_bearing && secret_value.is_none();
        if exists {
            let input: ProviderUpdateInput = serde_json::from_value(payload)?;
            providers::update_provider(&st.db, &st.secrets, input)?;
        } else {
            let input: ProviderCreateInput = serde_json::from_value(payload)?;
            providers::create_provider_with_id(&st.db, &st.secrets, provider_id, input)?;
            if missing_portable_secret {
                st.db.conn().execute(
                    "UPDATE providers SET enabled = 0 WHERE id = ?1",
                    rusqlite::params![provider_id],
                )?;
            }
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_MCP {
        let mut payload = entity.payload.clone();
        if !config.include_secrets {
            if let Some(object) = payload.as_object_mut() {
                object.remove("env");
                object.remove("headers");
            }
        }
        if let Some(path) = mapped_project_path(config, &payload)? {
            if let Some(object) = payload.as_object_mut() {
                object.remove("projectLogicalId");
                object.insert("projectPath".into(), Value::String(path));
                object.insert("level".into(), Value::String("project".into()));
            }
        }
        let input: McpServerInput = serde_json::from_value(payload)?;
        let mut input = input;
        if entity.secret_bearing && input.env.is_none() && input.headers.is_none() {
            // A credential-excluded MCP record is retained as an explicit,
            // disabled definition. Approval alone must not claim it is ready
            // to send requests without the device-local secret values.
            input.enabled = Some(false);
        }
        if entity.deleted {
            let level = input
                .level
                .as_deref()
                .and_then(|value| CapabilityLevel::parse(Some(value)).ok());
            let _ = st
                .mcp_servers
                .remove(&input.id, level, input.project_path.as_deref())?;
        } else {
            st.mcp_servers.upsert(input)?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_SKILLS {
        if !entity.deleted && linked_skill_root(st, entity)? {
            // The package root on this device is a symbolic link owned by an
            // installer. Writing the skill would follow the link into that
            // installer's own file, so this device reports the record as skipped
            // instead of writing through it.
            bail!("CONFIG_SYNC_SKIPPED_SYMLINK: skill package root is a symbolic link");
        }
        let mut input: crate::user_skills::UserSkillInput =
            serde_json::from_value(entity.payload.clone())?;
        if let Some(path) = mapped_project_path(config, &entity.payload)? {
            input.project_path = Some(path);
            input.level = Some("project".into());
        }
        if !entity.deleted {
            input.body = Some(required_resource(resources, entity)?);
        }
        let package_files =
            entity
                .payload
                .get("packageFiles")
                .and_then(Value::as_array)
                .filter(|_| !entity.deleted)
                .map(|descriptors| {
                    descriptors
                        .iter()
                        .map(|descriptor| {
                            let path = descriptor.get("path").and_then(Value::as_str).ok_or_else(
                                || anyhow!("CONFIG_SYNC_INVALID: skill package path is missing"),
                            )?;
                            let resource_id = descriptor
                                .get("resourceId")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    anyhow!(
                                        "CONFIG_SYNC_INVALID: skill package resource is missing"
                                    )
                                })?;
                            let bytes =
                                resources.get(resource_id).cloned().ok_or_else(|| {
                                    anyhow!("CONFIG_SYNC_REMOTE: skill package resource is missing")
                                })?;
                            Ok((path.to_string(), bytes))
                        })
                        .collect::<Result<Vec<_>>>()
                })
                .transpose()?
                .unwrap_or_default();
        if !package_files.is_empty() {
            input.shape = Some("dir".into());
        }
        let id = input.id.clone().unwrap_or_default();
        let package_project_path = input.project_path.clone();
        let level = input
            .level
            .as_deref()
            .and_then(|value| CapabilityLevel::parse(Some(value)).ok());
        // Two ways a skill's package legitimately stays untouched here: the
        // captured payload says its resources did not travel at all, or this
        // device's own copy is larger than one package. Writing the document
        // while leaving those resources alone keeps a copy that fits elsewhere
        // from being reduced to its document (ADR 0303 amendment 2).
        let expected_package_files =
            if entity.deleted || entity.payload.get("packageSkipped").is_some() {
                None
            } else {
                match st.user_skills.package_files(
                    &id,
                    level.unwrap_or(CapabilityLevel::Global),
                    package_project_path.as_deref(),
                )? {
                    crate::user_skills::SkillPackageFiles::Complete(files) => Some(files),
                    crate::user_skills::SkillPackageFiles::OverLimit(_) => None,
                }
            };
        if entity.deleted {
            if !id.is_empty() {
                st.user_skills
                    .remove(&id, level, input.project_path.as_deref())?;
            }
        } else if st.user_skills.update(&id, input.clone())?.is_none() {
            st.user_skills.create(input)?;
        }
        if let Some(expected_package_files) = expected_package_files {
            st.user_skills.replace_package_files(
                &id,
                level.unwrap_or(CapabilityLevel::Global),
                package_project_path.as_deref(),
                &expected_package_files,
                &package_files,
            )?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_SUBAGENTS {
        let mut input: crate::user_subagents::UserSubagentInput =
            serde_json::from_value(entity.payload.clone())?;
        if !entity.deleted {
            input.body = Some(required_resource(resources, entity)?);
        }
        let id = input.id.clone().unwrap_or_default();
        if entity.deleted {
            st.user_subagents.remove(&id)?;
        } else if st.user_subagents.update(&id, input.clone())?.is_none() {
            st.user_subagents.create(input)?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_MEMORY {
        let Some(paths) = mapped_project_paths(config, &entity.payload)? else {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: project memory needs a local folder");
        };
        let group_logical_id = entity
            .payload
            .get("projectGroupLogicalId")
            .and_then(Value::as_str);
        let is_group_memory =
            group_logical_id.is_some() && entity.payload.get("projectRootPosition").is_none();
        if is_group_memory {
            let group = st.db.stored_project_group_for_path(&paths[0])?;
            let group_id = if let Some(group) = group {
                group.id
            } else if entity.deleted {
                if let Some(group) = st.db.project_group_for_path(&paths[0])? {
                    st.db.delete_project_memory(&group.primary_path)?;
                }
                return Ok(());
            } else {
                let name = entity
                    .payload
                    .get("projectGroupName")
                    .and_then(Value::as_str)
                    .unwrap_or("Imported project")
                    .to_string();
                st.db.create_project_group(&name, &paths)?.id
            };
            if entity.deleted {
                st.db.set_project_group_memory(&group_id, &json!([]))?;
            } else if let Some(memory) = entity.payload.get("memory") {
                if let Some(entries) = memory.get("entries") {
                    st.db.set_project_group_memory(&group_id, entries)?;
                } else {
                    let content = memory
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let entries = json!([{
                        "id": "imported-content",
                        "title": "Imported memory",
                        "content": content,
                    }]);
                    st.db.set_project_group_memory(&group_id, &entries)?;
                }
            }
            return Ok(());
        }
        let Some(path) = mapped_project_path(config, &entity.payload)? else {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: project memory needs a local folder");
        };
        if entity.deleted {
            st.db.delete_project_memory(&path)?;
        } else if let Some(memory) = entity.payload.get("memory") {
            if let Some(entries) = memory.get("entries") {
                st.db.set_project_memory_entries(&path, entries)?;
            } else {
                st.db.set_project_memory(
                    &path,
                    memory
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                )?;
            }
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_LEARNED_MEMORY {
        // A separate domain on purpose: a released build only applies domains it
        // knows, so learned memory reaches a new device without an older one
        // mistaking it for pinned project memory.
        return crate::config_sync::learned_memory::apply_learned_memory(st, config, entity);
    }
    if entity.domain == domains::DOMAIN_AUTOMATION {
        let mut payload = entity.payload.clone();
        if let Some(path) = mapped_project_path(config, &payload)? {
            if let Some(object) = payload.as_object_mut() {
                object.remove("workspaceProjectLogicalId");
                object.insert("workspacePath".into(), Value::String(path));
            }
        }
        let id = payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entity.entity_id.strip_prefix("automation:"))
            .unwrap_or(&entity.entity_id);
        if entity.deleted {
            let _ = crate::scheduled::delete_task(&st.db, id)?;
        } else if crate::scheduled::get_task(&st.db, id)?.is_some() {
            let _ = crate::scheduled::update_task(&st.db, &payload)?;
        } else {
            // Execution ownership is device-local. A new device must not
            // start a scheduled task merely because its definition was
            // approved for import.
            if let Some(object) = payload.as_object_mut() {
                object.insert("enabled".into(), Value::Bool(false));
            }
            let _ = crate::scheduled::import_tasks(&st.db, std::slice::from_ref(&payload))?;
        }
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_INSTRUCTIONS {
        if let Some(scope) = entity.payload.get("scope").and_then(Value::as_str) {
            if scope == "global" {
                let path = domains::global_instruction_path_for_sync(st)?;
                if entity.deleted {
                    domains::remove_instruction_file(&path)?;
                } else {
                    let content = entity
                        .payload
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            anyhow!("CONFIG_SYNC_INVALID: global instructions are missing")
                        })?;
                    domains::write_instruction_file(&path, content)
                        .map_err(|error| {
                            if error.to_string().contains("symbolic link") {
                                anyhow!(
                                    "CONFIG_SYNC_SKIPPED_SYMLINK: instruction file is a symbolic link"
                                )
                            } else {
                                error
                            }
                        })?;
                }
                return Ok(());
            }
            if scope == "project" {
                let Some(path) = mapped_project_path(config, &entity.payload)? else {
                    bail!("CONFIG_SYNC_MAPPING_REQUIRED: project instructions need a local folder");
                };
                let instruction_path = Path::new(&path).join("AGENTS.md");
                if entity.deleted {
                    domains::remove_instruction_file(&instruction_path)?;
                } else {
                    let content = entity
                        .payload
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            anyhow!("CONFIG_SYNC_INVALID: project instructions are missing")
                        })?;
                    domains::write_instruction_file(&instruction_path, content)?;
                }
                return Ok(());
            }
            bail!("CONFIG_SYNC_INVALID: unsupported instruction scope");
        }
        let paths = mapped_project_paths(config, &entity.payload)?;
        let group_id = if let Some(paths) = paths {
            if let Some(group) = st.db.project_group_for_path(&paths[0])? {
                group.id
            } else {
                let name = entity
                    .payload
                    .get("projectGroupName")
                    .and_then(Value::as_str)
                    .unwrap_or("Imported project")
                    .to_string();
                st.db.create_project_group(&name, &paths)?.id
            }
        } else {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: project instructions need a group")
        };
        st.db.set_project_group_instructions(
            &group_id,
            if entity.deleted {
                ""
            } else {
                entity
                    .payload
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            },
        )?;
        return Ok(());
    }
    if entity.domain == domains::DOMAIN_PLUGIN_SETTINGS {
        return crate::config_sync::plugin_settings::apply(st, entity);
    }
    if entity.domain == domains::DOMAIN_PLUGINS {
        let plugin_id = entity
            .payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| entity.entity_id.strip_prefix("plugin:"))
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: plugin entity id is invalid"))?;
        if entity.deleted {
            config.plugin_intents.remove(plugin_id);
        } else {
            // Installation and activation remain explicit user actions. The
            // portable intent is retained locally, but no plugin bytes or
            // permissions are pulled from the backup remote.
            config
                .plugin_intents
                .insert(plugin_id.to_string(), entity.payload.clone());
        }
        return Ok(());
    }
    bail!(
        "CONFIG_SYNC_UNSUPPORTED: unsupported portable domain {}",
        entity.domain
    )
}

fn apply_priority(domain: &str) -> u8 {
    match domain {
        // Providers are prerequisites for application-level model bindings, and
        // a plugin must exist before its saved settings can be written.
        domains::DOMAIN_PROVIDERS => 10,
        domains::DOMAIN_PLUGINS => 20,
        domains::DOMAIN_PLUGIN_SETTINGS => 25,
        domains::DOMAIN_INSTRUCTIONS => 30,
        domains::DOMAIN_MCP
        | domains::DOMAIN_SKILLS
        | domains::DOMAIN_SUBAGENTS
        | domains::DOMAIN_AUTOMATION
        | domains::DOMAIN_LEARNED_MEMORY
        | domains::DOMAIN_MEMORY => 40,
        domains::DOMAIN_APPLICATION => 90,
        _ => 60,
    }
}

/// Defer one entity without failing the revision: a missing provider, a plugin
/// that is not installed yet, or a project folder that has no mapping.
fn deferred_reason(error: &anyhow::Error) -> Option<&'static str> {
    let message = error.to_string();
    if message.starts_with("CONFIG_SYNC_DEPENDENCY") {
        Some("dependency")
    } else if message.starts_with("CONFIG_SYNC_MAPPING_REQUIRED") {
        Some("mapping")
    } else {
        None
    }
}

/// What one apply did.
pub(crate) struct ApplyOutcome {
    /// Entities this device now matches the merged revision on.
    pub applied: BTreeSet<(String, String)>,
    /// Entities left as they were, with the reason the user or a dependency
    /// left them alone.
    pub held: Vec<PendingApproval>,
    /// Entities this device refuses to write because the local target is not
    /// its own file (a linked skill package or instruction file).
    pub skipped: Vec<domains::SkippedEntity>,
}

/// Whether a refusal is "this is not my file to write".
fn is_link_skip(error: &anyhow::Error) -> bool {
    error
        .to_string()
        .starts_with("CONFIG_SYNC_SKIPPED_SYMLINK")
}

/// Whether the local skill package root this entity names is a symbolic link.
///
/// The check reads the record the entity would write to, by the id the payload
/// carries, so it covers both `update` and `create` on a device that already has
/// a linked folder for the same skill.
fn linked_skill_root(st: &mut AppState, entity: &PortableEntity) -> Result<bool> {
    let Some(id) = entity.payload.get("id").and_then(Value::as_str) else {
        return Ok(false);
    };
    let level = entity
        .payload
        .get("level")
        .and_then(Value::as_str)
        .and_then(|value| CapabilityLevel::parse(Some(value)).ok())
        .unwrap_or(CapabilityLevel::Global);
    let project_path = entity.payload.get("projectPath").and_then(Value::as_str);
    let Some(record) = st
        .user_skills
        .list(level, project_path)?
        .into_iter()
        .find(|record| record.id == id)
    else {
        return Ok(false);
    };
    let path = Path::new(&record.path);
    let Some(root) = path.parent() else {
        return Ok(false);
    };
    Ok(fs::symlink_metadata(root)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false))
}

/// Whether this device still looks the way the merge assumed.
///
/// `None` from `capture_one` means the record is gone, which counts as an edit:
/// a local deletion must never be undone by applying a stale revision.
fn unchanged_since_capture(
    st: &mut AppState,
    key: &VaultKey,
    config: &StoredConfig,
    entity: &PortableEntity,
    before: Option<&PortableEntity>,
) -> bool {
    let current = capture_one(
        st,
        key,
        &selection(config),
        config.include_secrets,
        &config.plugin_intents,
        &config.oversized_skills,
        &entity.domain,
        &entity.entity_id,
    );
    match (current, before) {
        // A credential-excluded device is compared through the same projection
        // its capture uses, or the credential the baseline still carries would
        // read as a local edit on every run.
        (Ok(Some(current)), Some(before)) => {
            clock::same_capture(&current, before, config.include_secrets)
        }
        // The record was absent when the merge ran and is absent now, or the
        // merge carries a tombstone for a record this device already dropped.
        (Ok(None), None) => true,
        (Ok(None), Some(before)) => before.deleted,
        // An unreadable capture, or a record that appeared since the merge,
        // keeps its acknowledged version this run.
        _ => false,
    }
}

/// Write a merged revision to this device.
///
/// `local_before` is the capture the merge used, so a record edited after that
/// capture is left alone here and reconciled on the next run.
/// Ten inputs because the call describes one whole merge-and-apply step; a
/// struct would only move the same list one line up.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_merged_locked(
    st: &mut AppState,
    config: &mut StoredConfig,
    key: &VaultKey,
    baseline: Option<&Baseline>,
    local_before: &RevisionManifest,
    merged: &RevisionManifest,
    resources: &BTreeMap<String, Vec<u8>>,
    devices: &[DeviceStamp],
    clock: &mut HlcClock,
    approvals: Vec<PendingApproval>,
) -> Result<ApplyOutcome> {
    let local_map = manifest_map(Some(local_before));
    let approval_keys: BTreeSet<(String, String)> = approvals
        .iter()
        .map(|item| entity_key(&item.entity))
        .collect();
    let mut ordered = merged.entities.iter().collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        apply_priority(&left.domain)
            .cmp(&apply_priority(&right.domain))
            .then(left.domain.cmp(&right.domain))
            .then(left.entity_id.cmp(&right.entity_id))
    });
    let mut applied = BTreeSet::new();
    let mut held: Vec<PendingApproval> = approvals;
    let mut skipped: Vec<domains::SkippedEntity> = Vec::new();
    for entity in ordered {
        let item = entity_key(entity);
        if domains::adapter_for(&entity.domain).is_none() {
            // A domain this build has no adapter for was passed through by the
            // merge; it is not this device's to write, and it is acknowledged so
            // the next run republishes it unchanged instead of dropping it.
            applied.insert(item);
            continue;
        }
        if approval_keys.contains(&item) {
            // The user has not answered yet: this device keeps its own value,
            // and every other entity in this revision is still applied.
            continue;
        }
        let before = local_map.get(&item);
        if !unchanged_since_capture(st, key, config, entity, before) {
            // Edited here after the capture: the next run reconciles it instead
            // of overwriting work the user just did.
            continue;
        }
        if before.is_some_and(|before| merge_v2::same_version(entity, before)) {
            // Already this device's value: acknowledge without rewriting.
            applied.insert(item);
            continue;
        }
        match apply_entity(st, config, resources, entity) {
            Ok(()) => {
                applied.insert(item);
            }
            Err(error) if is_link_skip(&error) => {
                skipped.push(domains::SkippedEntity::new(
                    &entity.domain,
                    entity.label.clone(),
                    "symlinkRoot",
                )
                .with_entity_id(entity.entity_id.clone()));
            }
            Err(error) => match deferred_reason(&error) {
                Some(reason) => {
                    let mut kept = BTreeMap::new();
                    for id in &entity.resource_ids {
                        if let Some(bytes) = resources.get(id) {
                            kept.insert(id.clone(), bytes.clone());
                        }
                    }
                    held.push(PendingApproval {
                        entity: entity.clone(),
                        reason: reason.to_string(),
                        resources: kept,
                    })
                }
                None => return Err(error),
            },
        }
    }
    let shared = baseline::acknowledged(baseline.map(|value| &value.shared), merged, &applied);
    let observed = baseline::acknowledged(
        baseline.map(|value| &value.observed),
        merged,
        &applied,
    );
    baseline::store(st, key, &shared, &observed, devices)?;
    remember_clock(config, clock);
    Ok(ApplyOutcome {
        applied,
        held,
        skipped,
    })
}

/// Record one completed run against the configuration.
pub(crate) fn record_run(config: &mut StoredConfig, digest: &str, revision_id: &str) {
    config.last_local_digest = Some(digest.to_string());
    config.local_change_seen_at = None;
    config.last_success_at = Some(Utc::now().to_rfc3339());
    config.last_revision_id = Some(revision_id.to_string());
    clear_error(config);
}
