import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * One stored daily-token budget, one decision about what it spends.
 *
 * What is being pinned (B2): a stored value in (0, 5000) — reachable through a
 * config sync, an older build, or a hand edit, because the Settings field
 * refuses it — was clamped UP to 5,000 by the renderer for display but used
 * as-is by all four background jobs. The Settings page therefore said
 * "budget 200,000, not exhausted" while the jobs stopped at 4,000.
 *
 * This suite pins the shared clamp and every consumer of it.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  learnedMemoryDailyTokenBudget,
  learnedMemoryBudgetDay,
  DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
} = await import("../../../packages/shared/src/learned-memory-budget.ts");
const { dailyTokenBudget, extractionPaused } = await import(
  "../src/lib/learned-memory-extraction.ts"
);

const BOUNDS = {
  default: DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  min: MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  max: MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
};

const SETTINGS = (dailyTokenBudget) => ({ learnedMemory: { learn: true, model: "p1/m1", dailyTokenBudget } });

test("the shared clamp owns the three numbers the renderer used to declare", () => {
  assert.deepEqual(BOUNDS, { default: 200_000, min: 5_000, max: 10_000_000 });
});

test("missing, non-finite or non-positive spends the default", () => {
  for (const value of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 0, -1, "abc"]) {
    assert.equal(learnedMemoryDailyTokenBudget({ dailyTokenBudget: value }), 200_000, String(value));
  }
  assert.equal(learnedMemoryDailyTokenBudget(undefined), 200_000);
});

test("a value in (0, 5000) clamps up, which is the Settings promise", () => {
  assert.equal(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 1 }), 5_000);
  assert.equal(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 4_999 }), 5_000);
  assert.equal(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 5_000 }), 5_000);
});

test("a value above the ceiling clamps down, and the result floors", () => {
  assert.equal(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 10_000_001 }), 10_000_000);
  assert.equal(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 123_456.9 }), 123_456);
});

test("the renderer and the shared module agree on every stored value", () => {
  for (const value of [undefined, 0, -5, 1, 4_999, 5_000, 200_000, 9_999_999, 50_000_000, Number.NaN]) {
    assert.equal(
      dailyTokenBudget(SETTINGS(value)),
      learnedMemoryDailyTokenBudget({ dailyTokenBudget: value }),
      `budget ${String(value)}`,
    );
  }
});

test("the renderer's exhausted check uses the clamped budget, not 200,000", () => {
  // 4,000 stored. Before the fix the Settings page read 200,000 and never said
  // "paused"; the four jobs spent 4,000. Now both say 5,000.
  const today = learnedMemoryBudgetDay(new Date());
  assert.equal(dailyTokenBudget(SETTINGS(4_000)), 5_000);
  assert.equal(extractionPaused({ day: today, tokens: 4_999 }, SETTINGS(4_000), today), false);
  assert.equal(extractionPaused({ day: today, tokens: 5_000 }, SETTINGS(4_000), today), true);
  // A counter from an earlier day reads as unspent, which is why the day key is
  // part of the same rule.
  assert.equal(extractionPaused({ day: "2000-01-01", tokens: 9_999_999 }, SETTINGS(4_000), today), false);
});

test("the accounting day is the user's local calendar day, zero-padded", () => {
  assert.equal(learnedMemoryBudgetDay(new Date(2026, 0, 2, 23, 59)), "2026-01-02");
  assert.equal(learnedMemoryBudgetDay(new Date(2026, 11, 31, 0, 0)), "2026-12-31");
});
