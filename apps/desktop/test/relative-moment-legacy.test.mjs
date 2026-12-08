// A fixed zone keeps the absolute-date assertions stable on any machine.
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const NOW = Date.parse("2026-01-02T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const at = (offsetMs) => new Date(NOW + offsetMs).toISOString();

/*
 * The three formatters batch 9 deleted, copied from `github/main` verbatim apart
 * from the injected clock. Each is the behaviour its surface had, so comparing
 * them against the canonical call proves the migration kept what the user saw.
 *
 * A difference is only legitimate where the batch changed the rule on purpose,
 * and each such case is asserted separately below rather than hidden here.
 */

/** `NotificationRow.tsx` @ github/main, with `now` injected. */
function legacyNotificationRow(value, locale, justNow, now) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return justNow;
  const delta = timestamp - now;
  const absoluteDelta = Math.abs(delta);
  if (absoluteDelta < 45_000) return justNow;
  try {
    const formatter = new Intl.RelativeTimeFormat(locale || undefined, { numeric: "auto" });
    if (absoluteDelta < 60 * MINUTE) return formatter.format(Math.round(delta / MINUTE), "minute");
    if (absoluteDelta < 24 * HOUR) return formatter.format(Math.round(delta / HOUR), "hour");
    if (absoluteDelta < WEEK) return formatter.format(Math.round(delta / DAY), "day");
    return new Intl.DateTimeFormat(locale || undefined, {
      month: "short",
      day: "numeric",
      year: new Date(timestamp).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
    }).format(timestamp);
  } catch {
    return justNow;
  }
}

/** `scheduled-format.ts` @ github/main. */
function legacyScheduled(value, now, locale) {
  if (!value) return "";
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return "";
  const delta = parsed - now;
  const magnitude = Math.abs(delta);
  const formatMoment = () =>
    new Intl.DateTimeFormat(locale || undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(parsed);
  if (magnitude >= WEEK) return formatMoment();
  try {
    const relative = new Intl.RelativeTimeFormat(locale || undefined, { numeric: "auto" });
    if (magnitude < MINUTE) return relative.format(Math.round(delta / 1000), "second");
    if (magnitude < HOUR) return relative.format(Math.round(delta / MINUTE), "minute");
    if (magnitude < DAY) return relative.format(Math.round(delta / HOUR), "hour");
    return relative.format(Math.round(delta / DAY), "day");
  } catch {
    return formatMoment();
  }
}

/** `project-archive.ts` @ github/main, with `now` injected. */
function legacyFormatUpdated(ts, locale, neverLabel, now) {
  if (!ts) return neverLabel;
  try {
    const elapsed = now - ts;
    const minutes = Math.round(elapsed / MINUTE);
    if (minutes < 60 * 24 * 7) {
      const rtf = new Intl.RelativeTimeFormat(locale || undefined, { numeric: "auto" });
      if (minutes < 60) return rtf.format(-Math.max(minutes, 0), "minute");
      if (minutes < 60 * 24) return rtf.format(-Math.round(minutes / 60), "hour");
      return rtf.format(-Math.round(minutes / (60 * 24)), "day");
    }
    const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
    return new Intl.DateTimeFormat(locale || undefined, {
      month: "short",
      day: "numeric",
      year: sameYear ? undefined : "numeric",
    }).format(new Date(ts));
  } catch {
    return neverLabel;
  }
}

const LOCALES = ["en", "zh-CN", "de"];

/**
 * Gaps a copy may be handed without leaving the range it was written for.
 *
 * Every exact half-step is filtered out by `sampledGaps` below: the three copies
 * rounded the signed gap, so a half-step past the clock read one smaller while
 * the same gap ahead of it read one larger. The canonical rule rounds the size of
 * the gap instead, and difference 1 below records that one deliberate change.
 */
const GAPS = [
  0, 1_000, 30_000, 44_000, 45_000, 46_000, 59_000, 60_000, 61_000,
  5 * MINUTE, 45 * MINUTE, 59 * MINUTE, 60 * MINUTE, 61 * MINUTE,
  3 * HOUR, 23 * HOUR, 24 * HOUR, 25 * HOUR, 36 * HOUR, 6 * DAY, 6.9 * DAY,
];

async function loadCanonical() {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const module = await server.ssrLoadModule("/src/lib/relative-moment.ts");
  await server.close();
  return module.formatRelativeMoment;
}

/** The unit a gap is counted in, mirroring the formatter's own ladder. */
function unitOf(gap) {
  const magnitude = Math.abs(gap);
  if (magnitude < HOUR) return MINUTE;
  if (magnitude < DAY) return HOUR;
  return DAY;
}

/** Whether a gap is an exact half of the unit that counts it. */
function isHalfStep(gap) {
  const counted = Math.abs(gap) / unitOf(gap);
  return Math.abs(counted % 1) === 0.5;
}

/**
 * Every sampled gap whose distance from the clock is under a week — the range
 * all three copies described with a count, where their wording must agree.
 * Exact half-steps are left to difference 1, which asserts the new reading.
 */
function sampledGaps() {
  return [...GAPS, ...GAPS.map((gap) => -gap)].filter(
    (gap) => Math.abs(gap) < WEEK && !isHalfStep(gap),
  );
}

test("the notification row reads exactly as it did, gap for gap", async () => {
  const formatRelativeMoment = await loadCanonical();
  for (const locale of LOCALES) {
    for (const gap of sampledGaps().filter((value) => value < 0)) {
      const value = at(gap);
      assert.equal(
        formatRelativeMoment(value, NOW, { locale, justNow: "JUST", fallback: "JUST" }),
        legacyNotificationRow(value, locale, "JUST", NOW),
        `${locale} at ${gap} ms`,
      );
    }
  }
});

test("the schedule reads exactly as it did, gap for gap", async () => {
  const formatRelativeMoment = await loadCanonical();
  for (const locale of LOCALES) {
    for (const gap of sampledGaps()) {
      const value = at(gap);
      assert.equal(
        formatRelativeMoment(value, NOW, {
          locale,
          smallestUnit: "second",
          absolute: "date-and-time",
        }),
        legacyScheduled(value, NOW, locale),
        `${locale} at ${gap} ms`,
      );
    }
  }
});

test("the archive row reads exactly as it did for a past moment", async () => {
  const formatRelativeMoment = await loadCanonical();
  for (const locale of LOCALES) {
    for (const gap of GAPS) {
      const ts = NOW - gap;
      assert.equal(
        formatRelativeMoment(ts, NOW, { locale, pastOnly: true, fallback: "NEVER" }),
        legacyFormatUpdated(ts, locale, "NEVER", NOW),
        `${locale} at -${gap} ms`,
      );
    }
  }
});

test("the archive row keeps its never-label for a value that is not a moment", async () => {
  const formatRelativeMoment = await loadCanonical();
  for (const value of [undefined, 0]) {
    assert.equal(
      formatRelativeMoment(value, NOW, { locale: "en", pastOnly: true, fallback: "NEVER" }),
      legacyFormatUpdated(value, "en", "NEVER", NOW),
      `${String(value)} has no moment to describe`,
    );
  }
});

test("the notification row keeps its own word for a value that is not a moment", async () => {
  const formatRelativeMoment = await loadCanonical();
  assert.equal(legacyNotificationRow("not-a-date", "en", "JUST", NOW), "JUST");
  assert.equal(formatRelativeMoment("not-a-date", NOW, { locale: "en", fallback: "JUST" }), "JUST");
});

/*
 * The deliberate differences. Each is a rule the batch unified on purpose: the
 * three copies disagreed, one of them had to lose, and this records which.
 */

test("difference 1: a half-step count now rounds away from the clock on both sides", async () => {
  const formatRelativeMoment = await loadCanonical();
  // Each of the three copies rounded the signed gap, so a past 90 s read
  // "1 minute ago" while a future 90 s read "in 2 minutes". The canonical rule
  // rounds the size of the gap, so both read 2 — the count a reader expects
  // from "90 seconds", and never the "60 minutes" the old minute branch could
  // reach before stepping up.
  const past = at(-90_000);
  const ahead = at(90_000);
  assert.equal(legacyNotificationRow(past, "en", "JUST", NOW), "1 minute ago");
  assert.equal(formatRelativeMoment(past, NOW, { locale: "en", fallback: "JUST" }), "2 minutes ago");
  assert.equal(formatRelativeMoment(ahead, NOW, { locale: "en", smallestUnit: "second" }), "in 2 minutes");
  assert.equal(legacyScheduled(past, NOW, "en"), "1 minute ago");
  assert.equal(legacyScheduled(ahead, NOW, "en"), "in 2 minutes");

  // The same half-step at the hour: a past 90 minutes now reads "2 hours",
  // which the schedule and the archive already said and the row did not.
  const ninetyMinutes = at(-90 * MINUTE);
  assert.equal(legacyNotificationRow(ninetyMinutes, "en", "JUST", NOW), "1 hour ago");
  assert.equal(formatRelativeMoment(ninetyMinutes, NOW, { locale: "en" }), "2 hours ago");
  assert.equal(legacyFormatUpdated(NOW - 90 * MINUTE, "en", "NEVER", NOW), "2 hours ago");
});
test("difference 2: a moment past a week keeps the schedule's own reading", async () => {
  const formatRelativeMoment = await loadCanonical();
  const value = at(8 * DAY);
  // `dateStyle: "medium"` always prints the year, which is the schedule's
  // reading and stays exactly as it was.
  assert.equal(legacyScheduled(value, NOW, "en"), "Jan 10, 2026, 12:00 PM");
  assert.equal(
    formatRelativeMoment(value, NOW, { locale: "en", absolute: "date-and-time" }),
    "Jan 10, 2026, 12:00 PM",
  );
  // A row reads the short date instead, and drops a year the reader already
  // knows — the option the schedule turns off.
  assert.equal(formatRelativeMoment(value, NOW, { locale: "en" }), "Jan 10");
});

test("difference 3: a moment ahead of a past-only surface reads as now", async () => {
  const formatRelativeMoment = await loadCanonical();
  const ts = NOW + 30_000;
  // The archive clamped at zero minutes and printed "this minute" through
  // `Math.max`; the canonical rule clamps at the clock and lands on the same
  // phrase, because a count of zero is what "now" means to a minute count.
  assert.equal(legacyFormatUpdated(ts, "en", "NEVER", NOW), "this minute");
  assert.equal(
    formatRelativeMoment(ts, NOW, { locale: "en", pastOnly: true, fallback: "NEVER" }),
    "this minute",
  );
});

test("difference 4: an unusable value keeps the surface's own word", async () => {
  const formatRelativeMoment = await loadCanonical();
  // The schedule's copy returned the empty string for anything unusable, and it
  // still does, because that surface passes no fallback.
  assert.equal(legacyScheduled(null, NOW, "en"), "");
  assert.equal(formatRelativeMoment(null, NOW, { locale: "en" }), "");
  assert.equal(legacyScheduled("not-a-date", NOW, "en"), "");
  assert.equal(formatRelativeMoment("not-a-date", NOW, { locale: "en" }), "");
});
