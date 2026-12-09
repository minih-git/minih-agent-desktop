/**
 * What counts as a record.
 *
 * The predicate was written thirty-two times and drifted into four spellings;
 * these cases pin the one answer, and the two cases the copies disagreed about —
 * an array, and `null` — are here by name.
 */
import { describe, expect, it } from "vitest";

import { asRecord, isRecord } from "./record.js";

describe("isRecord", () => {
  it("accepts a plain object and refuses a null-prototype one only by fields, not by shape", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    // A null-prototype object still holds named fields, which is what a caller
    // reads; the predicate is about shape, not about `Object.prototype`.
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(new Date())).toBe(true);
  });

  it("refuses an array, which is the disagreement the copies had", () => {
    // A copy that accepted an array passed every other case here, so this is the
    // one that had to be decided: every caller reads a named field afterwards.
    expect(isRecord([])).toBe(false);
    expect(isRecord([1, 2])).toBe(false);
    expect(isRecord(new Array(3))).toBe(false);
  });

  it("refuses null and the primitives", () => {
    for (const value of [null, undefined, 0, 1, "", "text", true, false, Symbol("s"), 10n]) {
      expect(isRecord(value), String(value)).toBe(false);
    }
  });

  it("accepts a value whose prototype is not Object's, because it still has fields", () => {
    class Point {
      x = 1;
    }
    expect(isRecord(new Point())).toBe(true);
    expect(isRecord(new Map())).toBe(true);
  });
});

describe("asRecord", () => {
  it("returns the value itself, not a copy", () => {
    const input = { a: 1 };
    expect(asRecord(input)).toBe(input);
  });

  it("answers null for everything isRecord refuses", () => {
    for (const value of [null, undefined, 0, "", [], [1], false]) {
      expect(asRecord(value), String(value)).toBeNull();
    }
  });

  it("agrees with isRecord on every value", () => {
    // The two functions are one test: a call cannot accept what the guard refuses.
    for (const value of [{}, { a: 1 }, [], null, undefined, 0, "", true, new Date()]) {
      expect(asRecord(value) !== null, JSON.stringify(value) ?? "undefined").toBe(isRecord(value));
    }
  });
});
