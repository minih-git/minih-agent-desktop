/**
 * One relative moment, one wording.
 *
 * [INPUT]: a timestamp (ISO text, epoch milliseconds, or `Date`), the moment to
 *   compare against — injected, so a test never races the clock — and the
 *   options a surface actually needs.
 * [OUTPUT]: `formatRelativeMoment` and `RelativeMomentOptions`.
 * [POS]: the renderer's only relative-time formatter. Three surfaces carried
 *   their own copy and disagreed about the "just now" window, the smallest unit
 *   they would count, and whether a future value is describable at all:
 *   `components/NotificationRow.tsx` said the translated "just now" under 45 s
 *   and dropped straight to minutes, `features/scheduled/scheduled-format.ts`
 *   counted seconds from zero and read a date with its clock, and
 *   `lib/project-archive.ts` read "this minute" for anything under 30 s and
 *   refused to describe the future. `test/relative-moment.test.mjs` pins the
 *   single rule these three now share.
 *
 * `apps/remote-web` keeps its own formatter: it is a separate app with a
 * different contract (compact "5m"/"2h" tokens, no locale, no future
 * direction), so folding it in would change its visible output for no gain.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** A unit a count can use. */
type Unit = "second" | "minute" | "hour" | "day";

/** One of a unit, in milliseconds. */
const UNIT_MS: Record<Unit, number> = {
  second: 1_000,
  minute: MINUTE_MS,
  hour: HOUR_MS,
  day: DAY_MS,
};

/** How many of a unit fill the next one; `day` has nothing above it. */
const UNIT_FILLS: Record<Unit, number | undefined> = {
  second: 60,
  minute: 60,
  hour: 24,
  day: undefined,
};

/** The next unit up; `day` is its own ceiling. */
const NEXT_UNIT: Record<Unit, Unit> = {
  second: "minute",
  minute: "hour",
  hour: "day",
  day: "day",
};

/**
 * Under this gap a count would read "0 minutes ago", which tells the reader less
 * than the surface's own word for "now". This is the single just-now rule: a
 * caller either supplies the phrase and gets this window, or supplies none and
 * gets a count from its smallest unit.
 */
const JUST_NOW_MS = 45_000;

/** How a caller wants the phrase to differ from the default. */
export type RelativeMomentOptions = {
  /** A BCP 47 tag. Absent means the runtime's default locale. */
  locale?: string;
  /**
   * The phrase for a gap under 45 s. Absent means no window: the call counts
   * from `smallestUnit` instead, which is what a live countdown needs.
   */
  justNow?: string;
  /**
   * The finest unit a count may use. The default `"minute"` keeps a row from
   * announcing that something happened 12 seconds ago; `"second"` is for a
   * schedule's next run, where the countdown is the point.
   */
  smallestUnit?: "second" | "minute";
  /**
   * Whether only the past is describable. A surface that shows things that
   * already happened passes `true`, so a moment ahead of the clock reads as the
   * current instant instead of a countdown it never intended to show.
   */
  pastOnly?: boolean;
  /**
   * How the absolute reading past a week is rendered. `"date"` is a row's
   * `Jan 5, 2026`; `"date-and-time"` is a next run's `Jan 5, 2026, 9:05 AM`,
   * where the clock is the answer, not the day.
   */
  absolute?: "date" | "date-and-time";
  /** What an absent or unusable value reads as. Defaults to the empty string. */
  fallback?: string;
};

/**
 * The phrase for one moment, relative to `now`.
 *
 * Past a week the reading becomes an absolute moment so a value three weeks out
 * never reads as a countdown nobody can convert. The unit chosen is the largest
 * one that still describes the gap, and the count is the nearest whole number of
 * it — rounded, never floored, so 90 minutes reads "2 hours ago" rather than
 * "1 hour ago". A count that rounds up to a whole next unit steps up, so no call
 * ever says "60 minutes" or "24 hours".
 *
 * A value that is not a positive finite timestamp (a missing one, an
 * unparseable string, or the `0` a store writes for "never") is not a moment and
 * reads as `fallback`.
 */
export function formatRelativeMoment(
  value: string | number | Date | null | undefined,
  now: number,
  options: RelativeMomentOptions = {},
): string {
  const fallback = options.fallback ?? "";
  const timestamp = toUtcMillis(value);
  if (timestamp === null) {
    return fallback;
  }
  const raw = timestamp - now;
  // A `pastOnly` surface clamps a moment ahead of the clock to the clock itself,
  // so a value slightly ahead lands on a count of zero — the "this minute" it
  // showed before this batch — instead of a countdown it never meant to show.
  const delta = options.pastOnly && raw > 0 ? 0 : raw;
  // Past a week a count is unconvertible, so the moment itself answers. The
  // clamp does not apply here: a date is a date on either side of the clock.
  if (Math.abs(raw) >= WEEK_MS) {
    return absoluteMoment(timestamp, now, options, fallback);
  }
  if (options.justNow !== undefined && Math.abs(delta) < JUST_NOW_MS) {
    return options.justNow;
  }
  const phase = phaseOf(delta, options.smallestUnit ?? "minute");
  return relativePhase(phase, options.locale, fallback);
}

/** The unit and count a gap reads as. */
function phaseOf(delta: number, smallestUnit: "second" | "minute"): Phase {
  const magnitude = Math.abs(delta);
  let unit: Unit =
    magnitude >= DAY_MS
      ? "day"
      : magnitude >= HOUR_MS
        ? "hour"
        : magnitude >= MINUTE_MS
          ? "minute"
          : smallestUnit;
  let count = countOf(delta, unit);
  // Rounding can land on a whole next unit ("60 seconds", "24 hours"), which the
  // next unit says in one word. One step suffices: rounding adds under half a
  // unit, so it can never also fill the unit above that.
  const fills = UNIT_FILLS[unit];
  if (fills !== undefined && Math.abs(count) >= fills) {
    unit = NEXT_UNIT[unit];
    count = countOf(delta, unit);
  }
  return { count, unit };
}

/**
 * A whole number of `unit` for a signed gap.
 *
 * The rounding is on the magnitude, so a gap and its mirror read the same size:
 * 90 minutes is "2 hours" in either direction. Rounding the signed gap instead
 * would make a past 90 minutes read "1 hour", because JavaScript rounds a
 * half-step toward positive infinity — a reading the project archive already
 * avoided and no surface should adopt.
 */
function countOf(delta: number, unit: Unit): number {
  const rounded = Math.round(Math.abs(delta) / UNIT_MS[unit]);
  return delta < 0 ? -rounded : rounded;
}

/** A count with the unit it was counted in. */
type Phase = { count: number; unit: Unit };

/** The count in its unit, as the locale words it. */
function relativePhase(phase: Phase, locale: string | undefined, fallback: string): string {
  try {
    return new Intl.RelativeTimeFormat(locale || undefined, { numeric: "auto" }).format(
      phase.count,
      phase.unit,
    );
  } catch {
    return fallback;
  }
}

/** A moment as epoch milliseconds, or `null` when it is not a usable value. */
function toUtcMillis(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const timestamp =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

/** Beyond a week: the moment itself, without the year when it is this year. */
function absoluteMoment(
  timestamp: number,
  now: number,
  options: RelativeMomentOptions,
  fallback: string,
): string {
  try {
    if (options.absolute === "date-and-time") {
      return new Intl.DateTimeFormat(options.locale || undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(timestamp);
    }
    const sameYear = new Date(timestamp).getFullYear() === new Date(now).getFullYear();
    return new Intl.DateTimeFormat(options.locale || undefined, {
      month: "short",
      day: "numeric",
      year: sameYear ? undefined : "numeric",
    }).format(timestamp);
  } catch {
    return fallback;
  }
}
