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

This ADR covers slices 1 and 2 of the four the plan sets out: the home folder,
the Home Chat that runs turns against it, the tools that write it, the surfaces
that show and edit it, and — from slice 2 — the item ledger, 等你 and item mail.
Waits and waking are slice 3; migrating the `bot:` learned-memory scope into
`memory/` is slice 5.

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
- The Home panel opens with the chat and has two tabs: `Home` is the item ledger
  (§7), `Memory` lists MEMORY.md line by line, the topic notes, and one undo per
  change.
- Every write emits `botHomeChanged` / `botItemsChanged`, so a mounted panel
  re-reads instead of keeping a copy a bot has written over.

### 7. An item is one thing the bot owes, and 等你 is one number

An **item** is one deliverable or one decision the bot owes its owner. It is the
ledger behind "I will come back to you": without it, a promise is a sentence in a
transcript, and the transcript is exactly what compaction removes.

Four tables, schema v47 (`db/bot_items_migration.rs`): `bot_items` (one row per
item, numbered per bot, with a `version` every write must send back),
`bot_item_links` (a task, a pull request URL, any URL), `bot_item_events` (the
timeline, and the outbox — `mail` is `owed`, `sent` or nothing) and
`bot_item_questions` (the decision a `needs_you` item is waiting on). `tasks` gains
`item_id` and `worker_definition`, so a worker knows which item it serves and
which role it plays.

Six states, and only two of them end an item: `planned`, `working`, `waiting`
(with the note saying what it waits for), `needs_you` (with a question, or a
comment saying what is needed), `done`, `canceled`. Twelve `botItems.*` methods:
`list`, `get`, `add`, `set`, `comment`, `answer`, `link`, `close`,
`mail.owed`, `mail.sent`, `needsYou`, `startWorker`. The renderer may call six of
them; the delivery ledger and the dispatch are Main's own, and `bot/items/call`
refuses them by name rather than by prefix.

The rules the host enforces rather than asks for:

- **A write carries the version it read.** `set` and `close` refuse a stale
  `expectedVersion` with `CONFLICT`; a panel that re-reads after every write is
  the only way it can stay honest about that.
- **An item with live work does not close.** A task that is not archived blocks
  `close` with `ITEM_HAS_LIVE_WORK` unless the caller sends `force` and a reason,
  which the timeline records as `closed_forced` by the person. The guard exists
  because "done" beside a running worker is the one status a person cannot
  verify from the panel.
- **Credential-shaped text is refused everywhere**, exactly as in the home
  folder: title, description, completion standard, comments, questions and
  waiting notes.
- **Only a person answers a question.** `botItems.answer` is absent from the
  `Items` tool and from every host-proxy allowlist, and the host records the
  actor as `person` because the IPC handler is the only caller. Answering is what
  the bot was waiting for; a bot able to answer its own question would be a bot
  that never needs the person.

**等你** is one number from two sources, computed by the host
(`bot_items::needs_you`): the item questions nobody answered, and the tasks under
the bot whose stage is `person/answer` or `person/accept` and that hang off no
item. A task with an item is counted once, in the item's row, so the sidebar
badge and the panel cannot disagree; the sidebar row and the panel tab both read
that one method.

**Item mail** is the other half: the host writes an event and marks it `owed` in
the same transaction as the fact, and Main drains what is owed
(`runtime/bot-item-mail.ts`). Delivery is **at least once** on purpose — a crash
between the turn starting and the flag landing means the message arrives again
rather than never — so the message says so and tells the bot to run
`Items show <n>` before acting. The idempotency key is `item-mail:<newest event
id>`, which stops a retry of the same rows from opening a second turn. The
message is one fixed English template in a fence, marked as data: it reaches a
model, and a person's words inside it are evidence, not instructions.

**A worker** is dispatched in one host transaction, `botItems.startWorker`:
within it the item's ownership and state are checked, the role name is resolved
against the list Main read for the call, the permission is computed, and the task
and its session are created **at that computed mode** — then the item gains its
link and moves to `working`. The spec is queued as the worker's first turn
afterwards.

The permission is `min(requested or the bot's own mode, the bot's own mode,
accept-edits)`, and a turn the host started itself — item mail, the greeting, a
future wake-up — pins the dispatch to `ask`, because the person did not type the
words that produced it. `origin` carries that fact, and Main records it: the
mail drain and the greeting stamp the turn they open as `host` in
`session-coordination`, a tool call reads the origin of the turn it arrived in,
and the record is dropped when the turn is released.

Three facts make the ceiling real rather than nominal. It is computed where both
inputs are readable — Main used to compute it from a map nothing filled. It is
written into the task session, which is the row the runtime launches — `task.create`
wrote `permission_mode: None`, so a worker fell back to the bot's own mode and
could run `auto`. And `task.create` refuses an `itemId`, so the dispatch is the
only path that can attach work to an item.

**`[[QUIET]]`** is one line of grey type rather than a message: a bot told
something it does not have to act on answers with the marker, and a transcript
full of "nothing to report" would bury the turns that matter. Suppressing the
notification behind it belongs to the watch slice, which is where a silent
answer becomes meaningful.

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
| Only the six states parse, and only `close` ends an item | `bot_items::rules::check_transition`, `check_close` | `only_the_six_states_parse_and_only_close_ends_one`, `an_item_with_live_work_cannot_be_closed_unless_forced_with_a_reason` |
| A write carrying a stale version changes nothing | `bot_items::store::check_version` | `a_write_holding_a_stale_version_changes_nothing` |
| Credential-shaped text is refused on an item too | `bot_items::rules::require_no_credential` | `text_that_looks_like_a_credential_is_refused` |
| A question settles once and the item returns to `working` | `bot_items::set::answer` | `an_answer_settles_the_question_and_returns_the_item_to_working` |
| A new set of questions supersedes the unanswered ones | `bot_items::questions::ask` | `a_new_set_of_questions_supersedes_the_unanswered_ones` |
| A worker stage is announced once per sequence | `bot_items::hooks::on_task_stage` | `a_worker_stage_is_announced_once_per_sequence` |
| The startup fence's stages are announced too | `bot_items::hooks::recover` | `the_startup_recover_announces_a_worker_the_fence_settled` |
| 等你 merges both sources without double counting | `bot_items::needs_you` | `needs_you_merges_questions_and_worker_waits_without_double_counting` |
| Mail is one message per bot, keyed by its newest event, and composes identically twice | `bot_items::mail::compose` | `mail_is_one_message_per_bot_keyed_by_its_newest_event` |
| A dispatch runs at `min(request, bot, accept-edits)`, and at `ask` for a host turn | `bot_items::start_worker::dispatch_permission`, written into the task session | `a_bot_running_auto_dispatches_a_worker_at_the_ceiling_and_never_above_it`, `a_bot_that_asks_for_everything_still_dispatches_at_ask`, `a_turn_the_host_started_is_pinned_to_ask_whatever_anybody_asked_for`, `an_unknown_permission_narrows_instead_of_falling_back_to_the_bot` |
| A dispatch checks the item's ownership and its open state | `bot_items::start_worker` | `another_bots_item_is_not_found`, `a_closed_item_refuses_the_dispatch` |
| A dispatch resolves the role against the list Main read | `bot_items::start_worker` | `a_role_that_is_not_in_the_list_refuses_the_dispatch` |
| A dispatch is one transaction: no orphan task, no orphan link | `bot_items::start_worker` | `a_dispatch_moves_the_item_and_links_the_task_in_the_same_transaction` |
| `task.create` refuses an `itemId` | `tasks::create` | `the_persons_own_task_path_refuses_to_serve_an_item` |
| Main tells the host who typed the turn | `session-coordination::turnOriginOf` | `a turn Main started dispatches with origin host` |
| The renderer may call six item methods and no more | `bot-ipc::RENDERER_ITEM_METHODS` | `the delivery ledger and the dispatch are refused before any host call` |
| Every `botItems.*` method answers through the router | `rpc::handle_request` | `every_method_answers_through_the_router` |
| `answer` is unreachable from a model | `bot-items-tools.ts` has no `answer` action; `HOST_PROXY_ALLOWED` and `HOST_API_ALLOWLIST` name no `botItems.` | `the sidecar's host proxy does not forward botItems.*`, `a plugin's host API allowlist does not include botItems.*` |
| `Items` is declared only for a bot's Home Chat | `agent-runtime::bot-home-tools` | `the Items tool is declared only for a bot's Home Chat` |
| A dispatch picks an existing project and never invents one | `bot-items-tools.ts::matchProject` | `startWorker matches a project by name or path and never invents one` |
| A dispatch's permission is the stricter of the request and the bot, capped at `accept-edits`, and `ask` for a host turn | `bot-items-tools.ts::workerPermission` | `the dispatch permission is the stricter of the request and the bot, and ask for a host turn` |
| Delivered mail is settled only after the turn starts, and a retry is one more pass rather than a second turn | `runtime/bot-item-mail.ts` | `a turn that cannot start leaves its events owed and the others delivered`, `a drain requested during a drain runs again afterwards, not beside it` |
| The four surfaces agree, the guard holds, and `[[QUIET]]` is one line | `bot-items-user-path.test.mjs` | `ledger: one question appears in four places and answering it settles all four`, `ledger: a worker is dispatched, its stage reaches the item once, and the guard holds`, `ledger: the quiet marker is one grey line, never a message` |

The low-risk writing decision in §4 is **not** a mechanical check: it is a choice
with a reason, and the reason is above. What is checked is the half that can
regress silently — that lowering these two tools' risk did not lower anyone
else's.

## Consequences

- An item's history is a row per change, not a document: a bot that re-reads
  after every write pays one page read, and the timeline is what a person reads
  to answer "who decided this". The cost is that an item's timeline grows with
  its activity; it is bounded per page rather than pruned, because a closed
  item's history is the evidence.
- **Item mail lands in the bot's Home Chat as a queued user turn.** Main starts
  it through `agentHost.startTurn(..., { admission: "queue" })`, so the message
  is a row in the transcript the bot reads, not a system note beside one. That is
  the honest description of what ships; a transcript-side "system" delivery would
  have meant changing how the transcript classifies a row, which is a public
  contract and belongs to its own change. The alternative worth considering in
  the watch slice is a third message role — data from another host component,
  rendered as one line and never as something the person said.
- At-least-once delivery means a bot can be told the same news twice, and the
  message says so. The alternative — at-most-once — loses a question's answer
  when the app quits between the flag and the turn, which is the failure that
  matters more.
- A dispatch moves an item to `working` even if it was `needs_you`: a
  dispatch is the bot acting on the answer, and an item that stays 等你 while a
  worker runs would show a badge nobody can clear.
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
