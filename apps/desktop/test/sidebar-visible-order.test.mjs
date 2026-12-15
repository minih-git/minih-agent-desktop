/**
 * The sidebar's rendered row order, which Shift+click ranges walk.
 *
 * `Sidebar.tsx` mounts its sections in one fixed order, and a range must follow
 * that order rather than any grouping that happens to be convenient: a range
 * drawn from the last temporary row to the first project row must cover exactly
 * the rows between them, and nothing behind a folded project or a folded branch.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";

// The projection imports its siblings without extensions, which Node's ESM
// resolver rejects; the shared hook maps each specifier to its `.ts` sibling.
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { useSidebarVisibleOrder } = await import("../src/components/useSidebarVisibleOrder.ts");


/**
 * Run a hook once and return what it produced.
 *
 * The hook is a pure projection over its arguments, so a single render is enough
 * to read the order it would hand to the range selector.
 */
function orderFor(deps) {
  let captured;
  const Probe = () => {
    captured = useSidebarVisibleOrder(deps);
    return null;
  };
  renderToStaticMarkup(createElement(Probe));
  return captured;
}

const base = {
  activityOpen: false,
  activitySessions: [],
  pinnedSessions: [],
  projectEntries: [],
  pinnedSessionIds: new Set(),
  projectSessionPages: {},
  projectCollapsed: {},
  branchMode: false,
  branchCollapsed: new Set(),
  branchForcedSessionId: null,
  branchPageSize: () => 20,
  runningSessions: {},
  remoteProjectGroups: [],
  temporarySessionHistory: [],
};

const stamp = "2026-01-01T00:00:00.000Z";
/** A session summary as the branch graph reads it. */
const row = (id) => ({
  id,
  title: id,
  createdAt: stamp,
  updatedAt: stamp,
  messageCount: 1,
  mode: "agent",
  thinkingLevel: "off",
  permissionMode: "inherit",
});
const project = (key, ids, extra = {}) => ({
  key,
  // Accept ids or ready-made rows, so a branch fixture can attach a creator.
  sessions: ids.map((item) => (typeof item === "string" ? row(item) : item)),
  meta: {},
  ...extra,
});

test("the order is pinned, temporary, projects, remote — the order the sidebar mounts", () => {
  const order = orderFor({
    ...base,
    pinnedSessions: [row("pin-1"), row("pin-2")],
    temporarySessionHistory: [row("temp-1"), row("temp-2")],
    projectEntries: [project("/a", ["a-1", "a-2"]), project("/b", ["b-1"])],
    remoteProjectGroups: [{ sessions: [row("remote-1")] }],
  });

  assert.deepEqual(order, [
    "pin-1",
    "pin-2",
    "temp-1",
    "temp-2",
    "a-1",
    "a-2",
    "b-1",
    "remote-1",
  ]);
});

test("a range from the last temporary row to the first project row spans no other project", () => {
  const order = orderFor({
    ...base,
    temporarySessionHistory: [row("temp-1"), row("temp-2")],
    projectEntries: [
      project("/a", ["a-1", "a-2"]),
      project("/b", ["b-1", "b-2"]),
      project("/c", ["c-1"]),
    ],
  });

  // This is the exact click the review reported: temp last -> first project row.
  const from = order.indexOf("temp-2");
  const to = order.indexOf("a-1");
  const span = order.slice(Math.min(from, to), Math.max(from, to) + 1);
  assert.deepEqual(span, ["temp-2", "a-1"]);
  assert.ok(!span.includes("b-1") && !span.includes("c-1"), "later projects stay out of the range");
});

test("a collapsed project contributes no rows to a range", () => {
  const order = orderFor({
    ...base,
    temporarySessionHistory: [row("temp-1")],
    projectEntries: [
      // Closed: the toolbar is still mounted, so the project is in `projectEntries`.
      project("/closed", ["closed-1", "closed-2"], { meta: { collapsed: true } }),
      project("/open", ["open-1"]),
    ],
  });

  assert.deepEqual(order, ["temp-1", "open-1"]);
  assert.ok(!order.includes("closed-1"));
});

test("a project collapsed through the transient state is also skipped", () => {
  const order = orderFor({
    ...base,
    projectEntries: [project("/a", ["a-1"]), project("/b", ["b-1"])],
    // The store flag wins when the project metadata has no opinion.
    projectCollapsed: { "/a": true },
  });

  assert.deepEqual(order, ["b-1"]);
});

test("the plain list contributes only its page, never the whole history", () => {
  const ids = Array.from({ length: 12 }, (_, index) => `s${index + 1}`);
  const order = orderFor({
    ...base,
    projectEntries: [project("/a", ids)],
  });

  assert.equal(order.length, 5, "the initial page is five rows");
  assert.deepEqual(order, ids.slice(0, 5));
});

test("branch mode contributes the rows it renders: folded and paged rows stay out", () => {
  const parent = { ...row("parent"), originSession: undefined };
  const childA = {
    ...row("child-a"),
    origin: "agent",
    originSession: { sessionId: "parent", title: "parent", available: true },
  };
  const childB = {
    ...row("child-b"),
    origin: "agent",
    originSession: { sessionId: "parent", title: "parent", available: true },
  };
  const other = { ...row("other") };

  const foldedDefault = orderFor({
    ...base,
    branchMode: true,
    projectEntries: [project("/a", [parent, childA, childB, other])],
  });
  assert.deepEqual(foldedDefault.sort(), ["other", "parent"]);
  assert.ok(!foldedDefault.includes("child-a"), "branch mode starts folded");

  const open = orderFor({
    ...base,
    branchMode: true,
    branchExpanded: new Set(["parent"]),
    projectEntries: [project("/a", [parent, childA, childB, other])],
  });
  assert.deepEqual(open.sort(), ["child-a", "child-b", "other", "parent"]);
  assert.ok(open.includes("child-a"), "an open branch contributes its children");
});

test("a folded branch drops its subtree from the walkable order", () => {
  const parent = row("parent");
  const childA = {
    ...row("child-a"),
    origin: "agent",
    originSession: { sessionId: "parent", title: "parent", available: true },
  };
  const other = row("other");

  const order = orderFor({
    ...base,
    branchMode: true,
    projectEntries: [project("/a", [parent, childA, other])],
    branchExpanded: new Set(["parent"]),
    branchCollapsed: new Set(["parent"]),
  });

  assert.deepEqual(order.sort(), ["other", "parent"]);
  assert.ok(!order.includes("child-a"), "a folded child is not walkable");
});

test("the activity stream replaces the grouped order entirely", () => {
  const order = orderFor({
    ...base,
    activityOpen: true,
    activitySessions: [row("feed-1"), row("feed-2")],
    pinnedSessions: [row("pin-1")],
    projectEntries: [project("/a", ["a-1"])],
  });

  assert.deepEqual(order, ["feed-1", "feed-2"]);
});

test("child paging actions never enter the walkable session order", () => {
  const parent = row("parent");
  const children = Array.from({ length: 32 }, (_, index) => ({
    ...row(`child-${String(index + 1).padStart(2, "0")}`),
    origin: "agent",
    originSession: { sessionId: "parent", title: "parent", available: true },
  }));
  const order = orderFor({
    ...base,
    branchMode: true,
    branchExpanded: new Set(["parent"]),
    projectEntries: [project("/a", [parent, ...children])],
  });
  assert.equal(order.length, 4, "parent plus the compact three direct children");
  assert.equal(order[0], "parent");
  assert.ok(!order.includes("child-04"));
  const paged = orderFor({
    ...base,
    branchMode: true,
    branchExpanded: new Set(["parent"]),
    branchChildPages: { parent: 1 },
    projectEntries: [project("/a", [parent, ...children])],
  });
  assert.equal(paged.length, 9, "one page adds five direct children");
  assert.ok(paged.includes("child-08"));
  assert.ok(!paged.includes("child-09"));
});
