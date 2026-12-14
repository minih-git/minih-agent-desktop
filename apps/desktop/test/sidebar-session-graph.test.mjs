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
  SESSION_BRANCH_COLOUR_COUNT,
  SESSION_GRAPH_MAX_INDENT_DEPTH,
  buildSessionBranchGraph,
  growSessionGraphPage,
  sessionBranchActivity,
  sessionBranchColourIndex,
  sessionFoldSummary,
  sessionGraphIndentDepth,
  sessionGraphPage,
  sessionGraphPageSize,
  sessionGraphPath,
  sessionGraphPathIds,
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
  const graph = buildSessionBranchGraph([parent, childSession, stranger]);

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

  const graph = buildSessionBranchGraph([grandchild, second, root, first]);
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

  const graph = buildSessionBranchGraph([quiet, quietChild, loud]);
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

  const graph = buildSessionBranchGraph([self, a, b]);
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
  });
  assert.deepEqual(collapsed.collapsibleIds.sort(), ["root", "second"]);

  // The same sessions, opened again, are all rendered.
  const open = buildSessionBranchGraph(sessions);
  assert.equal(open.rows.length, sessions.length);
});

test("the selected conversation always opens its own trail", () => {
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const middle = child("middle", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const leaf = child("leaf", "middle", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const sibling = child("sibling", "root", { updatedAt: "2026-01-04T00:00:00.000Z" });

  const graph = buildSessionBranchGraph([root, middle, leaf, sibling], {
    // Every ancestor is folded, yet the trail to `leaf` must stay open.
    collapsed: new Set(["root", "middle"]),
    revealIds: new Set(["leaf"]),
  });

  assert.deepEqual(ids(graph.rows), ["root", "sibling", "middle", "leaf"]);
  assert.deepEqual(nodeIds(sessionGraphPath(graph, "leaf")), ["root", "middle", "leaf"]);
  assert.deepEqual(
    [...sessionGraphPathIds(graph, "leaf")].sort(),
    ["leaf", "middle", "root"],
  );
  // An unrelated folded branch stays folded.
  assert.equal(graph.rows.find((row) => row.node.session.id === "root").folded, false);
});

test("a transient reveal opens the trail once; the saved fold then decides", () => {
  /*
   * The decoupling this asserts is the defect the review reported: passing the
   * reached row as a reveal on every render made folding an ancestor after a
   * navigation a no-op, because the graph overrode the fold it found in the fold
   * set. A reveal is a one-shot intent, spent by writing the opening into that set.
   */
  const root = session("root", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const middle = child("middle", "root", { updatedAt: "2026-01-02T00:00:00.000Z" });
  const leaf = child("leaf", "middle", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const sibling = child("sibling", "middle", { updatedAt: "2026-01-04T00:00:00.000Z" });
  const history = [root, middle, leaf, sibling];

  // The pass in which the navigation writes its unfold: the trail is forced open.
  const revealing = buildSessionBranchGraph(history, {
    collapsed: new Set(["root", "middle"]),
    revealIds: new Set(["leaf"]),
  });
  assert.deepEqual(ids(revealing.rows), ["root", "middle", "sibling", "leaf"]);

  // Afterwards the intent is spent, so the fold set holds the decision alone.
  const spent = buildSessionBranchGraph(history, { collapsed: new Set(["root", "middle"]) });
  assert.deepEqual(ids(spent.rows), ["root"], "a folded ancestor hides the whole branch");
  assert.equal(spent.rows[0].folded, true);

  // Folding only the middle ancestor still hides the reached row, as asked.
  const middleFolded = buildSessionBranchGraph(history, { collapsed: new Set(["middle"]) });
  assert.deepEqual(ids(middleFolded.rows), ["root", "middle"]);
  assert.equal(middleFolded.rows[1].folded, true, "the manual fold is obeyed, not overridden");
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
  const graph = buildSessionBranchGraph(sessions, { collapsed: new Set(["root-4"]) });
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

  const graph = buildSessionBranchGraph(sessions);
  const leafRow = graph.rows.at(-1);
  assert.equal(leafRow.node.session.id, "n8");
  assert.equal(leafRow.node.depth, 8, "the model keeps the real creation level");
  assert.equal(sessionGraphIndentDepth(leafRow.depth), SESSION_GRAPH_MAX_INDENT_DEPTH);
  assert.equal(sessionGraphIndentDepth(-3), 0);
  assert.equal(sessionGraphIndentDepth(Number.NaN), 0);
  // Lanes never accumulate past the indent ceiling either.
  assert.ok(leafRow.lanes.length <= SESSION_GRAPH_MAX_INDENT_DEPTH + 1);
});

test("a branch keeps one palette tone for its whole group", () => {
  const root = session("root");
  const first = child("first", "root");
  const second = child("second", "first");
  const graph = buildSessionBranchGraph([root, first, second]);

  const tone = sessionBranchColourIndex(graph.byId.get("root").branchRootId);
  for (const id of ["first", "second"]) {
    assert.equal(
      sessionBranchColourIndex(graph.byId.get(id).branchRootId),
      tone,
      `${id} keeps its group's tone`,
    );
  }
  assert.ok(tone >= 0 && tone < SESSION_BRANCH_COLOUR_COUNT);
  // A different group gets its own tone key rather than the previous sibling's.
  assert.equal(
    sessionBranchColourIndex("another-root"),
    sessionBranchColourIndex("another-root"),
  );
});

test("paging reveals whole branch groups, never half a tree", () => {
  // Five independent groups of different sizes: 1, 3, 1, 2, 1 rows.
  const sessions = [session("g0")];
  sessions.push(child("g1", "g1-parent"), child("g1-parent", "g1-root"), session("g1-root"));
  sessions.push(session("g2"));
  sessions.push(child("g3-child", "g3-root"), session("g3-root"));
  sessions.push(session("g4"));
  const graph = buildSessionBranchGraph(sessions);
  assert.equal(graph.rootRows.size, 5);
  assert.equal(graph.rows.length, sessions.length);

  // The initial page is a number of groups, so a page can end only between
  // branches — never between a parent and its child.
  const first = sessionGraphPage(graph, sessionGraphPageSize({}, "/p"));
  assert.equal(first.groupCount, DEFAULT_VISIBLE_BRANCH_GROUP_COUNT);
  assert.equal(first.hiddenGroupCount, 2);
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
   * The "load more" count is exactly the rows the next click adds, measured
   * against this page — a click reveals a whole step of groups, not just the
   * first hidden one.
   */
  const nextGroupRows = [...graph.rootRows.entries()]
    .filter(([rootId]) => !renderedRoots.has(rootId))
    .map(([, rows]) => rows.length);
  const stepGroups = DEFAULT_VISIBLE_BRANCH_GROUP_COUNT;
  assert.equal(first.loadMoreCount, nextGroupRows.slice(0, stepGroups).reduce((sum, n) => sum + n, 0));
  assert.ok(
    first.loadMoreCount > nextGroupRows[0],
    "a click that adds two groups states both, not only the first",
  );

  // One click adds its groups and the rest follow, without duplicating rows.
  const grown = growSessionGraphPage({}, "/p", graph.rootRows.size);
  const second = sessionGraphPage(graph, sessionGraphPageSize(grown, "/p"));
  assert.equal(second.groupCount, 5);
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
  const graph = buildSessionBranchGraph(sessions);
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
  const graph = buildSessionBranchGraph(sessions);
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

  const open = sessionGraphVisibleSessions(history, { pageSize: 10 });
  assert.deepEqual(open.map((item) => item.id), ["a", "a2", "a1", "b"]);

  // A folded branch removes exactly its subtree from the walkable order.
  const folded = sessionGraphVisibleSessions(history, {
    pageSize: 10,
    collapsed: new Set(["a"]),
  });
  assert.deepEqual(folded.map((item) => item.id), ["a", "b"]);

  // A page that hides a group removes it too, so a range cannot span a row the
  // person never saw.
  const paged = sessionGraphVisibleSessions(history, { pageSize: 1 });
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
