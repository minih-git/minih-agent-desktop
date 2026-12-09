//! Instruction capture and the one instruction file this user owns.
//!
//! A linked instruction file is reported, not silently ignored: an ignored file
//! looks exactly like a deleted one, and a deletion would propagate.
use super::*;

/// The one instruction file that belongs to the user rather than to a folder.
/// A linked file is reported, not silently ignored: an ignored file looks
/// exactly like a deleted one, and a deletion would propagate.
pub(super) fn capture_instructions(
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
