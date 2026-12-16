# ADR 0239: Host-owned session collaboration messages

- Status: Accepted; amended by D446
- Date: 2026-09-13
- Decision: D409 (amended by D446)
- Amends: ADR 0237, ADR 0165, ADR 0213

## Context

Session Orchestrator must address existing durable sessions in both directions,
reuse their context, deliver completion callbacks, and expose reliable state.
Polling assistant text cannot establish a turn's outcome. Plugin settings must
not become an authority for session identity, authorization, or execution state.

## Decision

Rust host-core owns a durable session communication ledger keyed by message ID,
referencing the existing source and target Session IDs. Session IDs remain the
only session identity. Message IDs identify deliveries and idempotency, never a
second worker or work identity. A delivery is bound to its actual durable turn
before execution, and results derive from that turn's persisted terminal state.

The official plugin composes reviewed desktop operations for spawn, send,
status, result, and cancellation. The host authenticates the sending Session ID
from a correlated plugin tool invocation; plugins cannot supply a forged sender.
Existing target sessions keep their project, model, context, and permissions.
New sessions inherit the initiating session's project and permission mode.
Autonomous session creation is bounded separately from bidirectional messaging.

The Agent Host's existing admission and turn queue remain the execution owner.
The ledger retains deliveries across dequeue and process failure. A busy target
queues a message; an idle target starts it. Restored work follows the existing
startup fence and is never replayed merely because the application restarted.
Permission checks remain host-owned; session messaging cannot raise a target's
effective permission above the initiating operation's authorized ceiling.

Messages have explicit task, message, or completion provenance, persisted with
the transcript and rendered separately from human input. Live model prompts and
restored history use the same source framing. Session messages are not new human
authorization and do not participate in user-message editing or regeneration.
Accepted user steering into a claimed delivery turn remains human input: it does
not receive the delivery origin, and a client-supplied `session_message` is
stripped (D597).

A requested completion callback produces at most one durable completion message
per execution/requester/owner/ceiling/outcome group, including inputs that joined
the execution through steering. Each input keeps its own queryable result. A
busy requester's receipts share a queued wake and are atomically batched when
that wake starts; every receipt's provenance and error remains visible. See
[completion buffering](session-completion-buffer.md). Completion messages never
request another automatic callback.
The host bounds autonomous communication chains and retains delivery failures for
passive inspection. Cancellation preserves the session and its history.

The plugin obtains available models from the host's public model catalog. An
unspecified model is chosen from bindings enabled for AI delegation; if none are
enabled, the configured default is used. Explicit requests resolve against real
configured keys, IDs, aliases, names, and supported capability intent. Ambiguous
or unmatched requests return candidates or a clear error without silently
substituting an unrelated model. Reusing a session does not reselect its model.

The existing session-list hover card gains an on-demand host projection of its
creation source, current task, recent exchanges, current status, and turn-bound
result. The projection is bounded, supports keyboard focus, and does not load
complete transcripts or add a read for every sidebar row.

## Compatibility and validation

The storage migration is additive. Existing conversations, plugin settings, and
the core Task family remain intact. This is a deliberate plugin-mediated
exception to ADR 0165's withdrawn cross-session coordination feature; the old
A2A broker, tools, and protocol are not restored. ADR 0237's parent-only messaging
restriction and polling-based result inference are superseded.

Validation covers concurrent senders, durable identity, reuse, queue admission,
source preservation across reload, exactly-once callback creation, failure and
cancellation results, permission ceilings, model resolution, hover lifecycle,
and the relevant host/Electron E2E journeys.

## Amendment (2026-09-18, D446): a completion notice's own reply may stay silent

Issue #504: the completion prompt states that a notice needs no
acknowledgement, yet the runtime's silent-turn recovery (spec 02-agent-runtime
§5e) retried the resulting silence and reported `EMPTY_MODEL_RESPONSE` after a
task that had succeeded. This amendment bounds one exception; every other
decision above is unchanged.

- The first settled assistant reply to a completion notice may end with no
  visible text and no tool call without silent-turn recovery or
  `EMPTY_MODEL_RESPONSE`. The reply is emitted as a completed message with the
  normal terminal lifecycle. Provider errors and aborts keep their handling;
  a provider retry of the same attempt keeps the exception.
- The exception covers exactly that reply. It is spent by the first settled
  response whether silent, textual, or a tool batch, so a reply that follows
  tool results or accepted user steering in the same run is ordinary. It is
  also revoked as soon as an accepted steering message enters the model
  context, and every new run recomputes it.
- Only provenance that Main resolved from the queued Host ledger record can
  enable it: `kind: completion`, the current target session, and nonempty
  message and reply-to IDs. Prompt text, plugin or model content, task and
  ordinary message deliveries, copied notice framing, and restored history
  cannot. No protocol field or caller authority is added.
- An accepted silent reply is still not worth resending. Main persists it as
  an empty completed row (hidden by the renderer, `NULL` text in the host), but
  the runtime keeps it out of its entries and pi's transcript state, and the
  context projection drops any assistant without content blocks, matching what
  a restored transcript already did. The next request therefore carries no
  empty assistant message for a provider to reject or skip.

Validation: runtime unit coverage for the accepted shapes, the trust boundary,
tool batches, provider retry, steering before and after the reply, and context
exclusion; `pnpm test:e2e:session-completion` against the real host ledger,
sidecar, and a local SSE provider. See E2E-SESSION-completion-notice-allows-silence.

## Amendment (2026-11-13, schema v35): a fourth provenance kind, `stage`

Employee mode 0.5 slice 3 (ADR `bot-sessions-and-steward`, "Steward roster,
briefing and wake-ups") adds one kind of message to the ledger: a **stage
notice**. Everything else in this decision is unchanged.

> **Amended (2026-11, 1.7.0, D689).** The built-in Super Agent layer left the
> host, so a stage notice is no longer a ledger delivery to a dispatcher
> conversation: it is a notification-inbox row (`task.failed` with
> `TASK_FAILED`, `TASK_BLOCKED` or `TASK_INTERRUPTED`) addressed to the task's
> own session, written under the same exactly-once key. Read "delivery to the
> steward" below as "row for the person"; the `kind = stage` rows this section
> describes remain readable, but nothing writes one any more.

- A task that stops making progress on its own — `failed`, `blocked`, waiting for
  a person, or interrupted by the startup fence — writes one receipt-like
  delivery to the steward that dispatched it. It is `kind = stage`, `queued`, and
  addressed to the sender of the delivery that carried the task.
- It exists because the `completion` receipt answers "did the turn finish", and
  every one of those stages means the turn did *not* finish the work. Reusing
  `completion` would also hand the notice this decision's silent-reply exception,
  which is exactly how a steward would swallow a failure.
- **Exactly once per stage change.** The notice is written in the same
  transaction that moved the task's stage, and only when the stage actually
  moved, under an idempotency key of (task, delivery, stage, report sequence).
  A repeated write of the same stage adds nothing, so a fence that runs again
  cannot duplicate it.
- **Not for `origin = direct`.** Work the person dispatched from an employee's
  own workbench is theirs; it never wakes the steward.
- The startup fence is unchanged and still never replays: it marks unclaimed or
  running deliveries `interrupted` and, as of this amendment, tells the task's
  steward once. The way back is the person's click (`task.restart`), which writes
  a *new* delivery from the same Mandate.
- `kind` carried a `CHECK`, so the schema step rebuilds
  `session_collaboration_messages` once. It is additive in what it stores, keeps
  every row, counts the file's dangling references before and after, and fails
  only on an increase — a real database arrives with historical orphans that must
  not be "fixed" by an upgrade.
- Nothing else changes: no protocol field, no caller authority, no second
  identity, and the delivery `status` still answers "did the turn finish".
