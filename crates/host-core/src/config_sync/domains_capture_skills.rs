//! Skill capture: the global skill packages as portable entities.
//!
//! A package is a document plus the files beside it, and a linked folder is
//! reported as skipped instead of published: the installer that created the link
//! owns those files on every device.
use super::*;

/// The global skill folders that are symbolic links, keyed by skill id.
///
/// A link is not a package this device can read: the installer that created it
/// owns the contents on every device, and reading through the link would publish
/// another tool's files. The scan reads the skills directory itself, so the link
/// is reported even though the catalog, quite correctly, does not resolve it.
fn linked_skill_roots() -> BTreeMap<String, String> {
    let mut linked = BTreeMap::new();
    let Ok(directory) =
        crate::agent_capabilities::capability_dir(CapabilityLevel::Global, None, "skills")
    else {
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
pub(super) fn capture_skills(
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
        let (package_files, overflow) =
            match st
                .user_skills
                .package_files(&record.id, CapabilityLevel::Global, None)
            {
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
