// A fixed zone keeps the absolute-date assertions stable on any machine: the
// renderer builds these phrases in the user's zone, and this test pins the rule,
// not the machine's zone.
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const NOW = Date.parse("2026-01-02T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const at = (offsetMs) => new Date(NOW + offsetMs).toISOString();

async function loadModule() {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const module = await server.ssrLoadModule("/src/lib/relative-moment.ts");
  await server.close();
  return module;
}

test("one just-now rule: the caller's word under 45 s, a count from 45 s", async () => {
  const { formatRelativeMoment } = await loadModule();

  // 44 s is the last gap that still reads as the caller's own word; from 45 s
  // the count speaks, and rounding makes its first value one minute.
  assert.equal(formatRelativeMoment(at(-44_000), NOW, { locale: "en", justNow: "Just now" }), "Just now");
  assert.equal(formatRelativeMoment(at(-45_000), NOW, { locale: "en", justNow: "Just now" }), "1 minute ago");
  assert.equal(
    formatRelativeMoment(at(44_000), NOW, { locale: "en", justNow: "Just now" }),
    "Just now",
    "the window is symmetric: a moment this close is now, whichever side it sits on",
  );

  // No phrase supplied means no window: the count starts at the smallest unit,
  // so a gap under half of one still reads as this one.
  assert.equal(formatRelativeMoment(at(-20_000), NOW, { locale: "en" }), "this minute");
  assert.equal(formatRelativeMoment(at(-30_000), NOW, { locale: "en" }), "1 minute ago");
  assert.equal(formatRelativeMoment(at(-12_000), NOW, { locale: "en", smallestUnit: "second" }), "12 seconds ago");
  assert.equal(formatRelativeMoment(at(-1_000), NOW, { locale: "en", smallestUnit: "second" }), "1 second ago");
});

test("counts round, so a gap never reads as the unit below it", async () => {
  const { formatRelativeMoment } = await loadModule();

  assert.equal(formatRelativeMoment(at(-65_000), NOW, { locale: "en" }), "1 minute ago");
  assert.equal(formatRelativeMoment(at(-90_000), NOW, { locale: "en" }), "2 minutes ago");
  assert.equal(formatRelativeMoment(at(-90 * MINUTE), NOW, { locale: "en" }), "2 hours ago");
  assert.equal(formatRelativeMoment(at(-36 * HOUR), NOW, { locale: "en" }), "2 days ago");
  assert.equal(formatRelativeMoment(at(95 * MINUTE), NOW, { locale: "en" }), "in 2 hours");
  assert.equal(formatRelativeMoment(at(3 * DAY), NOW, { locale: "en" }), "in 3 days");
});

test("the unit steps up at each boundary, never mixing two units", async () => {
  const { formatRelativeMoment } = await loadModule();

  assert.equal(formatRelativeMoment(at(-59_000), NOW, { locale: "en", smallestUnit: "second" }), "59 seconds ago");
  assert.equal(formatRelativeMoment(at(-59_500), NOW, { locale: "en", smallestUnit: "second" }), "1 minute ago");
  assert.equal(formatRelativeMoment(at(-59 * MINUTE), NOW, { locale: "en" }), "59 minutes ago");
  assert.equal(formatRelativeMoment(at(-59.5 * MINUTE), NOW, { locale: "en" }), "1 hour ago");
  assert.equal(formatRelativeMoment(at(-23 * HOUR), NOW, { locale: "en" }), "23 hours ago");
  assert.equal(
    formatRelativeMoment(at(-23.5 * HOUR), NOW, { locale: "en" }),
    "yesterday",
    "a count that rounds up to a whole day is that day, which the locale words as one",
  );
});

test("past a week the phrase becomes the date, in the caller's locale", async () => {
  const { formatRelativeMoment } = await loadModule();

  assert.equal(
    formatRelativeMoment(at(-7 * DAY), NOW, { locale: "en" }),
    "Dec 26, 2025",
    "beyond a week a count is unconvertible, so the date answers instead",
  );
  assert.equal(
    formatRelativeMoment("2026-02-11T12:00:00Z", NOW, { locale: "en" }),
    "Feb 11",
    "the year is only worth printing when it is not this one",
  );
  assert.equal(formatRelativeMoment("2025-01-05T12:00:00Z", NOW, { locale: "zh-CN" }), "2025年1月5日");
});

test("with the clock the answer, the absolute reading carries the time", async () => {
  const { formatRelativeMoment } = await loadModule();

  assert.equal(
    formatRelativeMoment(at(9 * DAY), NOW, { locale: "en", absolute: "date-and-time", smallestUnit: "second" }),
    "Jan 11, 2026, 12:00 PM",
  );
});

test("a past-only surface clamps a moment ahead of the clock to the clock", async () => {
  const { formatRelativeMoment } = await loadModule();

  assert.equal(formatRelativeMoment(at(30_000), NOW, { locale: "en", pastOnly: true }), "this minute");
  assert.equal(formatRelativeMoment(at(2 * HOUR), NOW, { locale: "en", pastOnly: true }), "this minute");
  assert.equal(
    formatRelativeMoment(at(2 * HOUR), NOW, { locale: "en", pastOnly: true, smallestUnit: "second" }),
    "now",
    "the clamp lands on zero, which the smallest unit words as now",
  );
  assert.equal(
    formatRelativeMoment(at(-2 * HOUR), NOW, { locale: "en", pastOnly: true }),
    "2 hours ago",
    "clamping never moves an ordinary past value",
  );
});

test("a value that is not a moment reads as the caller's fallback", async () => {
  const { formatRelativeMoment } = await loadModule();

  for (const value of [null, undefined, "", "not-a-date", Number.NaN, 0]) {
    assert.equal(
      formatRelativeMoment(value, NOW, { locale: "en", fallback: "Never" }),
      "Never",
      `${String(value)} is not a moment`,
    );
  }
  // The default fallback is empty, so a surface with no word for "never" renders
  // nothing rather than "Invalid Date".
  assert.equal(formatRelativeMoment(null, NOW, { locale: "en" }), "");
  // A `Date` is a moment like any other.
  assert.equal(formatRelativeMoment(new Date(NOW - 3 * HOUR), NOW, { locale: "en" }), "3 hours ago");
});

test("both locales word the same gap from the same rule", async () => {
  const { formatRelativeMoment } = await loadModule();

  assert.equal(formatRelativeMoment(at(-5 * MINUTE), NOW, { locale: "zh-CN" }), "5分钟前");
  assert.equal(formatRelativeMoment(at(5 * MINUTE), NOW, { locale: "zh-CN", smallestUnit: "second" }), "5分钟后");
  assert.equal(formatRelativeMoment(at(-20_000), NOW, { locale: "zh-CN" }), "此刻");
});
