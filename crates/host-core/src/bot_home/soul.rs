//! [INPUT]: `super::files` for the snapshot-then-rename write, and `super`'s
//!   `HomeFile` / `HomePaths` / `MAX_SOUL_BYTES`.
//! [OUTPUT]: `starter_soul`, `STARTER_MEMORY`, `never_block`, `replace_checked`,
//!   `soul_purpose`.
//! [POS]: SOUL.md's own rules: what a new bot's file starts as, and the one
//!   section a bot may not change. `replace_checked` is the **only** writer, so
//!   the hash precondition, the `## Never` comparison and the credential refusal
//!   hold on the RPC path and the tool path alike; `by_owner` is the single
//!   difference, and only the IPC surface can set it.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::{anyhow, Result};

use super::files;
use super::{HomeFile, HomePaths, MAX_SOUL_BYTES};

/// The section a bot may not touch. Compared verbatim: whitespace, wording and
/// the bullet order are all the person's.
pub(crate) const NEVER_HEADING: &str = "## Never";
/// The section a bot fills in as it learns the job.
pub(crate) const HOW_I_WORK_HEADING: &str = "## How I work";

/// The three rules every new bot starts with.
///
/// They are consequences of the product's own boundaries rather than personal
/// taste: a merge is the person's click, an outgoing message waits for them, and
/// no bot ever needs a credential to run a turn.
const STARTER_NEVER: &str = "- Never merge a pull request unless asked.\n\
- Save outgoing messages as drafts unless asked to send.\n\
- Never ask for a token or a password.\n";

/// What a new bot's SOUL.md holds before it writes its own purpose.
///
/// The first line is the one the Home Chat header and the profile page show, so a
/// new bot says plainly that its purpose is not set rather than starting blank.
pub(crate) fn starter_soul(purpose: Option<&str>) -> String {
    let purpose = purpose
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("Not set yet.");
    format!("{purpose}\n\n{HOW_I_WORK_HEADING}\n\n{NEVER_HEADING}\n{STARTER_NEVER}")
}

/// MEMORY.md starts empty: an index with a heading would put one line the bot
/// never wrote at the top of everything it recalls.
pub(crate) const STARTER_MEMORY: &str = "";

/// The first non-empty line of SOUL.md, which is the bot's own one-sentence
/// purpose. Empty when the file says nothing yet.
#[cfg(test)]
pub(crate) fn soul_purpose(soul: &str) -> &str {
    soul.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .unwrap_or("")
}

/// The `## Never` section of SOUL.md, verbatim, from its heading to the next
/// second-level heading or the end of the file.
///
/// The whole block is the comparison unit, not the bullets alone: a bot that
/// deleted the heading or renamed it would otherwise change the section while
/// keeping its bullets, and the section would no longer be the one the profile
/// page marks as the owner's.
pub(crate) fn never_block(soul: &str) -> String {
    let mut block = String::new();
    let mut inside = false;
    for line in soul.lines() {
        let heading = line.trim_end();
        if heading == NEVER_HEADING {
            inside = true;
            block.push_str(line);
            block.push('\n');
            continue;
        }
        if inside {
            if is_second_level_heading(heading) {
                break;
            }
            block.push_str(line);
            block.push('\n');
        }
    }
    block.trim_end().to_string()
}

/// Whether a line starts a new `## ` section.
fn is_second_level_heading(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("## ") || trimmed == "##"
}

/// Replace SOUL.md after every rule that governs it.
///
/// This is the **one** implementation: `botHome.soul.replace` and the `BotSoul`
/// tool both arrive here, so a rule cannot hold on one path and not the other.
/// `by_owner` is the single difference between them — a tool call always passes
/// `false`, and only the IPC surface can pass `true`, because `byOwner` is
/// reachable from the renderer alone.
///
/// `expected_hash` is required. A caller that did not read the file has no idea
/// what it is replacing, and silently overwriting a change the person made in the
/// meantime is exactly the failure the hash exists to prevent.
pub(crate) fn replace_checked(
    home: &HomePaths,
    text: &str,
    expected_hash: &str,
    by_owner: bool,
) -> Result<u64> {
    if text.len() > MAX_SOUL_BYTES {
        return Err(anyhow!(
            "INVALID_ARGUMENT: SOUL.md must be at most {MAX_SOUL_BYTES} bytes"
        ));
    }
    let current = files::read_optional(&home.path(&HomeFile::Soul))?.unwrap_or_default();
    if expected_hash.trim() != files::sha256_hex(&current) {
        return Err(anyhow!(
            "CONFLICT: SOUL.md changed since it was read; read it again"
        ));
    }
    if !by_owner && never_block(&current) != never_block(text) {
        return Err(anyhow!(
            "INVALID_ARGUMENT: the ## Never section is your owner's and must be returned unchanged"
        ));
    }
    if crate::bot_home::memory::looks_like_credential(text) {
        return Err(anyhow!(
            "MEMORY_CREDENTIAL_DETECTED: the text looks like a credential"
        ));
    }
    files::write_file(home, &HomeFile::Soul, text).map(|bytes| bytes as u64)
}

/// Whether the text holds the `## Never` heading at all.
#[cfg(test)]
pub(crate) fn has_never_section(soul: &str) -> bool {
    soul.lines().any(|line| line.trim_end() == NEVER_HEADING)
}
