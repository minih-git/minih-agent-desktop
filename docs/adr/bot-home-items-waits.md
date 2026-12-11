# ADR: A bot's home folder and its Home Chat

- Status: Accepted for implementation (slices 1–3 of four)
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

This ADR covers slices 1 to 3 of the four the plan sets out: the home folder,
the Home Chat that runs turns against it, the tools that write it, the surfaces
that show and edit it, from slice 2 the item ledger, 等你 and item mail, and from
slice 3 the waits that wake a bot and the quiet marker that keeps a wake-up from
notifying anybody. Migrating the `bot:` learned-memory scope into `memory/` is
slice 5.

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
(`runtime/bot-wake.ts`, which took over from the item-only mail runner in slice
3 and merges a bot's items and waits into one message). Delivery is **at least
once** on purpose — a crash between the turn starting and the flag landing means
the message arrives again rather than never — so the message says so and tells
the bot to run `Items show <n>` before acting. The idempotency key names the
newest fact on each side (see §8), which stops a retry of the same rows from
opening a second turn. The message is one fixed English template in a fence,
marked as data: it reaches a model, and a person's words inside it are evidence,
not instructions.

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

**`[[QUIET]]`** is the marker a wake-up answers with when it found nothing to do:
the transcript keeps the row, and the renderer draws it as one line of grey type
rather than a message, because a transcript full of "nothing to report" would
bury the turns that matter. §9 is what stops that answer from notifying anybody.
An owner turn that answers with the marker is a different thing: the person asked
a question, so they are notified, and the marker is shown as the raw words the
bot sent.

### 8. A wait is a promise with a clock, and one message carries every reason to wake

A **wait** is the other half of "I will come back to you": an item holds the
deliverable, a wait holds the moment. `bot_waits`, schema v48
(`db/bot_waits_migration.rs`), is one row per promise: the bot, the item it
watches when it watches one, a `title` the person reads in 自动运行, the `prompt`
the bot wrote for the moment it fires, `on_json` (the event filter) or `by_at`
(the deadline), `expires_at` (always present), `status`, `fired_reason_json`, the
`mail` outbox flag, and `created_turn_origin`. Two partial indexes serve the two
questions the host asks: what is armed and due, and what is owed.

Six `botWaits.*` methods: `create`, `list`, `cancel`, `due`, `mail.owed`,
`mail.sent`. The renderer may call three of them; `due` is Main's clock and the
two `mail.*` methods are the delivery ledger, and `bot/items/call` refuses them
by name.

The rules the host enforces rather than asks for:

- **A wait has an event or a deadline.** `on` or `by` is required; `by` must land
  between a minute and ninety days out; an event-only wait expires after seven
  days so no promise is forever.
- **One bot holds fifty armed waits.** Beyond that `create` answers
  `LIMIT_EXCEEDED`.
- **The first shape of `on` is a task stage.** `{"taskStage": {taskId, stages}}`
  for a task under this bot that is not archived. `{"signal": …}` is reserved and
  answers `NOT_SUPPORTED`; anything else is `INVALID_ARGUMENT`.
- **An item it names is the bot's own and still open.**
- **Status moves one way.** `armed` becomes `fired` or `cancelled`, and both are
  final. Firing is a conditional `UPDATE … WHERE status = 'armed'`, so the row
  decides: a second firing changes nothing and writes no mail.
- **The text passes the credential check**, and the session must be a bot's.

**Triggering and idempotency.** An event wait fires inside
`bot_items::hooks::on_task_stage`, whose caller is `task_stage::move_stage`'s own
transaction: the stage fact and the firing commit together or not at all. A task
that hangs off no item fires exactly as one that does — that is what separates a
wait from item mail, which needs an item to be about. The startup fence's recover
path covers a stage that settled while the app was closed.

**Deadline and check-back.** `due` takes a `now`, fires every armed row whose
`expires_at` has arrived in one transaction, and calls back a silence: a
`waiting` item with no armed wait and no activity for three days gets one
`check_back` event from the host. The dedupe key is
`check-back:<item>:<lastActivityAt>`, so the same three quiet days produce one
nudge however often the poller runs — and a person's next comment starts a new
silence rather than repeating the old one.

**One wake-up per bot.** `composeWake` (`runtime/bot-wake.ts`) drains both
ledgers, merges them per bot, and starts one host turn
(`admission: "queue"`, `origin: host`). The message ends with a `bot-wake` data
block — `{version: 1, items: [...], waits: [...]}` — which the card renders; the
renderer no longer parses the English prose, and a message from slice 2 that has
no block still renders through the old template. The idempotency key is
`wake:<bot>:<newest event id>:<newest wait id>`: a retry of the same rows cannot
open a second turn, while a new fact opens one. Delivery is at least once, and
each side settles on its own so an item side that fails to settle cannot make a
wait arrive twice.

`runtime/bot-wait-runner.ts` runs that pass at boot, every thirty seconds, and on
`powerMonitor`'s resume, one pass at a time. The pass announces `botWaitsChanged`
for each bot the host named before it drains, because this is the only writer
that runs with no IPC call behind it: without that announcement a wait that fired
while the panel was open kept its armed row. Timing is injected, so no test
sleeps for thirty seconds, and `dispose` drops both the timer and the
subscription.

**The `Wait` tool** (`services/bot-waits-tools.ts`) is `create`, `list` and
`cancel`, declared for a bot's Home Chat only and inside `botHomeToolCeiling`, at
Low risk. It carries no rule of its own: the host validates, and the tool binds
the calling session id.

### 9. Silence is decided by the host, and one flag turns off four outlets

A turn is **quiet** when the host started it and its final assistant message, once
trimmed, is exactly `[[QUIET]]`. Both halves are the host's: the origin is read
from the turn's own row, and the marker is matched against the settled row.

**The origin is persisted, and it fails closed.** `turns.origin` and
`turn_queue.origin` are columns (v48). `session.beginTurn` requires an origin, and
only Main's own paths can say `host` — a value a renderer sends is discarded, and
a RACP turn is always `owner`. A queued turn carries its origin through a restart.
The dispatch reads it back: `bot_items::start_worker::running_turn_origin`
returns `host` when the running turn has no row or no origin, which is the
narrowing direction — `ask` rather than the bot's own mode.

**The host decides, Main forwards.** `turn_quiet::effective_quiet_in` makes the
call inside the settlement transaction and `session.endTurn` answers with it. The
caller's request alone is not enough: an unreadable row, a missing origin, an
unknown origin or no request all mean "notify". Main then hands that verdict to
the Agent Host in the same process (`agentHost.settleTurnVerdict`), because Main
holds no opinion of its own. The Agent Host parks the verdict in a mailbox keyed
by the durable turn id (`runtimeTurnId`), so a close that happens before or after
the verdict finds the other half; a parked verdict that nobody claims expires
after thirty seconds (injectable in tests), and that close notifies anyway.
`turn.failed` is never quiet: a wake-up that crashed is news.

**Four outlets, one flag.** The notification row, the chime and the system banner
and toast, the sidebar unread count and the RACP `turn.completed` push all read
the same decision through `notificationChanged`. Suppressing three of them and
not the fourth is how a bot goes silent for the wrong reason. The transcript
keeps the row in every case.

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
| The turn's origin is the host's column, and a dispatch reads it from there | `sessions::begin_turn` writes `turns.origin`; `bot_items::start_worker::running_turn_origin` reads the running turn's row and answers `host` when it is absent | `a_turn_the_host_started_is_pinned_to_ask_whatever_anybody_asked_for`, `item mail opens a turn the host records as its own`, `a renderer prompt is the owner's turn, whatever the payload claims`, `a restored queue keeps the origin it was enqueued with` |
| The renderer may call six item methods and no more | `bot-ipc::RENDERER_ITEM_METHODS` | `the delivery ledger and the dispatch are refused before any host call` |
| Every `botItems.*` method answers through the router | `rpc::handle_request` | `every_method_answers_through_the_router` |
| `answer` is unreachable from a model | `bot-items-tools.ts` has no `answer` action; `HOST_PROXY_ALLOWED` and `HOST_API_ALLOWLIST` name no `botItems.` | `the sidecar's host proxy does not forward botItems.*`, `a plugin's host API allowlist does not include botItems.*` |
| `Items` is declared only for a bot's Home Chat | `agent-runtime::bot-home-tools` | `the Items tool is declared only for a bot's Home Chat` |
| A dispatch picks an existing project and never invents one | `bot-items-tools.ts::matchProject` | `startWorker matches a project by name or path and never invents one` |
| A dispatch's permission is the stricter of the request and the bot, capped at `accept-edits`, and `ask` for a host turn | `bot-items-tools.ts::workerPermission` | `the dispatch permission is the stricter of the request and the bot, and ask for a host turn` |
| Delivered mail is settled only after the turn starts, and a retry is one more pass rather than a second turn | `runtime/bot-wake.ts` | `a turn that cannot start leaves both sides owed`, `a request during a drain runs one more pass instead of a second turn`, `a wait settle that fails does not unsend the item side` |
| The four surfaces agree, the guard holds, and `[[QUIET]]` is one line | `bot-items-user-path.test.mjs` | `ledger: one question appears in four places and answering it settles all four`, `ledger: a worker is dispatched, its stage reaches the item once, and the guard holds`, `ledger: the quiet marker is one grey line, never a message` |
| A wait needs an event or a deadline, and the first shape of `on` is a task stage | `bot_waits::rules::read_create` | `a_wait_needs_an_event_or_a_deadline`, `a_signal_wait_answers_unsupported_until_v2`, `a_wait_on_a_closed_item_is_refused_and_on_another_bots_item_is_not_found` |
| One bot holds fifty armed waits | `bot_waits::rules::MAX_ARMED_PER_BOT` | `a_bot_may_hold_fifty_armed_waits_and_not_one_more` |
| Firing and cancelling are idempotent, and a fired wait is delivered once | `bot_waits::store::fire`, `cancel`, `mark_sent` | `cancelling_twice_is_one_cancellation_and_nothing_fires`, `a_fired_wait_is_delivered_once_and_then_settled` |
| An event fires the wait even when its task hangs off no item | `bot_items::hooks::on_task_stage` calling `bot_waits::fire` | `an_event_fires_the_wait_even_when_the_task_hangs_off_no_item`, `a_stage_the_wait_did_not_name_fires_nothing` |
| One silence is called back once, and a watched item is never called back | `bot_waits::due` | `a_quiet_waiting_item_is_called_back_once`, `an_item_with_a_wait_watching_it_is_not_checked_back` |
| One wake-up per bot, keyed by its newest fact, with the data block a card reads | `runtime/bot-wake.ts::composeWake` | `one message carries both ledgers of one bot`, `the message ends with the block a card renders, and says it is data`, `the key names the newest fact on each side` |
| A poll that fired a wait tells the panel before it starts the bot's turn | `runtime/bot-wait-runner.ts`, wired in `bootstrap/startup.ts` | `one event per bot whose wait fired, and nothing when nothing is due`, `two bots that fired together are announced one by one, then drained once` |
| The wake-up text is the recorded fixture, byte for byte | `apps/desktop/test/bot-wake-fixture.test.mjs` over `crates/host-core/fixtures/bot-wake.fixture.json` | `the wake-up Main sends is the recorded fixture, verbatim` |
| The `Wait` tool is a bot's, and carries no rule of its own | `bot-waits-tools.ts`, `botHomeToolCeiling` | `create arms one wait with the bot from the transport, never from an argument`, `the catalog offers Wait to a bot's Home Chat, and its ceiling can only narrow it` |
| Quiet needs the host's origin and the host's verdict, and a verdict that never comes notifies | `turn_quiet::effective_quiet_in`, `agent-host::settleTurnVerdict` | `1. a quiet host turn pushes nothing and charts no notification`, `5. the verdict may arrive before the close, or after it`, `6. a host turn whose verdict never comes is pushed after the timeout`, `7. an owner turn stays loud, whatever the bot answered` |

The low-risk writing decision in §4 is **not** a mechanical check: it is a choice
with a reason, and the reason is above. What is checked is the half that can
regress silently — that lowering these two tools' risk did not lower anyone
else's.

### The slice-2 defect this slice had to fix first

Slice 2 shipped an origin that never reached the rule. A bot woken by item mail
called `Items startWorker`, and the dispatch it got ran at the bot's own mode
instead of `ask` — the `accept-edits` cap held, so the ceiling was not a hole,
but the one narrowing that exists because *the person did not type those words*
was missing.

The root cause was two ids and a silent fallback. `bot-items-wiring.ts` recorded
`host` against `agentHost.startTurn`'s queue id, while the tool call carried the
durable turn id `session.beginTurn` had just minted; the two are different ids —
`agent-host.ts` keeps `runtimeAliases` precisely to map between them — and
`session-coordination.ts::turnOriginOf`, finding no record under the id it was
given, fell back to `owner`. Failing open is what made it invisible: every call
had an origin, so nothing looked missing. The slice-2 test preset the ids a real
run never shares, so it proved the map rather than the path.

The fix moved the fact into the row and made absence narrow. `turns.origin` and
`turn_queue.origin` are columns; `session.beginTurn` requires an origin, and only
Main's own paths can say `host` — a renderer's claim is discarded and a RACP turn
is always `owner`; a queued turn carries the column through a restart.
`startWorker` lost its `origin` parameter and reads the running turn's row
instead, answering `host` when there is no row or no origin, so the failure now
lands on `ask`. The in-memory table, `recordTurnOrigin` and `turnOriginOf` are
gone rather than kept beside the column, and the tests drive the real
`agentHost` + queue + `agentPrompt` path with no preset ids.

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
  a later slice is a third message role — data from another host component,
  rendered as one line and never as something the person said. Slice 3 met the
  same question and answered it inside the row: the markdown block the card reads
  is folded away by default, so the person sees a card and the model sees data.
- A wait that fires is delivered as a queued turn, exactly like item mail, and a
  bot that has three item updates and one fired wait hears about all four in one
  turn. The cost is that a wake-up holds the session while it runs: a bot busy
  with something else queues the news rather than interrupting it, which is the
  ordering a person would expect from "it will tell me when it is free".
- Silence costs one host read per settlement and one mailbox entry per host
  turn. A verdict that never arrives is not a memory leak: it expires on its own
  timer and the turn notifies, which is the direction this rule has to fail in.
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
