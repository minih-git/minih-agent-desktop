/**
 * The learned-memory daily token budget, as one rule.
 *
 * `AppSettings.learnedMemory.dailyTokenBudget` is written by the Settings field,
 * but a stored value can also arrive from a configuration sync, an older
 * build, or a hand edit. Five places used to decide what such a value means,
 * and one of them clamped up while another used the raw number, so Settings
 * said "200,000, not exhausted" while the jobs stopped at 4,000.
 *
 * The rule below is the cost-safe one: the budget is what the user asked to
 * spend, bounded so a nonsense value can neither disable the feature nor run
 * away with the day's spend.
 */

/** Spend when no usable value is stored. */
export const DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET = 200_000;
/** The smallest budget the feature will honour, and the Settings field's floor. */
export const MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET = 5_000;
/** The largest budget any layer will honour. */
export const MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET = 10_000_000;

/** The stored learned-memory settings this module reads. */
export type LearnedMemoryBudgetSettings =
  | { dailyTokenBudget?: unknown }
  | null
  | undefined;

/**
 * The tokens one day may spend.
 *
 * Missing, non-finite or non-positive spends the default; a positive value
 * below the floor clamps up to it; a value above the ceiling clamps down; the
 * result floors. The same function answers the Settings display, the exhausted
 * check, and every background job, so the three cannot disagree.
 */
export function learnedMemoryDailyTokenBudget(
  learnedMemory: LearnedMemoryBudgetSettings,
): number {
  const stored = Number(learnedMemory?.dailyTokenBudget);
  if (!Number.isFinite(stored) || stored <= 0) return DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET;
  return Math.min(
    Math.max(Math.floor(stored), MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET),
    MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  );
}

/**
 * The accounting day a token counter is keyed by: the user's own local calendar
 * day, so the pause clears at their midnight rather than at UTC's.
 */
export function learnedMemoryBudgetDay(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
