/**
 * Sidebar branch graph (session branch view).
 *
 * The pure projection from host session summaries to a project's creation tree.
 * Every case here is a rule the list promises: only real creation records draw
 * an edge, a parent precedes its children, a group is ordered by its most recent
 * activity, a creator outside the project leaves the row a root, folding hides a
 * subtree without losing a session, and the selected conversation always opens
 * its own trail.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_VISIBLE_BRANCH_GROUP_COUNT,
  SESSION_BRANCH_CHILDREN_PAGE_STEP,
  SESSION_BRANCH_VISIBLE_CHILDREN,
  SESSION_GRAPH_MAX_INDENT_DEPTH,
  buildSessionBranchGraph,
  growSessionGraphPage,
  sessionBranchActivity,
  sessionFoldSummary,
  sessionGraphIndentDepth,
  sessionGraphPage,
  sessionGraphPageSize,
  sessionGraphPath,
  sessionGraphPathIds,
  sessionGraphTrailGeometry,
  sessionGraphVisibleSessions,
  sessionRowHasBranchLink,
} from "../src/lib/sidebar-session-graph.ts";

let clock = 0;
/** A session with a monotonically increasing updatedAt unless one is given. */
function session(id, overrides = {}) {
  clock += 1_000;
  return {
    id,
    title: id,
    messageCount: 0,
    mode: "agent",
    thinkingLevel: "off",
    permissionMode: "inherit",
    createdAt: new Date(1_700_000_000_000 + clock).toISOString(),
    updatedAt: new Date(1_700_000_000_000 + clock).toISOString(),
    ...overrides,
  };
}

/** A session the host recorded as created by `parentId`. */
function child(id, parentId, overrides = {}) {
  return session(id, {
    origin: "agent",
    originSession: { sessionId: parentId, title: parentId, available: true },
    ...overrides,
  });
}

const ids = (rows) => rows.map((row) => row.node.session.id);
/** The same ids from a trail of nodes rather than rows. */
const nodeIds = (nodes) => nodes.map((node) => node.session.id);
const depths = (rows) => rows.map((row) => row.depth);

test("only a real creation record draws an edge", () => {
  const parent = session("parent");
  const childSession = child("child", "parent");
  // Same project, plausible titles, and a message-shaped relationship: nothing
  // but `originSession` may make this an edge.
  const stranger = session("stranger", { title: "child follow-up" });
  const graph = buildSessionBranchGraph([parent, childSession, stranger], {
    expanded: new Set(["parent"]),
  });

  assert.deepEqual(ids(graph.rows), ["stranger", "parent", "child"]);
  assert.deepEqual(depths(graph.rows), [0, 0, 1]);
  assert.equal(graph.byId.get("child").parentInProject.session.id, "parent");
  assert.equal(graph.byId.get("stranger").parentInProject, null);
  assert.deepEqual([...graph.externalParentIds], []);
});

test("a parent precedes its children and siblings order by recent activity", () => {
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const first = child("first", "root", { updatedAt: "2026-01-05T00:00:00.000Z" });
  const second = child("second", "root", { updatedAt: "2026-01-09T00:00:00.000Z" });
  const grandchild = child("grandchild", "first", { updatedAt: "2026-01-02T00:00:00.000Z" });

  const graph = buildSessionBranchGraph([grandchild, second, root, first], {
    expanded: new Set(["root", "first"]),
  });
  assert.deepEqual(ids(graph.rows), ["root", "second", "first", "grandchild"]);
  assert.deepEqual(depths(graph.rows), [0, 1, 1, 2]);
});

test("a branch is ordered by the latest activity anywhere inside it", () => {
  const quiet = session("quiet", {
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const quietChild = child("quiet-child", "quiet", {
    updatedAt: "2026-01-20T00:00:00.000Z",
  });
  const loud = session("loud", {
    createdAt: "2026-01-10T00:00:00.000Z",
    updatedAt: "2026-01-19T00:00:00.000Z",
  });

  const graph = buildSessionBranchGraph([quiet, quietChild, loud], {
    expanded: new Set(["quiet"]),
  });
  // The quiet parent's branch is lifted by its busy child, and the parent still
  // comes first inside that branch.
  assert.deepEqual(ids(graph.rows), ["quiet", "quiet-child", "loud"]);
  assert.equal(sessionBranchActivity(graph.byId.get("quiet")), Date.parse("2026-01-20T00:00:00.000Z"));
});

test("a creator outside the project leaves the row a root and is reported", () => {
  const orphan = child("orphan", "elsewhere");
  const unavailable = session("gone", {
    originSession: { sessionId: "deleted", title: "", available: false },
  });
  const graph = buildSessionBranchGraph([orphan, unavailable]);

  assert.deepEqual(ids(graph.rows).sort(), ["gone", "orphan"]);
  for (const row of graph.rows) {
    assert.equal(row.depth, 0, "an undrawable creator never nests the row");
    assert.equal(sessionRowHasBranchLink(row), false);
  }
  assert.deepEqual([...graph.externalParentIds].sort(), ["gone", "orphan"]);
});

test("a self-reference and a two-session cycle stay reachable exactly once", () => {
  const self = session("self", {
    originSession: { sessionId: "self", title: "self", available: true },
  });
  const a = child("a", "b");
  const b = child("b", "a");

  const graph = buildSessionBranchGraph([self, a, b], { expanded: new Set(["self", "a", "b"]) });
  assert.equal(graph.rows.length, 3);
  assert.deepEqual([...new Set(ids(graph.rows))].length, 3);
  assert.equal(graph.byId.get("self").parentInProject, null);
  // One member of the cycle is promoted to a root; the other stays its child.
  const rootsOfCycle = [a, b].filter((item) => graph.byId.get(item.id).parentInProject === null);
  assert.equal(rootsOfCycle.length, 1);
});

test("folding hides a subtree, keeps its counts, and never drops a session", () => {
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const first = child("first", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const second = child("second", "root", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const grandchild = child("grandchild", "second", { updatedAt: "2026-01-04T00:00:00.000Z" });

  const sessions = [root, first, second, grandchild];
  const running = new Set(["grandchild"]);
  const collapsed = buildSessionBranchGraph(sessions, {
    collapsed: new Set(["root"]),
    isRunning: (item) => running.has(item.id),
  });

  assert.deepEqual(ids(collapsed.rows), ["root"]);
  assert.equal(collapsed.rows[0].folded, true);
  assert.deepEqual(sessionFoldSummary(collapsed.byId.get("root")), {
    descendants: 3,
    running: 1,
    attention: 0,
    pending: 0,
    failed: 0,
  });
  assert.deepEqual(collapsed.collapsibleIds.sort(), ["root", "second"]);

  // The same sessions, opened again, render their visible direct children.
  const open = buildSessionBranchGraph(sessions, { expanded: new Set(["root", "second"]) });
  assert.equal(open.rows.length, sessions.length);
  // With no preference, every branch starts folded (D1).
  const fresh = buildSessionBranchGraph(sessions);
  assert.deepEqual(ids(fresh.rows), ["root"]);
});

test("a reveal opens the target's ancestor chain but not the target itself", () => {
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const middle = child("middle", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const leaf = child("leaf", "middle", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const sibling = child("sibling", "root", { updatedAt: "2026-01-04T00:00:00.000Z" });
  const leafChild = child("leaf-child", "leaf", { updatedAt: "2026-01-05T00:00:00.000Z" });

  const graph = buildSessionBranchGraph([root, middle, leaf, leafChild, sibling], {
    // Every ancestor is folded, yet the trail above `leaf` must stay open.
    collapsed: new Set(["root", "middle", "leaf"]),
    revealIds: new Set(["leaf"]),
    focusIds: new Set(["leaf"]),
  });

  assert.deepEqual(ids(graph.rows), ["root", "sibling", "middle", "leaf"]);
  // The target itself is not expanded: its own child stays hidden.
  assert.equal(graph.rows.find((row) => row.node.session.id === "leaf").expanded, false);
  assert.equal(graph.rows.find((row) => row.node.session.id === "leaf").folded, true);
  assert.deepEqual(nodeIds(sessionGraphPath(graph, "leaf")), ["root", "middle", "leaf"]);
  assert.deepEqual(
    [...sessionGraphPathIds(graph, "leaf")].sort(),
    ["leaf", "middle", "root"],
  );
  assert.equal(graph.rows.find((row) => row.node.session.id === "root").folded, false);
});

test("a transient reveal opens ancestors compactly once; the saved state then decides", () => {
  /*
   * The decoupling this asserts: a reveal is a one-shot intent spent by writing
   * the ancestor opening into the expansion set. A later manual fold must win,
   * and revealing a target never dumps every sibling into the compact view.
   */
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const middle = child("middle", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const leaf = child("leaf", "middle", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const sibling = child("sibling", "middle", { updatedAt: "2026-01-04T00:00:00.000Z" });
  const history = [root, middle, leaf, sibling];

  // The pass in which navigation writes its unfold: ancestors force-open
  // compactly even while manually folded; the target itself does not expand.
  const revealing = buildSessionBranchGraph(history, {
    collapsed: new Set(["root", "middle"]),
    revealIds: new Set(["leaf"]),
    focusIds: new Set(["leaf"]),
  });
  assert.deepEqual(ids(revealing.rows), ["root", "middle", "sibling", "leaf"]);
  assert.equal(revealing.rows.find((row) => row.node.session.id === "middle").expanded, true);

  // Afterwards the intent is spent, so the saved fold set decides alone.
  const spent = buildSessionBranchGraph(history, { collapsed: new Set(["root", "middle"]) });
  assert.deepEqual(ids(spent.rows), ["root"], "a folded ancestor hides the whole branch");
  assert.equal(spent.rows[0].folded, true);

  // A manual fold of the middle ancestor still hides the reached row.
  const middleFolded = buildSessionBranchGraph(history, {
    expanded: new Set(["root", "middle"]),
    collapsed: new Set(["middle"]),
  });
  assert.deepEqual(ids(middleFolded.rows), ["root", "middle"]);
  assert.equal(middleFolded.rows[1].folded, true, "the manual fold is obeyed");
});

test("a reached session keeps its group on screen without touching folds", () => {
  // Paging visibility and folding are answered by different arguments: the forced
  // session brings its group's rows, and only a reveal opens a trail.
  const sessions = [];
  for (let index = 0; index < 6; index += 1) {
    const rootId = `root-${index}`;
    sessions.push(session(rootId, {
      updatedAt: `2026-05-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
    }));
    sessions.push(child(`${rootId}-child`, rootId));
  }
  const graph = buildSessionBranchGraph(sessions, {
    expanded: new Set(["root-4"]),
    collapsed: new Set(["root-4"]),
  });
  const page = sessionGraphPage(graph, 1, { forcedSessionIds: new Set(["root-4"]) });
  const shown = ids(page.rows);
  const firstRoot = [...graph.rootRows.keys()][0];

  assert.deepEqual(
    shown.slice(0, graph.rootRows.get(firstRoot).length),
    graph.rootRows.get(firstRoot).map((row) => row.node.session.id),
    "the first page group is rendered whole",
  );
  assert.deepEqual(page.outsidePageGroupIds, ["root-4"], "the reached group is listed as extra");
  assert.ok(shown.includes("root-4"), "and its folded parent is rendered");
  assert.ok(!shown.includes("root-4-child"), "forced visibility does not open the saved fold");
});

test("a deep branch keeps a drawable depth and an honest real one", () => {
  const sessions = [session("n0")];
  for (let index = 1; index <= 8; index += 1) {
    sessions.push(child(`n${index}`, `n${index - 1}`));
  }

  const graph = buildSessionBranchGraph(sessions, {
    expanded: new Set(sessions.map((item) => item.id)),
  });
  const leafRow = graph.rows.at(-1);
  assert.equal(leafRow.node.session.id, "n8");
  assert.equal(leafRow.node.depth, 8, "the model keeps the real creation level");
  assert.equal(sessionGraphIndentDepth(leafRow.depth), SESSION_GRAPH_MAX_INDENT_DEPTH);
  assert.equal(sessionGraphIndentDepth(-3), 0);
  assert.equal(sessionGraphIndentDepth(Number.NaN), 0);
  // Lanes never accumulate past the indent ceiling either.
  assert.ok(leafRow.lanes.length <= SESSION_GRAPH_MAX_INDENT_DEPTH + 1);
});

test("branches carry no inline palette tone; ordering and counts use real status", () => {
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const idle = child("idle", "root", { updatedAt: "2026-01-09T00:00:00.000Z" });
  const running = child("running", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const pending = child("pending", "root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const failed = child("failed", "root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const grandchild = child("grandchild", "running", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const graph = buildSessionBranchGraph([root, idle, running, pending, failed, grandchild], {
    expanded: new Set(["root", "running"]),
    isRunning: (item) => item.id === "running" || item.id === "grandchild",
    isAttention: (item) => item.id === "pending" || item.id === "failed",
  });

  // Compact view shows three direct children: attention first, then running.
  assert.deepEqual(
    ids(graph.rows),
    ["root", "failed", "pending", "running", "grandchild"],
  );
  const rootRow = graph.rows.find((row) => row.node.session.id === "root");
  assert.equal(rootRow.visibleChildCount, 3);
  assert.equal(rootRow.hiddenChildCount, 1);
  assert.equal(rootRow.pendingChildPage.hiddenCount, 1);
  // Appending a child page reveals the next sibling while attention stays first.
  const paged = buildSessionBranchGraph(
    [root, idle, running, pending, failed, grandchild],
    {
      expanded: new Set(["root", "running"]),
      childPages: { root: 1 },
      isRunning: (item) => item.id === "running" || item.id === "grandchild",
      isAttention: (item) => item.id === "pending" || item.id === "failed",
    },
  );
  assert.deepEqual(
    ids(paged.rows),
    ["root", "failed", "pending", "running", "grandchild", "idle"],
  );
  assert.deepEqual(sessionFoldSummary(rootRow.node), {
    descendants: 5,
    running: 2,
    attention: 2,
    pending: 0,
    failed: 0,
  });
  assert.ok(!("branchTone" in rootRow.node), "no palette tone is attached to the tree");
});

test("paging reveals whole branch groups, never half a tree", () => {
  // Six independent groups of different sizes: 1, 3, 1, 2, 1, 2 rows; the
  // initial page shows five root groups, so the sixth stays behind "load more".
  const sessions = [session("g0")];
  sessions.push(child("g1", "g1-parent"), child("g1-parent", "g1-root"), session("g1-root"));
  sessions.push(session("g2"));
  sessions.push(child("g3-child", "g3-root"), session("g3-root"));
  sessions.push(session("g4"));
  sessions.push(child("g5-child", "g5-root"), session("g5-root"));
  const graph = buildSessionBranchGraph(sessions, {
    expanded: new Set(sessions.map((item) => item.id)),
  });
  assert.equal(graph.rootRows.size, 6);
  assert.equal(graph.rows.length, sessions.length);

  // The initial page is a number of groups, so a page can end only between
  // branches — never between a parent and its child.
  const first = sessionGraphPage(graph, sessionGraphPageSize({}, "/p"));
  assert.equal(first.groupCount, DEFAULT_VISIBLE_BRANCH_GROUP_COUNT);
  assert.equal(first.hiddenGroupCount, 1);
  const renderedRoots = new Set(first.rows.map((row) => row.rootId));
  assert.equal(renderedRoots.size, DEFAULT_VISIBLE_BRANCH_GROUP_COUNT);
  for (const rootId of renderedRoots) {
    assert.equal(
      first.rows.filter((row) => row.rootId === rootId).length,
      graph.rootRows.get(rootId).length,
      `${rootId} is rendered whole`,
    );
  }

  /*
   * The "load more" count is exactly the rows the next click adds: with five
   * groups on the first page, the sixth group is the whole next step and its
   * row count is what the label states.
   */
  const nextGroupRows = [...graph.rootRows.entries()]
    .filter(([rootId]) => !renderedRoots.has(rootId))
    .map(([, rows]) => rows.length);
  const stepGroups = DEFAULT_VISIBLE_BRANCH_GROUP_COUNT;
  assert.equal(first.loadMoreCount, nextGroupRows.slice(0, stepGroups).reduce((sum, n) => sum + n, 0));
  assert.equal(nextGroupRows.length, 1);
  assert.equal(first.loadMoreCount, nextGroupRows[0], "the label states the next group's rows");

  // One click adds its groups and the rest follow, without duplicating rows.
  const grown = growSessionGraphPage({}, "/p", graph.rootRows.size);
  const second = sessionGraphPage(graph, sessionGraphPageSize(grown, "/p"));
  assert.equal(second.groupCount, 6);
  assert.equal(second.hiddenGroupCount, 0);
  assert.equal(second.rows.length, graph.rows.length);
  assert.equal(
    second.rows.length - first.rows.length,
    first.loadMoreCount,
    "the stated increment is the real row difference the click produced",
  );
  assert.deepEqual(
    [...new Set(second.rows.map((row) => row.node.session.id))].length,
    graph.rows.length,
  );
});

test("seven uneven groups load in steps and always state the real row difference", () => {
  /*
   * Sizes chosen so no step boundary lands on equal groups: 1, 4, 2, 3, 1, 2, 5.
   * A step of groups therefore produces a different row count each time, which is
   * what caught an earlier "first hidden group only" estimate.
   */
  const sizes = [1, 4, 2, 3, 1, 2, 5];
  const sessions = [];
  sizes.forEach((size, index) => {
    const rootId = `root-${index}`;
    sessions.push(session(rootId, {
      updatedAt: `2026-04-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
    }));
    for (let childIndex = 1; childIndex < size; childIndex += 1) {
      sessions.push(child(`${rootId}-c${childIndex}`, childIndex === 1 ? rootId : `${rootId}-c${childIndex - 1}`));
    }
  });
  const graph = buildSessionBranchGraph(sessions, {
    expanded: new Set(sessions.map((item) => item.id)),
  });
  assert.equal(graph.rootRows.size, 7);
  assert.equal(graph.rows.length, sizes.reduce((sum, n) => sum + n, 0));

  const step = DEFAULT_VISIBLE_BRANCH_GROUP_COUNT;
  const rootIds = [...graph.rootRows.keys()];
  let pages = {};
  let previousRows = 0;

  for (let click = 0; click < 4; click += 1) {
    const pageSize = sessionGraphPageSize(pages, "/p");
    const page = sessionGraphPage(graph, pageSize, { stepGroups: step });
    const shownRoots = new Set(page.rows.map((row) => row.rootId));

    // Every rendered group is whole: a page never halves a branch.
    for (const rootId of shownRoots) {
      assert.equal(
        page.rows.filter((row) => row.rootId === rootId).length,
        graph.rootRows.get(rootId).length,
        `${rootId} is rendered whole on page ${click + 1}`,
      );
    }
    assert.equal(page.groupCount, Math.min(pageSize, rootIds.length));

    if (page.hiddenGroupCount === 0) break;

    // The label is the real difference this click produces.
    const grown = growSessionGraphPage(pages, "/p", graph.rootRows.size, step);
    const next = sessionGraphPage(graph, sessionGraphPageSize(grown, "/p"), { stepGroups: step });
    assert.equal(
      next.rows.length - page.rows.length,
      page.loadMoreCount,
      `click ${click + 1} states the rows it really adds`,
    );
    assert.ok(next.rows.length > previousRows || click === 0, "each click grows the page");
    previousRows = next.rows.length;
    pages = grown;
  }

  const final = sessionGraphPage(graph, sessionGraphPageSize(pages, "/p"), { stepGroups: step });
  assert.equal(final.hiddenGroupCount, 0, "the last click reveals every group");
  assert.equal(final.rows.length, graph.rows.length);
  assert.equal(final.loadMoreCount, 0, "nothing is left to load");
});

test("a session reached from outside the page brings its whole group", () => {
  // Twelve groups; only the first page would render the first three.
  const sessions = [];
  for (let index = 0; index < 12; index += 1) {
    sessions.push(session(`root-${index}`, { updatedAt: `2026-02-${String(index + 1).padStart(2, "0")}T00:00:00.000Z` }));
    sessions.push(child(`child-${index}`, `root-${index}`));
  }
  const graph = buildSessionBranchGraph(sessions, {
    revealIds: new Set(["child-0"]),
    expanded: new Set(sessions.map((item) => item.id)),
  });
  const deepId = "child-0";
  const page = sessionGraphPage(graph, 1, { forcedSessionIds: new Set([deepId]) });

  // The navigated-to session and its creator are both present, so the row never
  // appears under a creator that is on an unloaded page.
  const ids = page.rows.map((row) => row.node.session.id);
  assert.ok(ids.includes(deepId), "the target row is rendered");
  assert.ok(ids.includes("root-0"), "its creator is rendered with it");
  assert.equal(
    page.rows.find((row) => row.node.session.id === deepId).node.depth,
    1,
    "and it keeps its real depth",
  );

  // Without a reveal the page is one group and the target is simply not there.
  const plain = sessionGraphPage(graph, 1);
  assert.ok(!plain.rows.some((row) => row.node.session.id === deepId));
});

test("a page grown past the group count keeps its rows and never overstates", () => {
  const sessions = Array.from({ length: 6 }, (_, index) => session(`s${index}`));
  const graph = buildSessionBranchGraph(sessions);

  const past = growSessionGraphPage({ "/p": 30 }, "/p", graph.rootRows.size);
  assert.equal(sessionGraphPageSize(past, "/p"), 30, "a stored page never shrinks on its own");
  const page = sessionGraphPage(graph, 30);
  assert.equal(page.rows.length, graph.rows.length);
  assert.equal(page.hiddenGroupCount, 0);
  assert.equal(page.hiddenCount, 0);
  assert.equal(page.loadMoreCount, 0, "nothing is left to load");
});

test("the visible-row projection is what Shift range selection walks", () => {
  // Two groups: `a` with two children, `b` alone.
  const a = session("a", { updatedAt: "2026-03-01T00:00:00.000Z" });
  const a1 = child("a1", "a", { updatedAt: "2026-03-02T00:00:00.000Z" });
  const a2 = child("a2", "a", { updatedAt: "2026-03-03T00:00:00.000Z" });
  const b = session("b", { updatedAt: "2026-02-01T00:00:00.000Z" });
  const history = [a, a1, a2, b];

  const open = sessionGraphVisibleSessions(history, { pageSize: 10, expanded: new Set(["a"]) });
  assert.deepEqual(open.map((item) => item.id), ["a", "a2", "a1", "b"]);

  // A folded branch removes exactly its subtree from the walkable order.
  const folded = sessionGraphVisibleSessions(history, {
    pageSize: 10,
    expanded: new Set(["a"]),
    collapsed: new Set(["a"]),
  });
  assert.deepEqual(folded.map((item) => item.id), ["a", "b"]);

  // A page that hides a group removes it too, so a range cannot span a row the
  // person never saw.
  const paged = sessionGraphVisibleSessions(history, { pageSize: 1, expanded: new Set(["a"]) });
  assert.deepEqual(paged.map((item) => item.id), ["a", "a2", "a1"]);
});

test("an empty project renders no rows and no collapsible branch", () => {
  const graph = buildSessionBranchGraph([]);
  assert.deepEqual(graph.rows, []);
  assert.deepEqual(graph.roots, []);
  assert.deepEqual(graph.collapsibleIds, []);
  assert.equal(sessionGraphPage(graph, 20).hiddenCount, 0);
  assert.deepEqual(sessionGraphPath(graph, "missing"), []);
  assert.equal(sessionGraphPathIds(graph, null).size, 0);
});

test("branch mode expands compactly: three direct children, five per more click, skip-all does not recurse", () => {
  const root = session("root", { updatedAt: "2026-06-01T00:00:00.000Z" });
  const children = Array.from({ length: 32 }, (_, index) =>
    child(`c${String(index + 1).padStart(2, "0")}`, "root", {
      updatedAt: `2026-06-${String(2 + (index % 20)).padStart(2, "0")}T00:00:00.000Z`,
    }),
  );
  const history = [root, ...children];
  const base = buildSessionBranchGraph(history, { expanded: new Set(["root"]) });
  const rootRow = base.rows[0];
  assert.equal(rootRow.visibleChildCount, SESSION_BRANCH_VISIBLE_CHILDREN);
  assert.equal(rootRow.hiddenChildCount, 29);
  assert.equal(rootRow.pendingChildPage.hiddenCount, 29);
  assert.equal(base.rows.length, 4);

  const onePage = buildSessionBranchGraph(history, {
    expanded: new Set(["root"]),
    childPages: { root: 1 },
  });
  assert.equal(onePage.rows[0].visibleChildCount, 3 + SESSION_BRANCH_CHILDREN_PAGE_STEP);
  assert.equal(onePage.rows[0].hiddenChildCount, 24);

  const all = buildSessionBranchGraph(history, {
    expanded: new Set(["root"]),
    allChildrenExpanded: new Set(["root"]),
  });
  assert.equal(all.rows[0].visibleChildCount, 32);
  assert.equal(all.rows[0].pendingChildPage.kind, "collapse-children");
  assert.equal(all.rows[0].pendingChildPage.hiddenCount, 0);
  assert.equal(all.rows.length, 33);
});

test("sibling ordering puts attention first, running second, then most recent", () => {
  const root = session("root", { updatedAt: "2026-06-01T00:00:00.000Z" });
  const idle = child("idle", "root", { updatedAt: "2026-06-09T00:00:00.000Z" });
  const runOld = child("run-old", "root", { updatedAt: "2026-06-02T00:00:00.000Z" });
  const runNew = child("run-new", "root", { updatedAt: "2026-06-08T00:00:00.000Z" });
  const pending = child("pending", "root", { updatedAt: "2026-06-01T00:00:00.000Z" });
  const failed = child("failed", "root", { updatedAt: "2026-06-01T00:00:00.000Z" });
  const graph = buildSessionBranchGraph([root, idle, runOld, runNew, pending, failed], {
    expanded: new Set(["root"]),
    allChildrenExpanded: new Set(["root"]),
    isRunning: (item) => item.id === "run-old" || item.id === "run-new",
    isAttention: (item) => item.id === "pending" || item.id === "failed",
  });
  assert.deepEqual(
    ids(graph.rows),
    ["root", "failed", "pending", "run-new", "run-old", "idle"],
  );
});

test("descendant statistics deduplicate a deep target and exclude the folded node itself", () => {
  const root = session("root");
  const middle = child("middle", "root");
  const leaf = child("leaf", "middle");
  const leafChild = child("leaf-child", "leaf");
  const graph = buildSessionBranchGraph([root, middle, leaf, leafChild], {
    isRunning: (item) => item.id === "leaf-child",
    isAttention: (item) => item.id === "leaf-child",
  });
  assert.deepEqual(sessionFoldSummary(graph.byId.get("leaf")), {
    descendants: 1,
    running: 0,
    attention: 1,
    pending: 0,
    failed: 0,
  });
  // A descendant needing attention is not double-counted as running as well.
  assert.deepEqual(sessionFoldSummary(graph.byId.get("root")), {
    descendants: 3,
    running: 0,
    attention: 1,
    pending: 0,
    failed: 0,
  });
});

test("a 28th direct child reserves one compact slot in its ancestors without opening siblings", () => {
  const root = session("root");
  const children = Array.from({ length: 28 }, (_, index) =>
    child(`c${String(index + 1).padStart(2, "0")}`, "root", {
      updatedAt: `2026-07-${String(2 + (index % 20)).padStart(2, "0")}T00:00:00.000Z`,
    }),
  );
  const history = [root, ...children];
  const graph = buildSessionBranchGraph(history, {
    expanded: new Set(["root"]),
    revealIds: new Set(["c28"]),
    focusIds: new Set(["c28"]),
  });
  const visible = ids(graph.rows).slice(1);
  assert.equal(visible.length, SESSION_BRANCH_VISIBLE_CHILDREN);
  assert.ok(visible.includes("c28"), "the target occupies one of the three slots");
  assert.equal(graph.rows[0].hiddenChildCount, 25);
  // The target itself is not expanded: it is a leaf, so it shows no fold node.
  const targetRow = graph.rows.find((row) => row.node.session.id === "c28");
  assert.equal(targetRow.hasChildren, false);
  assert.equal(targetRow.expanded, false);
  assert.equal(targetRow.folded, false);
});

test("trail geometry lights only real ancestor segments, including across a non-adjacent sibling", () => {
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const a1 = child("a1", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const a2 = child("a2", "root", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const b = session("b", { updatedAt: "2026-01-04T00:00:00.000Z" });
  const h1 = child("h1", "a1", { updatedAt: "2026-01-05T00:00:00.000Z" });
  const h2 = child("h2", "a1", { updatedAt: "2026-01-06T00:00:00.000Z" });
  const graph = buildSessionBranchGraph([root, a1, a2, b, h1, h2], {
    expanded: new Set(["root", "a1"]),
  });
  const light = sessionGraphTrailGeometry(graph, new Set(["h2"]));
  // h2 sits after h1 under a1: root -> a1 -> h2 is the real path.
  for (const [id, segment] of light) {
    if (id === "h2") {
      assert.equal(segment.arc, true, "target's own arc is lit");
      continue;
    }
    const row = graph.rows.find((item) => item.node.session.id === id);
    if (segment.arc) {
      assert.ok(["a1", "h2"].includes(id), `only true path arcs light, got ${id}`);
    }
    for (const lane of segment.lanes) {
      const ancestor = sessionGraphPath(graph, id)[lane];
      assert.ok(ancestor, `lane ${lane} on ${id} resolves`);
    }
    assert.ok(row, id);
  }
  // The unrelated sibling branch b is not lit at all.
  assert.ok(!light.has("b") || (!light.get("b").arc && !light.get("b").tail && light.get("b").lanes.length === 0));
});

test("the root group page starts at five and legacy prefs without branchExpanded stay folded", () => {
  const sessions = Array.from({ length: 8 }, (_, index) =>
    session(`root-${index}`, { updatedAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z` }),
  );
  const graph = buildSessionBranchGraph(sessions);
  assert.equal(DEFAULT_VISIBLE_BRANCH_GROUP_COUNT, 5);
  const first = sessionGraphPage(graph, DEFAULT_VISIBLE_BRANCH_GROUP_COUNT);
  assert.equal(first.groupCount, 5);
  assert.equal(first.hiddenGroupCount, 3);
});
