import assert from "node:assert/strict";
import test from "node:test";

/*
 * The canonical-implementation guard, proven on fixtures.
 *
 * The point of this suite is the failure direction: a violation must be caught,
 * and an allow entry must cover the paths it names and nothing else. A guard
 * that only passes is indistinguishable from no guard.
 */

const { findViolations, renderTable, SCAN_PATHSPECS } = await import(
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
