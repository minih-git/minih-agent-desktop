# Session collaboration

Parent: [Host architecture](../../../../docs/spec/03-runtime/05-host-core-rust.md) · [Agent rules](../../../../AGENTS.md)

Host-owned delivery ledger, provenance and execution outcomes. Agent Host owns
execution admission; this module does not start a runtime.

| Member | Responsibility |
| --- | --- |
| `mod.rs` | Collaboration RPC facade, authenticated delivery construction and module exports. |
| `repository.rs` | Ledger row encoding, idempotent storage and bounded pending projections. |
| `schema.sql` | Collaboration links, delivery rows and identity indexes. |
| `settlement.rs` | Delivery claims, terminal settlement, cancellation and startup fencing. |
| `completion.rs` | Execution receipts, report eligibility, bounded target-only snapshots, atomic claims and buffered-wake recovery. |
| `provenance.rs` | Host-derived transcript origin and immutable replacement validation. |
| `projections.rs` | Session discovery, activity summaries and delivery-result reads. |
| `permissions.rs` | Delivery permission ceilings and target authorization. |
| `progress.rs` | Frozen mandates, structured progress reports and stage transitions. |
| `notices.rs` | Task-stage notices for stewards and the person. |
| `restart.rs` | Idempotent restart deliveries from interrupted tasks. |
| `reassign.rs` | Authorized delivery construction for reassigned tasks. |
| `task_api.rs` | Task mutation RPC and host-owned delivery binding. |
| `bots.rs` | Employee session creation and profile/configuration boundaries. |
| `norms.rs` | Team norms persistence and projection. |
| `tests.rs` | Delivery lifecycle, provenance, authorization and task integration coverage. |
| `completion_tests.rs` | Receipt grouping, batching, identities, errors, cancellation, recovery and bounds. |
| `batch_tests.rs` | Explicit report isolation, frozen steering membership, retry/cancellation and held recovery. |
| `steered_tests.rs` | Steering claims, carried delivery settlement and transcript persistence. |
| `reply_tests.rs` | Explicit final replies, progress and failure receipt semantics. |
| `slice6_tests.rs` | Employee profiles and team norms integration coverage. |

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
