import assert from "node:assert/strict";
import test from "node:test";

/*
 * The canonical-implementation guard, proven on fixtures.
 *
 * The point of this suite is the failure direction: a violation must be caught,
 * and an allow entry must cover the paths it names and nothing else. A guard
 * that only passes is indistinguishable from no guard.
 *
 * Batch 13 made an allow entry narrower in one direction (it may name a `match`
 * pattern, exempting only the lines it describes) and stricter in the other (an
 * entry that exempts nothing fails). Both directions are pinned here.
 */

const { findDeadAllows, findViolations, renderTable, SCAN_PATHSPECS } = await import(
  "../scripts/check-canonical-implementations.mjs"
);

const concept = {
  id: "concept",
  concept: "A concept",
  canonical: "packages/shared/src/concept.ts",
  exports: ["readConcept"],
  rule: "One reader.",
  patterns: [
    { regex: "data\\?\\.errorCode", message: "read it with the canonical reader" },
    { regex: "\\bfunction readConceptByHand\\s*\\(", message: "do not declare a second reader" },
  ],
  allow: [{ glob: "packages/shared/src/concept.ts", reason: "the canonical module" }],
};

const sources = {
  "packages/shared/src/concept.ts": "export const x = value.data?.errorCode;\n",
  "apps/desktop/src/clean.ts": "export const value = 1;\n",
  "apps/desktop/src/violating.ts": "const code = error.data?.errorCode;\nfunction readConceptByHand(e) {}\n",
  "apps/desktop/src/nested/deep/violating.ts": "const code = error?.data?.errorCode;\n",
};

const readFile = (path) => {
  assert.ok(path in sources, `fixture reads an unexpected file: ${path}`);
  return sources[path];
};

test("the scan covers every source root, including the Rust crate", () => {
  // A concept whose canonical home is Rust is only guarded if the scan reaches
  // `crates/`; the host RPC error table is exactly such a concept.
  assert.deepEqual([...SCAN_PATHSPECS], ["apps", "packages", "crates"]);
});

test("a hand-written reader outside the canonical module fails", () => {
  const violations = findViolations([concept], Object.keys(sources), readFile);
  const files = violations.map((violation) => violation.file);
  assert.ok(files.includes("apps/desktop/src/violating.ts"), "a top-level violation must fail");
  assert.ok(files.includes("apps/desktop/src/nested/deep/violating.ts"), "a nested violation must fail");
  assert.equal(violations.filter((violation) => violation.file === "apps/desktop/src/violating.ts").length, 2);
  assert.equal(violations.some((violation) => violation.file === "apps/desktop/src/clean.ts"), false);
});

test("an allowed path passes", () => {
  const violations = findViolations([concept], ["packages/shared/src/concept.ts"], readFile);
  assert.deepEqual(violations, []);
});

test("a violation reports the file, the line, and the message", () => {
  const [violation] = findViolations([concept], ["apps/desktop/src/violating.ts"], readFile);
  assert.equal(violation.concept, "concept");
  assert.equal(violation.line, 1);
  assert.equal(violation.message, "read it with the canonical reader");
  assert.equal(violation.text, "const code = error.data?.errorCode;");
});

test("no find pattern matches a clean tree", () => {
  assert.deepEqual(findViolations([concept], ["apps/desktop/src/clean.ts"], readFile), []);
});

test("the generated table names the canonical module, its exports, and every allow reason", () => {
  const table = renderTable([concept]);
  assert.match(table, /## concept: A concept/);
  assert.match(table, /Canonical module: `packages\/shared\/src\/concept\.ts`/);
  assert.match(table, /`readConcept`/);
  assert.match(table, /packages\/shared\/src\/concept\.ts` — the canonical module/);
  assert.match(table, /`data\\\?\\\.errorCode` — read it with the canonical reader/);
});

/** A concept whose whole-file allow covers a file that also holds a fresh copy. */
const scopedConcept = {
  ...concept,
  allow: [
    {
      glob: "apps/desktop/src/scoped.ts",
      match: "ALLOWED_SITE",
      reason: "one named line, not the whole file",
    },
  ],
};

const scopedSources = {
  // The allowed line trips a pattern; the second line is a new copy in the same
  // file and must fail, which a whole-file allow could never see.
  "apps/desktop/src/scoped.ts": [
    "const allowed = ALLOWED_SITE.data?.errorCode;",
    "const fresh = error.data?.errorCode;",
  ].join("\n"),
};

const readScoped = (path) => {
  assert.ok(path in scopedSources, `fixture reads an unexpected file: ${path}`);
  return scopedSources[path];
};

test("a match-scoped allow exempts the lines it names and nothing else in the file", () => {
  const violations = findViolations([scopedConcept], ["apps/desktop/src/scoped.ts"], readScoped);
  assert.equal(violations.length, 1, JSON.stringify(violations));
  assert.equal(violations[0].line, 2, "the new copy on line 2 must still fail");
  assert.equal(violations[0].text, "const fresh = error.data?.errorCode;");
});

test("a whole-file allow still exempts every violating line in that file", () => {
  const whole = { ...concept, allow: [{ glob: "apps/desktop/src/scoped.ts", reason: "the whole file" }] };
  assert.deepEqual(findViolations([whole], ["apps/desktop/src/scoped.ts"], readScoped), []);
});

test("a whole-file allow over a file with no violation is dead", () => {
  // The case the check could not see before: the exemption's call site was
  // rewritten long ago, so the entry exempts nothing and still reads like a
  // decision. `the file still exists` is not evidence that anything needs it.
  const clean = {
    ...concept,
    allow: [{ glob: "apps/desktop/src/clean.ts", reason: "the whole file" }],
  };
  const found = findDeadAllows([clean], ["apps/desktop/src/clean.ts"], readFile);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0].entry.glob, "apps/desktop/src/clean.ts");
});

test("the canonical module and a behaviour table are marked, and are exempt from deadness", () => {
  // Neither is an exemption from a duplicate: one is where the concept lives and
  // the other is the table that defines it. Both are marked explicitly, so the
  // reader can tell them from an exemption that lost its call site.
  const marked = {
    ...concept,
    allow: [
      { glob: "apps/desktop/src/canonical.ts", canonical: true, reason: "the concept lives here" },
      { glob: "apps/desktop/src/behaviour.test.ts", tests: true, reason: "the behaviour table" },
    ],
  };
  const sources = {
    "apps/desktop/src/canonical.ts": "export const value = 1;\n",
    "apps/desktop/src/behaviour.test.ts": "it('works', () => expect(1).toBe(1));\n",
  };
  const read = (path) => sources[path];
  assert.deepEqual(findDeadAllows([marked], Object.keys(sources), read), []);
});

test("an unmarked entry that matches nothing can never be excused by existing alone", () => {
  // Whatever else changes, an entry with neither flag has to earn its place.
  const unmarked = {
    ...concept,
    allow: [{ glob: "apps/desktop/src/clean.ts", reason: "probably still needed" }],
  };
  assert.equal(findDeadAllows([unmarked], ["apps/desktop/src/clean.ts"], readFile).length, 1);
});

test("a match-scoped allow that matches no violating line is dead and fails", () => {
  const dead = {
    ...concept,
    allow: [{ glob: "apps/desktop/src/scoped.ts", match: "NOT_PRESENT", reason: "stale" }],
  };
  const found = findDeadAllows([dead], ["apps/desktop/src/scoped.ts"], readScoped);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0].concept, "concept");
  assert.equal(found[0].entry.match, "NOT_PRESENT");
});

test("a match-scoped allow that still covers its line is live", () => {
  const live = {
    ...concept,
    allow: [{ glob: "apps/desktop/src/scoped.ts", match: "ALLOWED_SITE", reason: "in use" }],
  };
  assert.deepEqual(findDeadAllows([live], ["apps/desktop/src/scoped.ts"], readScoped), []);
});

test("a whole-file allow whose file is gone is dead and fails", () => {
  const stale = {
    ...concept,
    allow: [{ glob: "apps/desktop/src/deleted.ts", reason: "the file was removed" }],
  };
  const found = findDeadAllows([stale], ["apps/desktop/src/scoped.ts"], readScoped);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0].entry.glob, "apps/desktop/src/deleted.ts");
});
