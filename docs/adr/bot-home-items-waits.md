# ADR: A bot's home folder and its Home Chat

- Status: Accepted for implementation (slice 1 of four)
- Date: 2026-12-10
- Decision owners: Minih-Agent-Desktop maintainers
- Source baseline: `dda503c80`
- Related: [ADR bot-sessions-and-steward](bot-sessions-and-steward.md),
  [host RPC protocol](../spec/03-runtime/06-host-rpc-protocol.md),
  [data storage](../spec/03-runtime/04-data-storage.md),
  [i18n (English-first)](../spec/04-ux/02-i18n-english-first.md)

## Context

A bot has so far been a session with a profile: a name, a duty, a permission
ceiling, a list of actions that must come back to the person, and a consent
gate. Everything durable about it lived in one JSON column, and everything it
had done lived in its transcript. Two consequences followed, and both were
visible from the first day of use:

- **Nothing it learned survived a context window.** A bot that had been told its
  owner's conventions on Monday had no way to work by them on Friday without
  being told again, because a transcript is compacted and a compaction summary
  is not a memory.
- **Nothing about it was the person's.** A profile row is a form in an app. A
  person cannot open it, read it, edit a sentence of it, or put it in their own
  notes, and a bot cannot explain itself in words its owner wrote.

The work also exposed a smaller but sharper problem: a bot could not keep a
promise. "I will check again tomorrow" was a sentence with nothing behind it,
because nothing could wake it.

This ADR covers slice 1 of the four the plan sets out: the home folder, the Home
Chat that runs turns against it, the two tools that write it, and the surfaces
that show and edit it. Items, waits and waking are slices 2 and 3; migrating the
`bot:` learned-memory scope into `memory/` is slice 5.

## Decision

### 1. A bot's durable self is a folder of Markdown files, not a column

```
<dataDir>/bots/<botSessionId>/
  SOUL.md            who it is: one purpose line, `## How I work`, `## Never`
  MEMORY.md          an index of dated one-line facts
  memory/<topic>.md  the detail behind an index line
  .history/          one snapshot per write, per file
```

The host owns the folder. `crates/host-core/src/bot_home/` is the only code that
touches it, and every operation is one of ten `botHome.*` RPC methods:
`ensure`, `read`, `soul.replace`, `memory.add`, `memory.forget`,
`memory.replace`, `topic.read`, `topic.write`, `history.list`,
`history.restore`.

Four rules are enforced there rather than asked for in a prompt, because a
prompt is a request and these are boundaries:

- **`## Never` is the owner's floor.** Compared verbatim — heading, wording and
  bullet order all count — and refused if it comes back changed. Only a call
  that carries `byOwner` may change it, and that flag is reachable from the
  renderer's IPC path alone.
- **Credential-shaped text is refused** with `MEMORY_CREDENTIAL_DETECTED`, on
  every write path, using the same detector the learned-memory extractor uses.
- **Every bound is applied**: 500 characters per memory line, 200 lines, 64 KiB
  per file, `[a-z0-9-]{1,40}` topic names, at most 100 topics.
- **Every write snaps first.** The previous bytes go to `.history/` and the new
  file arrives through a temp file and a rename, so a crash leaves one whole file
  and the person always has a step back. Thirty snapshots per file.

A whole-file write carries the hash it read. A stale one is `CONFLICT`, which
means "read it again and decide", never "retry blind". The hash is required, not
optional: a write that did not read has no idea what it would discard, and both
the tool schema and the RPC refuse it without one.

### 2. A bot's session is its Home Chat, and each turn is composed

`role = 'bot'` is what makes a session a Home Chat. It runs turns like any other
session, and Main composes three things for each one:

- **a standing preamble** — who it is, what each home tool does, its SOUL.md, the
  name the owner gave it, its MEMORY.md (first 60 lines, fenced and marked as
  notes to consult), and the rules section. Built by a pure function of those
  files, so the runtime compares a fingerprint instead of a prompt body.
- **one brief, for one turn** — what changed since this chat last saw it: added
  and removed memory lines (or the whole file when a diff would be longer), topic
  file names, a rules section when the shipped version moved, and the first-run
  rules while a first run is still going. It rides on `turnBriefing` and is never
  a transcript row, so it cannot be compacted into history.
- **an identity** — the rules version, the SOUL hash, the name, the definition
  name and the shell switch. Memory is deliberately excluded: it reaches the
  model through the brief, so a write to MEMORY.md must not retire a warm
  runtime, while a changed SOUL or a rename must.

The state that remembers "what did this conversation last see?" is process-local
and purposely not persisted: a restart forgets it, and the next turn receives the
whole MEMORY.md once, which is the correct answer.

A read that fails refuses the launch. Running a bot without its SOUL.md would put
a stranger behind its name, which is the same failure the missing-definition rule
already refuses.

### 3. Two tools, and a ceiling that makes the ceiling real

`BotSoul` (`read`, `replace`) and `BotMemory` (`view`, `add`, `forget`,
`topicRead`, `topicWrite`) are the only way a bot writes itself. They are
declared in the runtime catalog for bot sessions and reach the same host
functions the RPC answers with, with `byOwner` fixed to `false`.

A Home Chat's tool ceiling is `BotSoul`, `BotMemory`, `SessionList`,
`SessionSend`, `SessionResult`, `SessionCreate`, `WebFetch`, `Read`, `Glob`,
`Grep`, plus `CORE_PERSONA_TOOLS`. `Write` and `Edit` are absent: a bot talks,
looks things up, remembers and hands code work to a worker, and it cannot change
a repository because it has no tool for it. That is a host rule rather than a
sentence in a prompt, so no SOUL.md line and no remembered note can talk the
model into a write it does not have.

`Bash` is the single exception, and only when the profile's `allowShell` is on.
In a Home Chat a bot's `Bash` call always goes through an approval card, whatever
the session's permission mode says — shell access there is the owner's grant to
their own machine, and a profile set to `auto` would otherwise make the switch
wider than the person who flipped it meant. The narrowing is `ask`, so it can
only add an approval.

### 4. Risk levels say what the approval path is for

Reading a home is a low-risk read like every other inspection tool. Writing one
is **also** low risk, and deliberately so: the write changes nothing outside the
bot's own folder, and the host already enforces the rules a person would be asked
about — the `## Never` guard, the credential detector, the bounds, the snapshot.

A card per greeting would teach the person to click through the one card that
matters. The approval path is reserved for tools that change something a bot does
not own, and `Bash` remains high risk with a forced card.

### 5. The first run is a rule and a stamp, not a mode

A new bot's first run is: greet with one question, do one small real piece of the
work from the answer, then write SOUL.md from what the answer revealed. The rules
arrive as a per-turn brief and stop arriving when the first run ends, so there is
nothing to undo.

`BotProfile.firstRunAt` is the stamp, and it is written when the turn that handled
the owner's first message settles — not when it starts. Whether a turn is a first
run is decided **before** that turn's user message is persisted: the message being
handled right now is not evidence that a first run already happened, and reading
afterwards would make the one turn the rules exist for the one turn that never
received them.

A created bot greets on its own. The greeting is a turn with no user row and no
stamp, started from Main rather than the renderer: it is not the person's message,
and a closed window should not decide whether the bot says hello.

An employee hired before `firstRunAt` existed has history and no stamp. History
alone suppresses the greeting, and the stamp is backfilled once so no later turn
re-reads the transcript.

### 6. Surfaces follow the folder, not a second model

- The sidebar's `Bots` group sits above the project groups and is never hidden:
  with no bots it is one row that opens the create dialog. An empty group with no
  way in is a dead end, which is what the prototype's first screen exists to
  avoid.
- The profile page renders SOUL.md as the file it is, marks `## Never` as the
  section a bot cannot change, and is the one surface that *can* change it.
- The Home panel opens with the chat and has two tabs: `Home`, which says plainly
  that items and waits arrive later, and `Memory`, which lists MEMORY.md line by
  line, the topic notes, and one undo per change.
- Every write emits `botHomeChanged`, so a mounted panel re-reads instead of
  keeping a copy a bot has written over.

## Enforcement status

| Rule | Where it is enforced | Test |
| --- | --- | --- |
| `## Never` is verbatim on the tool path | `bot_home::soul::replace_checked` | `the_never_section_cannot_be_changed_by_the_tool_path` |
| A whole-file write carries its read hash | `soul::replace_checked`, `memory::write_topic`, the tool schema's `allOf`, both RPC writes | `a_soul_replace_without_the_read_hash_is_refused`, `a_topic_overwrite_without_the_read_hash_is_refused`, `a_whole_file_write_over_the_route_requires_the_hash_it_read` |
| Credential-shaped text is refused | `bot_home::memory::looks_like_credential` | `a_credential_is_refused_on_the_tool_path`, `a_credential_shaped_line_is_refused_everywhere` |
| Every write leaves a snapshot | `bot_home::files::write_file` | `every_write_snapshots_and_restore_undoes_it`, `history_is_pruned_per_file` |
| Only a bot touches a home | `bot_home::require_bot_session` | `only_a_bot_may_touch_a_home`, `a_plain_session_has_no_home` |
| The home tools write nothing else | `bot_home_tools::risk_for` (by name only) | `the_home_rules_do_not_move_an_ordinary_session_s_bash`, `both_tools_are_recognized_and_carry_low_risk` |
| `Write`/`Edit` are not in the ceiling | `botHomeToolCeiling` | `declares BotSoul and BotMemory for a bot, and nothing that writes` |
| `Bash` only with `allowShell`, always asking | `botHomeToolCeiling`, `bot_home_tools::effective_mode_for` | `adds Bash only when the owner switched shell access on`, `a_home_chat_bash_always_needs_a_card` |
| `botHome.` is unreachable from the sidecar | `HOST_PROXY_ALLOWED` | `never exposes a bot's home to the sidecar` |
| The first run is decided before the message lands | `agent-ipc.ts::firstRunBefore` | `a new bot's first user turn carries the first-run rules` |
| The stamp is written at settlement, once | `onTurnSettled` → `stampBotFirstRun` | `the stamp is written once, by the settlement hook` |
| A legacy employee is backfilled, never greeted | `firstRunBefore` | `a bot that already has history is neither greeted nor regreeted` |
| The greeting is not a user row and carries no stamp | `runtime/bot-home-greeting.ts` | `starts one turn with the created notice as both its content and its brief` |
| The profile's two new fields survive a round trip | `sessions::normalize_bot_profile` | `bot_profile_keeps_first_run_and_shell_consent_and_accepts_their_absence` |
| A bot's home migrates with the data directory | `data_relocation` | `bot_home_folders_travel_with_the_data_directory` |
| Every new class is painted | `bot-ui-class-styles.test.mjs` | `every employee-surface class is painted by the stylesheet` |

The low-risk writing decision in §4 is **not** a mechanical check: it is a choice
with a reason, and the reason is above. What is checked is the half that can
regress silently — that lowering these two tools' risk did not lower anyone
else's.

## Consequences

- A bot's identity is now readable and editable by its owner, and it survives
  compaction, restarts and model changes. A person can put the folder in their
  own notes and see exactly what their bot thinks it is.
- A bot can no longer be given a capability by being asked to have it. Anything
  it can do is a tool in its ceiling, and changing the ceiling is a code change.
- The first run costs one extra host read per bot turn (two while the rules are
  still arriving). After the stamp, a turn pays one `session.get` only for the
  bots that have not been stamped yet.
- MEMORY.md is capped at 200 lines and 60 loaded per turn. A bot that needs more
  detail than that must use topic files, which is the shape the design wants.
- Topic change detection is `name:lines:modifiedAt`, not a content hash. A topic
  file edited within the same second to the same line count is reported as
  unchanged until the next turn notices. Accepted for this slice: the notice only
  names files, and a bot reads a topic it needs.
- `bots/` moves with the data directory; the migration is covered by a test
  rather than by a new mechanism, because the existing relocation already moves
  the whole tree.
- An employee promoted from an existing conversation never greets, and never
  will: its history is older than the field. That is the intended reading, not a
  migration gap.
- The employee surfaces this slice left unreferenced (`BotSidebarGroup`,
  `EmployeeWorkbench`, `EmployeeTitlebar`'s workbench band, the sidebar's
  waiting badge and the `bots.workbench.*` / `bots.waiting.*` copy) are deleted
  here rather than kept as dead code. Their task-card and task-session coverage
  moved to the surfaces that still exist: the completion, blocked and
  waiting-dock cards above the composer, and the task session's own band.

## Alternatives

- **Keep the profile in `bot_profile_json` and add a memory column.** Rejected:
  the whole point is that the person owns these files, and a column is not a file
  they can open.
- **Let the bot edit `## Never` and ask it not to.** Rejected: a guard is a
  comparison, and the comparison is the difference between a boundary and a
  request.
- **Require an approval card for every home write.** Rejected for the reason in
  §4: a card per greeting trains the person to click through the one that matters.
- **Give the Home Chat the full Agent toolset and rely on the prompt.** Rejected:
  the ceiling is what makes "a bot does not change a repository" true even when a
  page it fetched says otherwise.
- **Write `firstRunAt` when the first run starts.** Rejected: a turn that failed
  would then have silently ended the greeting, and the person would meet a bot
  that had nothing to say and no plan to say it.
