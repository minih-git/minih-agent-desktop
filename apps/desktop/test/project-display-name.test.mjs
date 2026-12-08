import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * The label a project row shows.
 *
 * Bug B4 (from the batch-4 survey of the seven display-name copies): a saved
 * name that holds only whitespace won in two copies and was ignored in five, so
 * the same project rendered as a blank row in the conversation topbar and as
 * `app` everywhere else. The rule is now one function: a trimmed saved name,
 * else the last path segment, else the path.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { projectDisplayName } = await import("../../../packages/shared/src/project-path.ts");
const sessionProjects = await import("../src/lib/session-projects.ts");

/** `origin/main` at 597510f6f: name if truthy, then the last segment. */
function legacyLabel(path, name) {
  if (name) return name;
  if (!path) return null;
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

test("a whitespace-only saved name no longer blanks the row", () => {
  // The bug: `if (name) return name` accepted "   ".
  assert.equal(legacyLabel("/Users/mi/app", "   "), "   ", "baseline: the old rule kept the spaces");
  assert.equal(projectDisplayName("/Users/mi/app", "   "), "app");
  for (const blank of ["", " ", "\t", "\n  "]) {
    assert.equal(projectDisplayName("/Users/mi/app", blank), "app", `blank name ${JSON.stringify(blank)}`);
  }
});

test("a real saved name is trimmed and wins", () => {
  assert.equal(projectDisplayName("/Users/mi/app", " My App "), "My App");
  assert.equal(legacyLabel("/Users/mi/app", " My App "), " My App ", "baseline: the old rule did not trim");
});

test("the label agrees with the old rule wherever the old rule was right", () => {
  const cases = [
    ["/Users/mi/app", undefined],
    ["C:\\Users\\mi\\app\\", undefined],
    ["/", undefined],
    [null, undefined],
    ["/Users/mi/app", "Nice"],
    ["/Users/mi/app", ""],
  ];
  for (const [path, name] of cases) {
    const legacy = legacyLabel(path, name);
    const current = projectDisplayName(path, name);
    // The only intended difference is an empty name, which both send to the
    // segment; everything else must match the baseline exactly.
    assert.equal(current, legacy, `label for ${JSON.stringify([path, name])}`);
  }
});

test("a session-project row labels the folder by its last segment", () => {
  const rows = sessionProjects.collectSessionProjects([
    { id: "s1", title: "t", projectPath: "C:\\work\\app\\", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  assert.equal(rows[0].name, "app");
});
