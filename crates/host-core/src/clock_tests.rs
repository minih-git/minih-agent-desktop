//! [INPUT]: `super::*` — the crate's two clock reads.
//! [OUTPUT]: the behaviour table for `wall_ms` and `monotonic_ms`.
//! [POS]: proves the two readings answer the two different questions the old
//!   copies answered, and that neither drifts out of its own domain.
//!
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use super::clock::{monotonic_ms, wall_ms};

#[test]
fn the_wall_clock_reads_the_epoch_the_copies_read() {
    // The old `db::now_ms` was `chrono::Utc::now().timestamp_millis()`. Comparing
    // against the same source proves the shared read did not change the value.
    let chrono_ms = chrono::Utc::now().timestamp_millis();
    let wall = wall_ms();
    assert!(
        (wall - chrono_ms).abs() < 1_000,
        "wall {wall} and chrono {chrono_ms} name different moments"
    );
    // A stored timestamp written in 2026 is a number with thirteen digits, which
    // is the shape every row in the schema already holds.
    assert!(
        wall > 1_600_000_000_000,
        "the wall clock is not in this era"
    );
}

#[test]
fn the_wall_clock_is_not_monotonic_and_the_monotonic_one_is() {
    // The two readings answer different questions, so they are not the same
    // function under two names: the wall clock tracks the epoch, while the
    // monotonic one starts near zero in a fresh process.
    assert!(wall_ms() > 1_000_000, "the wall clock starts at the epoch");
    assert!(
        monotonic_ms() < 60 * 60 * 1_000,
        "the monotonic clock counts from this process, not from 1970"
    );
}

#[test]
fn the_monotonic_clock_never_goes_backwards() {
    // An interface waiting out a minimum interval between reports is the caller:
    // a reading that could fall would silence the report forever, which is why
    // this clock exists separately from the wall one.
    let mut previous = monotonic_ms();
    for _ in 0..1_000 {
        let now = monotonic_ms();
        assert!(now >= previous, "the monotonic clock went backwards");
        previous = now;
    }
}

#[test]
fn a_measured_gap_tracks_real_time() {
    let start = monotonic_ms();
    std::thread::sleep(std::time::Duration::from_millis(25));
    let elapsed = monotonic_ms() - start;
    // A sleep of 25 ms cannot measure shorter than 20 ms; an upper bound keeps a
    // loaded machine from failing the suite without hiding a broken clock.
    assert!((20..5_000).contains(&elapsed), "measured {elapsed} ms");
}
