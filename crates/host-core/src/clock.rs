//! [INPUT]: nothing.
//! [OUTPUT]: `wall_ms` (milliseconds since the Unix epoch) and `monotonic_ms`
//!   (milliseconds since this process first asked).
//! [POS]: the crate's only clock reads. Two questions need two answers: a stored
//!   timestamp or a wire deadline is wall time, while an interval an interface is
//!   waiting out is monotonic, because a wall clock can jump backwards and
//!   silence a report forever.
//!
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Milliseconds since the Unix epoch, for anything a later process or another
/// machine will read: a stored row, a wire timestamp, an approval deadline.
///
/// A system clock set before 1970 answers `0` rather than failing, which is what
/// every previous copy did.
pub(crate) fn wall_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// Milliseconds since the first call in this process, for measuring a gap.
///
/// The origin is the first call, not process start, so the value is meaningful
/// only as a difference between two readings — which is the only way a caller
/// uses it.
pub(crate) fn monotonic_ms() -> u64 {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    ORIGIN.get_or_init(Instant::now).elapsed().as_millis() as u64
}
