//! [INPUT]: nothing outside `std`; the starter text and the `## Never` guard are
//!   pure string functions over SOUL.md.
//! [OUTPUT]: `starter_soul`, `STARTER_MEMORY`, `never_block`, `soul_purpose` and
//!   the `PART_OF_SOUL` section names the profile page renders.
//! [POS]: SOUL.md's own rules: what a new bot's file starts as, and the one
//!   section a bot may not change. The `## Never` section is the person's floor,
//!   so `botHome.soul.replace` compares it byte for byte against the stored file
//!   and refuses a bot-written change; the owner's own edit passes `byOwner` and
//!   skips the comparison. Nothing here touches the disk.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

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

/// Whether the text holds the `## Never` heading at all.
#[cfg(test)]
pub(crate) fn has_never_section(soul: &str) -> bool {
    soul.lines().any(|line| line.trim_end() == NEVER_HEADING)
}
