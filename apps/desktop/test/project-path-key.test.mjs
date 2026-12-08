import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * One folder must have one key everywhere.
 *
 * Bugs being pinned (B3, from the batch-4 survey of the seven path-key copies):
 *  - `C:/` kept its separator in the sidebar but lost it in the session-project
 *    list, so the same drive root was two keys;
 *  - the extended-length spelling (`//?/C:/app`) was stripped in the sidebar and
 *    not in the session-project list, so one folder appeared twice on the
 *    Projects page while the sidebar showed one row;
 *  - the recent-project list hashed the RAW path for its colour, so `C:\` and
 *    `C:/` — one folder — got two different colours.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const sidebar = await import("../src/lib/sidebar-preferences.ts");
const groups = await import("../src/lib/sidebar-session-groups.ts");
const sessionProjects = await import("../src/lib/session-projects.ts");
const recent = await import("../src/lib/recent-projects.ts");
const activation = await import("../../../packages/shared/src/activation.ts");
const { projectPathKey } = await import("../../../packages/shared/src/project-path.ts");

const SAME_FOLDER_SPELLINGS = [
  ["C:\\", "C:/"],
  ["C:\\Users\\mi\\app", "C:/Users/mi/app"],
  ["C:/Users/mi/app/", "C:/Users/mi/app"],
  ["//?/C:/Users/mi/app", "C:/Users/mi/app"],
  ["\\\\?\\C:\\Users\\mi\\app", "C:/Users/mi/app"],
];

test("every path normaliser agrees with the canonical key", () => {
  for (const [left, right] of SAME_FOLDER_SPELLINGS) {
    const expected = projectPathKey(left);
    assert.equal(projectPathKey(right), expected, `the fixture pair must be one folder: ${left} / ${right}`);
    assert.equal(sidebar.normalizeProjectPath(left), expected, `sidebar key for ${left}`);
    assert.equal(groups.normalizeProjectPath(left), expected, `session-group key for ${left}`);
    assert.equal(activation.normalizeProjectPath(left), expected, `activation key for ${left}`);
  }
});

test("a drive root keeps its separator in every normaliser", () => {
  // The bug: two copies stripped it, so `C:/` became `C:`.
  for (const normalizer of [sidebar.normalizeProjectPath, groups.normalizeProjectPath]) {
    assert.equal(normalizer("C:/"), "C:/");
    assert.equal(normalizer("C:\\"), "C:/");
  }
});

test("one folder is one row in the session-project list", () => {
  const iso = "2026-01-01T00:00:00.000Z";
  const session = (id, projectPath) => ({ id, title: id, projectPath, updatedAt: iso });
  const rows = sessionProjects.collectSessionProjects([
    session("a", "//?/C:/Users/mi/app"),
    session("b", "C:/Users/mi/app"),
    session("c", "C:\\Users\\mi\\app\\"),
  ]);
  assert.equal(rows.length, 1, `one folder, one row; got ${JSON.stringify(rows.map((row) => row.path))}`);
});

test("the colour hash is unchanged for every string a caller already passes", () => {
  // Legacy-comparison proof: `projectColor` must keep hashing exactly the string
  // it is given. Repainting existing projects is a visible change nobody asked
  // for, so the key migration deliberately does NOT reach into the hash.
  // The palette and hash from origin/main, copied so this is a baseline.
  const COLORS = ["#6b6b6b", "#5d5d5d", "#4f4f4f", "#414141", "#383838", "#303030"];
  const legacyProjectColor = (path) => {
    let h = 0;
    for (let i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) >>> 0;
    return COLORS[h % COLORS.length];
  };
  for (const path of ["C:\\Users\\mi\\app", "C:/Users/mi/app", "//?/C:/Users/mi/app", "/", "", "x"]) {
    assert.equal(recent.projectColor(path), legacyProjectColor(path), `colour for ${JSON.stringify(path)}`);
  }
});

test("one folder is one row in the recent-project list", () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
  recent.rememberProject({ path: "C:\\Users\\mi\\app", name: "app" });
  const rows = recent.rememberProject({ path: "//?/C:/Users/mi/app/", name: "app" });
  assert.equal(rows.length, 1, `one folder, one recent row; got ${JSON.stringify(rows.map((row) => row.path))}`);
  assert.equal(rows[0].path, "//?/C:/Users/mi/app/", "the latest spelling is the one shown");
});
