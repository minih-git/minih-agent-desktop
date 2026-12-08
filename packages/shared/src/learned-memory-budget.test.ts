import { expect, it } from "vitest";
import {
  DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  learnedMemoryBudgetDay,
  learnedMemoryDailyTokenBudget,
  MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
} from "./learned-memory-budget.js";

it("declares the three numbers the Settings field and the jobs share", () => {
  expect(DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET).toBe(200_000);
  expect(MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET).toBe(5_000);
  expect(MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET).toBe(10_000_000);
});

it("spends the default when nothing usable is stored", () => {
  for (const value of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: value })).toBe(200_000);
  }
  expect(learnedMemoryDailyTokenBudget(null)).toBe(200_000);
  expect(learnedMemoryDailyTokenBudget(undefined)).toBe(200_000);
});

it("clamps a positive value up to the floor, never disables the feature", () => {
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 1 })).toBe(5_000);
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 4_999.9 })).toBe(5_000);
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 5_000 })).toBe(5_000);
});

it("clamps a value above the ceiling down, and floors the result", () => {
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 10_000_001 })).toBe(10_000_000);
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 123_456.9 })).toBe(123_456);
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: 10_000_000 })).toBe(10_000_000);
});

it("accepts a value the settings layer hands over as a string", () => {
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: "50000" })).toBe(50_000);
  expect(learnedMemoryDailyTokenBudget({ dailyTokenBudget: "nonsense" })).toBe(200_000);
});

it("keys a counter by the user's local calendar day", () => {
  expect(learnedMemoryBudgetDay(new Date(2026, 0, 2, 23, 59, 59))).toBe("2026-01-02");
  expect(learnedMemoryBudgetDay(new Date(2026, 11, 31, 0, 0, 0))).toBe("2026-12-31");
});
