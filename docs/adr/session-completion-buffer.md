# ADR: Session completion buffering

- Status: Implemented candidate
- Amends: [ADR 0239](0239-session-collaboration-messages.md)

## Context

Several deliveries can join one worker execution through steering. Settling each
input independently repeated the execution's final result. A busy requester's
queue then admitted one turn per receipt, turning accumulated results into a
sequence of redundant wake-ups. A display filter or text-based deduplication
would hide errors and independent executions with equal text.

## Decision

Rust groups automatic receipts by execution turn, requester, owner, permission
ceiling and terminal status. Each original delivery retains its own durable
result and remains queryable. The receipt's `messageIds` identifies the reporting
inputs. An explicit final answer suppresses redundant successful receipts for
that execution group; progress and failed outcomes retain their notices.

Main admits one queued completion wake per target/owner/ceiling group. Only
report admission within the same target is serial; unrelated targets and
ordinary work retain concurrency. At execution time, Rust atomically claims the
bounded inbox with the primary receipt. It reuses `host_turn_id` for companion
receipts, retaining the existing turn lifecycle rather than introducing a second
execution queue. Batches are limited to 64 reports and 96,000 serialized
UTF-8 bytes for merged envelopes. Legacy single messages retain their existing
send limit without truncation. Overflow remains pending.

`session.beginTurn` additively returns nullable `sessionMessageContent`, the
Host's post-claim body. Both Electron and headless runtime adapters persist and
send that body, not the earlier ledger snapshot. The primary result appears only
in the legacy top-level fields and keeps the enclosing message's Host origin;
`completions` holds only additional receipts with their original content and
Host-owned origins. This keeps each original result present exactly once after
model framing. A persisted wake also keeps its
buffered rows held through recovery; it does not grant unattended replay.

## Consequences

No schema, permission, process ownership or Plugin SDK change is required.
Existing primary receipt fields remain readable; new batching metadata is
additive. Equal text from independent executions is preserved. Normal user
messages, explicit task sends and per-message cancellation retain their own
paths. Host-linked `message` replies requesting no completion and carrying no
mandate are report data, not independent tasks, and join the bounded inbox.

Both automatic starts and each send-now attempt freeze a current Host-owned
batch before delivery. Only post-acceptance steering claims reuse the exact
snapshot; they do not absorb later arrivals. The internal `sessionReportBatch`
KV namespace keeps the projected body, companion IDs and carrying turn while
original ledger content stays immutable for result reads and idempotency.
Refusal consumes nothing; retries rebuild without cancelled members. Snapshot
cleanup follows cancellation, dispatch failure, settlement and recovery.
Provenance accepts the Host snapshot before or after the claim. Queue removal
notifications follow claiming, closing the re-admission window. Live steering
uses the same model framing as prompts and restored history, including the
primary source. Legacy unprepared steering claims only the primary.
A stopped/failed batch does not erase worker outcomes;
those remain on the original deliveries. Cancelling a running companion names
its actual carrying turn once, just as cancelling an owning delivery names its
own turn; Main still guards the exact active turn before interruption.

Verification uses isolated Rust lifecycle tests, Main admission/IPC tests,
RuntimeService actual-input assertions and the headless RPC scenario
`E2E-SESSION-busy-parent-batches-completion-results`. Real Desktop and paid model
acceptance are separate stages.
