/*
  [INPUT]: The SessionSummary rows one sidebar project group lists, with the
           host's `originSession` creation record plus the sessions the caller
           wants revealed (the selected conversation, and one opened from search
           or from a hover card).
  [OUTPUT]: That group's branch forest — rows in render order with depth, each
           row's branch colour key and continuing ancestor lanes, descendant and
           running-descendant counts for a folded parent, a root-to-session
           trail, and the collapsible id set.
  [POS]: Pure projection from host session summaries to the sidebar's branch
         list. Sidebar.tsx renders what this module returns. No store read, no
         transcript request, no inference: a creator edge exists only when the
         host recorded one in `originSession`, never from a message, a
         SessionSend, or a shared title.
*/
import type { SessionSummary } from "@minih-agent/shared";

/**
 * The session that created another one, as the host resolved it.
 *
 * `available` is false once that creator is gone; the creation record stays
 * real, so the row keeps its origin tag and becomes a root here.
 */
export type SessionGraphParent = {
  sessionId: string;
  title: string;
  available: boolean;
};

export type SessionGraphNode<T extends SessionSummary = SessionSummary> = {
  session: T;
  /** Creation record, or null for a session nothing created. */
  parent: SessionGraphParent | null;
  /** 0 for a root, one more per creation level. */
  depth: number;
  /** Root of this session's branch: the colour key of the whole group. */
  branchRootId: string;
  children: SessionGraphNode<T>[];
  /** Every node below this one, in tree order. */
  descendants: SessionGraphNode<T>[];
  /** Descendant count, shown on a folded row. */
  descendantCount: number;
  /** Descendants running right now, shown on a folded row. */
  runningDescendantCount: number;
  /** Creator inside this project, or null when this row is a root here. */
  parentInProject: SessionGraphNode<T> | null;
};

export type SessionGraphRow<T extends SessionSummary = SessionSummary> = {
  node: SessionGraphNode<T>;
  depth: number;
  /** True when this project lists at least one child, so the row can fold. */
  hasChildren: boolean;
  /** True when this row's branch is open: its children are rendered below it. */
  expanded: boolean;
  /** True when the row shows a folded descendant badge instead of its subtree. */
  folded: boolean;
  /** Root of this row's branch: the group paging counts, one page at a time. */
  rootId: string;
  /**
   * Depths of ancestors whose branch continues past this row.
   *
   * An ancestor with a later sibling keeps its lane drawn through the subtree
   * above that sibling, which is what makes the list read as a graph instead of
   * a set of indented rows.
   */
  lanes: number[];
};

export type SessionBranchGraph<T extends SessionSummary = SessionSummary> = {
  /** Roots ordered by the most recent activity anywhere inside their branch. */
  roots: SessionGraphNode<T>[];
  /** Rows in render order, after folding and revealing. */
  rows: SessionGraphRow<T>[];
  byId: Map<string, SessionGraphNode<T>>;
  /**
   * Sessions whose creator exists but cannot be drawn here: unreachable,
   * archived away, filtered out, or living in another project. They are roots
   * in this list, and their own origin tag still names the creator.
   */
  externalParentIds: Set<string>;
  /** Collapsible ids of this graph, for "collapse all". */
  collapsibleIds: string[];
  /**
   * Rendered rows of each root group, in render order.
   *
   * A group is one branch: paging reveals whole groups, so a page never ends in
   * the middle of a branch and the "load more" label states exactly how many
   * rows the click adds.
   */
  rootRows: Map<string, SessionGraphRow<T>[]>;
};

/** One stable indent step per creation level, in pixels. */
export const SESSION_GRAPH_INDENT_STEP = 15;

/** Deepest level the sidebar indents; deeper branches keep this level. */
export const SESSION_GRAPH_MAX_INDENT_DEPTH = 4;

/** Size of the branch palette. A root keeps one tone for its whole group. */
export const SESSION_BRANCH_COLOUR_COUNT = 6;

export type SessionGraphOptions<T extends SessionSummary = SessionSummary> = {
  /** Collapsed session ids. Only a row with children can be folded. */
  collapsed?: ReadonlySet<string>;
  /**
   * Sessions whose own trail is force-opened for this render pass.
   *
   * Transient by contract: the caller passes this only while a navigation is
   * still writing the opened ancestors into its fold state, then drops it. The
   * reached session and its ancestors are rendered even when a fold would hide
   * them, because a row whose creator is invisible reads as an orphan. Nothing
   * else is opened, so a manual fold elsewhere keeps hiding its subtree — and a
   * fold the reader makes after navigation is not overridden by a permanent
   * force-open rule.
   */
  revealIds?: ReadonlySet<string> | null;
  /** Whether this session is running right now. */
  isRunning?: (session: T) => boolean;
};

function toParent(session: SessionSummary): SessionGraphParent | null {
  const parent = session.originSession;
  const sessionId = parent?.sessionId?.trim();
  if (!parent || !sessionId) return null;
  return {
    sessionId,
    title: parent.title ?? "",
    available: parent.available === true,
  };
}

function timeValue(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Latest activity of one session; creation counts when it is newer. */
function latestActivity(session: SessionSummary): number {
  return Math.max(timeValue(session.updatedAt), timeValue(session.createdAt));
}

/**
 * Sibling order: newest activity first, then newest creation, then id.
 *
 * A parent always precedes its children because the walk emits it first; this
 * only orders siblings inside one parent.
 */
function compareSiblings(a: SessionSummary, b: SessionSummary): number {
  const byUpdated = timeValue(b.updatedAt) - timeValue(a.updatedAt);
  if (byUpdated !== 0) return byUpdated;
  const byCreated = timeValue(b.createdAt) - timeValue(a.createdAt);
  if (byCreated !== 0) return byCreated;
  return a.id.localeCompare(b.id);
}

/** The most recent activity anywhere inside one branch. */
export function sessionBranchActivity<T extends SessionSummary>(
  node: SessionGraphNode<T>,
): number {
  let latest = latestActivity(node.session);
  for (const descendant of node.descendants) {
    latest = Math.max(latest, latestActivity(descendant.session));
  }
  return latest;
}

/**
 * Build one project group's branch forest.
 *
 * `sessions` is the visible list of that one project, so a creator in another
 * project can never make a row here look nested under a session this list does
 * not contain. A creator that is missing, unavailable, or out of list scope
 * leaves the session a root and is reported in `externalParentIds`.
 */
export function buildSessionBranchGraph<T extends SessionSummary>(
  sessions: readonly T[],
  options: SessionGraphOptions<T> = {},
): SessionBranchGraph<T> {
  const isRunning = options.isRunning;
  const collapsed = options.collapsed ?? new Set<string>();
  const revealIds = options.revealIds ?? null;

  const byId = new Map<string, SessionGraphNode<T>>();
  for (const session of sessions) {
    if (byId.has(session.id)) continue;
    byId.set(session.id, {
      session,
      parent: toParent(session),
      depth: 0,
      branchRootId: session.id,
      children: [],
      descendants: [],
      descendantCount: 0,
      runningDescendantCount: 0,
      parentInProject: null,
    });
  }

  const externalParentIds = new Set<string>();
  const roots: SessionGraphNode<T>[] = [];

  for (const node of byId.values()) {
    const parent = node.parent;
    const creator =
      parent && parent.sessionId !== node.session.id ? byId.get(parent.sessionId) : undefined;
    if (!creator) {
      // A self-reference is treated like any other undrawable creator: the row
      // stays a root instead of creating an edge the walk would follow forever.
      if (parent) externalParentIds.add(node.session.id);
      roots.push(node);
      continue;
    }
    node.parentInProject = creator;
    creator.children.push(node);
  }

  // A cycle that survived the self-check (a→b, b→a) leaves its members off
  // every root list. Break it by detaching one member from its creator and
  // promoting it to a root, so every session is reachable exactly once and no
  // walk can follow the loop forever.
  const reached = new Set<string>();
  const mark = (node: SessionGraphNode<T>) => {
    if (reached.has(node.session.id)) return;
    reached.add(node.session.id);
    for (const child of node.children) mark(child);
  };
  for (const root of roots) mark(root);
  for (const node of byId.values()) {
    if (reached.has(node.session.id)) continue;
    const creator = node.parentInProject;
    if (creator) {
      // Detach the reverse edge as well: leaving the node in its creator's
      // children would keep the cycle intact.
      creator.children = creator.children.filter((child) => child !== node);
    }
    node.parentInProject = null;
    externalParentIds.add(node.session.id);
    roots.push(node);
    mark(node);
  }

  const visit = (node: SessionGraphNode<T>, depth: number, branchRootId: string) => {
    node.depth = depth;
    node.branchRootId = branchRootId;
    node.children.sort((left, right) => compareSiblings(left.session, right.session));
    const descendants: SessionGraphNode<T>[] = [];
    for (const child of node.children) {
      visit(child, depth + 1, branchRootId);
      descendants.push(child, ...child.descendants);
    }
    node.descendants = descendants;
    node.descendantCount = descendants.length;
    node.runningDescendantCount = isRunning
      ? descendants.filter((item) => isRunning(item.session)).length
      : 0;
  };
  for (const root of roots) visit(root, 0, root.session.id);

  roots.sort((left, right) => {
    const byActivity = sessionBranchActivity(right) - sessionBranchActivity(left);
    if (byActivity !== 0) return byActivity;
    const byCreated = timeValue(right.session.createdAt) - timeValue(left.session.createdAt);
    if (byCreated !== 0) return byCreated;
    return left.session.id.localeCompare(right.session.id);
  });

  /*
   * A reached session keeps only its own trail open. `forcedOpen` holds the
   * reached row and every ancestor above it; a fold on any other row is obeyed,
   * so manual folding stays meaningful next to a forced reveal.
   */
  const forcedOpen = new Set<string>();
  if (revealIds) {
    for (const sessionId of revealIds) {
      let current: SessionGraphNode<T> | null = byId.get(sessionId) ?? null;
      // Bounded by the node count: a malformed parent chain cannot hang the
      // render loop the way an unbounded walk could.
      for (let step = 0; current && step <= byId.size; step += 1) {
        forcedOpen.add(current.session.id);
        current = current.parentInProject;
      }
    }
  }

  const rows: SessionGraphRow<T>[] = [];
  // Every node with children can fold, including one inside a folded subtree:
  // "expand all" must be able to open a branch a person never saw.
  const collapsibleIds = [...byId.values()]
    .filter((node) => node.children.length > 0)
    .map((node) => node.session.id);
  const walk = (node: SessionGraphNode<T>, lanes: number[], rootId: string) => {
    const hasChildren = node.children.length > 0;
    const folded =
      hasChildren && collapsed.has(node.session.id) && !forcedOpen.has(node.session.id);
    rows.push({
      node,
      depth: node.depth,
      hasChildren,
      expanded: hasChildren && !folded,
      folded,
      rootId,
      lanes,
    });
    for (let index = 0; index < node.children.length; index += 1) {
      const child = node.children[index];
      // A folded row hides its subtree, but a reached session still shows the one
      // child that leads to it: hiding that child would make the reached row an
      // orphan of a collapsed parent.
      if (folded && !forcedOpen.has(child.session.id)) continue;
      // This node's own lane continues below only while a later sibling follows,
      // so a last child closes its column instead of drawing a dangling line.
      const continues = index < node.children.length - 1;
      walk(child, continues ? [...lanes, node.depth] : lanes, rootId);
    }
  };
  for (const root of roots) {
    // Root lanes are not carried: each root starts its own column, and a root
    // keeps no vertical line above it.
    walk(root, [], root.session.id);
  }

  const rootRows = new Map<string, SessionGraphRow<T>[]>();
  for (const row of rows) {
    const group = rootRows.get(row.rootId);
    if (group) group.push(row);
    else rootRows.set(row.rootId, [row]);
  }

  return { roots, rows, byId, externalParentIds, collapsibleIds, rootRows };
}

/** The root-to-session trail, used for the highlight and the breadcrumb. */
export function sessionGraphPath<T extends SessionSummary>(
  graph: SessionBranchGraph<T>,
  sessionId: string,
): SessionGraphNode<T>[] {
  let current: SessionGraphNode<T> | null = graph.byId.get(sessionId) ?? null;
  const trail: SessionGraphNode<T>[] = [];
  while (current) {
    trail.unshift(current);
    current = current.parentInProject;
  }
  return trail;
}

/**
 * Trail ids of one session.
 *
 * The sidebar uses this for the selected row's highlight and, on hover, for the
 * temporary highlight it removes again on pointer leave.
 */
export function sessionGraphPathIds<T extends SessionSummary>(
  graph: SessionBranchGraph<T> | null | undefined,
  sessionId: string | null | undefined,
): ReadonlySet<string> {
  if (!graph || !sessionId) return new Set<string>();
  return new Set(sessionGraphPath(graph, sessionId).map((node) => node.session.id));
}

/** How many indent steps a depth may draw, so a deep branch cannot eat the width. */
export function sessionGraphIndentDepth(depth: number): number {
  if (!Number.isFinite(depth)) return 0;
  return Math.min(Math.max(Math.trunc(depth), 0), SESSION_GRAPH_MAX_INDENT_DEPTH);
}

/**
 * The branch palette index of a root.
 *
 * Keyed by the root's own id, so a group keeps one low-saturation tone across
 * renders and reorderings instead of changing hue when its siblings change.
 */
export function sessionBranchColourIndex(rootId: string): number {
  let hash = 2166136261;
  for (let index = 0; index < rootId.length; index += 1) {
    hash ^= rootId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % SESSION_BRANCH_COLOUR_COUNT;
}

/**
 * Branch groups one page reveals.
 *
 * A branch is paged by its root group, not by row: half a tree is not a smaller
 * tree, and a page that ended between a parent and its child would read as if
 * the child had no creator. Three groups is roughly the row count the plain
 * list's initial page holds.
 */
export const DEFAULT_VISIBLE_BRANCH_GROUP_COUNT = 3;

/** Stored groups-per-page of one project: the initial page, or a grown one. */
export function sessionGraphPageSize(counts: Record<string, number>, projectKey: string): number {
  const count = counts[projectKey];
  return typeof count === "number" && count > DEFAULT_VISIBLE_BRANCH_GROUP_COUNT
    ? count
    : DEFAULT_VISIBLE_BRANCH_GROUP_COUNT;
}

/**
 * One "load more" step adds `grownGroups` groups, clamped to the groups that
 * exist and never shrinking the current page.
 *
 * `groups` survives a group shrinking for the same reason the plain list's page
 * does: a session deleted elsewhere must not fold rows back under the reader.
 */
export function growSessionGraphPage(
  counts: Record<string, number>,
  projectKey: string,
  groupCount: number,
  grownGroups = DEFAULT_VISIBLE_BRANCH_GROUP_COUNT,
): Record<string, number> {
  const current = sessionGraphPageSize(counts, projectKey);
  return {
    ...counts,
    [projectKey]: Math.min(
      current + Math.max(Math.trunc(grownGroups), 1),
      Math.max(groupCount, current),
    ),
  };
}

export type SessionGraphPage<T extends SessionSummary = SessionSummary> = {
  rows: SessionGraphRow<T>[];
  /** Rows the next "load more" adds, measured against this page. */
  loadMoreCount: number;
  /** Rows this page does not render. */
  hiddenCount: number;
  /** Root groups fully inside the page. */
  groupCount: number;
  hiddenGroupCount: number;
  /** Groups shown only because a forced session lives in them. */
  outsidePageGroupIds: string[];
};

/**
 * The branch view's page of whole branch groups.
 *
 * Two independent reasons can put a group on screen, and conflating them was a
 * bug worth naming:
 *
 *  - PAGING says which groups the reader has loaded. It only grows when the
 *    reader asks; nothing here changes it.
 *  - FORCED VISIBILITY says a session was reached from outside the list (the
 *    selected conversation, a search hit, a hover-card link, the header crumb).
 *    Its whole root group is rendered with a complete trail, so navigation never
 *    lands on a row whose creator is on an unloaded page — and it stays rendered
 *    for as long as that session is the reached one, independent of any fold
 *    state the reader changes afterwards.
 *
 * `loadMoreCount` is the real row difference: it recounts the page with the next
 * step of groups applied, so a page that already shows a later group out of
 * order still reports exactly what one click adds.
 */
export function sessionGraphPage<T extends SessionSummary>(
  graph: SessionBranchGraph<T>,
  visibleGroups: number,
  options: { forcedSessionIds?: ReadonlySet<string> | null; stepGroups?: number } = {},
): SessionGraphPage<T> {
  const count = Math.max(Math.trunc(visibleGroups), 0);
  const step = Math.max(Math.trunc(options.stepGroups ?? DEFAULT_VISIBLE_BRANCH_GROUP_COUNT), 1);

  const pageGroups: string[] = [];
  for (const [rootId] of graph.rootRows) {
    if (pageGroups.length >= count) break;
    pageGroups.push(rootId);
  }

  const forcedGroups = new Set<string>();
  for (const sessionId of options.forcedSessionIds ?? []) {
    // Resolve through the node, not the rendered rows: a fold hides the reached
    // session from `rows`, and looking it up there would drop its whole group —
    // the parent would vanish instead of staying folded.
    const node = graph.byId.get(sessionId);
    if (node) forcedGroups.add(node.branchRootId);
  }
  const outsidePageGroupIds = [...forcedGroups].filter((rootId) => !pageGroups.includes(rootId));

  const rows: SessionGraphRow<T>[] = [];
  graph.rootRows.forEach((groupRows, rootId) => {
    if (!pageGroups.includes(rootId) && !forcedGroups.has(rootId)) return;
    rows.push(...groupRows);
  });

  /*
   * The next click reveals the groups the page order places next, so measure the
   * rows it really adds: walk the page order from the beginning and count the
   * rows of every group that is neither on this page nor already forced, until
   * `count + step` positions have been considered. Counting them in page order —
   * not position order among the hidden groups — keeps the label honest when a
   * forced group sits inside the next step.
   */
  const shownIds = new Set([...pageGroups, ...forcedGroups]);
  let nextPageRows = 0;
  let considered = 0;
  for (const [rootId, groupRows] of graph.rootRows) {
    if (considered >= count + step) break;
    considered += 1;
    if (!shownIds.has(rootId)) nextPageRows += groupRows.length;
  }

  return {
    rows,
    loadMoreCount: nextPageRows,
    hiddenCount: Math.max(graph.rows.length - rows.length, 0),
    groupCount: pageGroups.length,
    hiddenGroupCount: Math.max(graph.rootRows.size - shownIds.size, 0),
    outsidePageGroupIds,
  };
}

/**
 * The sessions branch mode actually renders for one project group, in order.
 *
 * Shift-click range selection walks the order on screen, so it must be this
 * function's answer and not the group's full history: a folded branch and an
 * unloaded page hold rows the person cannot see. `SessionBranchRows` renders
 * exactly these ids.
 */
export function sessionGraphVisibleSessions<T extends SessionSummary>(
  history: readonly T[],
  options: {
    collapsed?: ReadonlySet<string>;
    revealIds?: ReadonlySet<string> | null;
    isRunning?: (session: T) => boolean;
    pageSize: number;
    /** Sessions reached from outside the list; their groups are rendered too. */
    forcedSessionIds?: ReadonlySet<string> | null;
    stepGroups?: number;
  },
): T[] {
  const graph = buildSessionBranchGraph(history, {
    collapsed: options.collapsed,
    isRunning: options.isRunning,
  });
  return sessionGraphPage(graph, options.pageSize, {
    forcedSessionIds: options.forcedSessionIds,
    stepGroups: options.stepGroups,
  }).rows.map((row) => row.node.session);
}

/**
 * Whether a row draws a connector to the parent above it.
 *
 * An independent session, or one whose creator is outside this project's list,
 * draws no arc: the weak, link-free row is how "nothing created this" reads.
 */
export function sessionRowHasBranchLink<T extends SessionSummary>(
  row: SessionGraphRow<T>,
): boolean {
  return row.node.parentInProject !== null;
}

/**
 * The fold state an expanded/collapsed pair of badges reports.
 *
 * A folded row states how much work it hides; the count comes from the graph,
 * so the badge can never claim a descendant the list dropped.
 */
export function sessionFoldSummary<T extends SessionSummary>(
  node: SessionGraphNode<T>,
): { descendants: number; running: number } {
  return { descendants: node.descendantCount, running: node.runningDescendantCount };
}
