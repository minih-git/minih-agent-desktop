/*
  [INPUT]: The SessionSummary rows one sidebar project group lists, with the
           host's `originSession` creation record, the branch fold sets, the
           child-page state, the status callbacks (running / needs attention),
           and the sessions the caller focuses or reveals.
  [OUTPUT]: That group's branch forest — rows in render order with depth,
           expanded/folded state, continuing ancestor lanes, visible direct
           children and their trailing paging actions, descendant and status
           counts for a folded parent (attention / running), root-to-session
           trails, connector trail lighting, and the collapsible id set.
  [POS]: Pure projection from host session summaries to the sidebar's branch
         list. Sidebar.tsx renders what this module returns. No store read, no
         transcript request, no inference: a creator edge exists only when the
         host recorded one in `originSession`, never from a message, a SessionSend,
         or a shared title.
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
  /** Descendants needing attention (pending permission/ask or failed). */
  attentionDescendantCount: number;
  /** Descendants waiting for a permission or a question card. */
  pendingDescendantCount: number;
  /** Descendants whose last outcome failed. */
  failedDescendantCount: number;
  /** Descendants running right now, excluding those needing attention. */
  runningDescendantCount: number;
  /** Creator inside this project, or null when this row is a root here. */
  parentInProject: SessionGraphNode<T> | null;
};

/**
 * One trailing child-paging action, rendered after the last rendered row of a
 * parent's visible direct children. It is an action row, never a session row.
 */
export type SessionGraphChildPageAction = {
  /** `more-children` pages five more direct children; `collapse-children` returns to the compact three. */
  kind: "more-children" | "collapse-children";
  parentId: string;
  totalCount: number;
  visibleCount: number;
  hiddenCount: number;
};

export type SessionGraphRow<T extends SessionSummary = SessionSummary> = {
  node: SessionGraphNode<T>;
  depth: number;
  /** True when this project lists at least one child, so the row can fold. */
  hasChildren: boolean;
  /** True when this row's branch is open: its visible children are rendered. */
  expanded: boolean;
  /** True when the row shows its folded summary instead of its subtree. */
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
  /** Direct children rendered under this row right now. */
  visibleChildCount: number;
  /** Direct children still hidden behind a "more children" action row. */
  hiddenChildCount: number;
  /**
   * The child page not yet fully shown after this row's rendered subtree, when
   * this row is an expanded parent with hidden direct children. The row list
   * pushes it as one trailing action after the last rendered descendant row.
   */
  pendingChildPage: SessionGraphChildPageAction | null;
};

export type SessionBranchGraph<T extends SessionSummary = SessionSummary> = {
  /** Roots ordered by the most recent activity anywhere inside their branch. */
  roots: SessionGraphNode<T>[];
  /** Session rows in render order, after folding, paging and revealing. */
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
export const SESSION_GRAPH_INDENT_STEP = 14;

/** Deepest level the sidebar indents; deeper branches keep this level. */
export const SESSION_GRAPH_MAX_INDENT_DEPTH = 4;

/** Direct children a parent shows at first when it is expanded. */
export const SESSION_BRANCH_VISIBLE_CHILDREN = 3;

/** Extra direct children one "more children" click adds. */
export const SESSION_BRANCH_CHILDREN_PAGE_STEP = 5;

export type SessionGraphOptions<T extends SessionSummary = SessionSummary> = {
  /** Explicitly folded session ids. Manual fold beats an expanded entry. */
  collapsed?: ReadonlySet<string>;
  /** Explicitly expanded session ids. Empty means every branch starts folded. */
  expanded?: ReadonlySet<string>;
  /**
   * Sessions reached by a navigation (the selected row, a search jump). For the
   * render pass that consumes the intent, each target's ancestors above it are
   * force-expanded compactly; the target itself is not expanded.
   */
  revealIds?: ReadonlySet<string> | null;
  /**
   * Sessions whose own ancestor path reserves a compact direct-child slot in
   * every expanded ancestor. A deep target therefore occupies one of the three
   * first slots instead of opening all its siblings.
   */
  focusIds?: ReadonlySet<string> | null;
  /**
   * Extra child pages per parent, keyed by parent session id. One page adds
   * `SESSION_BRANCH_CHILDREN_PAGE_STEP` direct children. Ephemeral: never saved
   * with sidebar preferences.
   */
  childPages?: Readonly<Record<string, number>>;
  /** Parents whose direct children are all shown at once (ephemeral). */
  allChildrenExpanded?: ReadonlySet<string>;
  /** Whether this session is running right now. */
  isRunning?: (session: T) => boolean;
  /**
   * Whether this session needs attention right now: a pending permission or
   * question card, or a failed outcome. Status semantics live in
   * `sidebar-session-status.ts`; this projection only aggregates them.
   */
  isAttention?: (session: T) => boolean;
  /** Whether this session waits on a permission or question card. */
  isPending?: (session: T) => boolean;
  /** Whether this session's last outcome failed. */
  isFailed?: (session: T) => boolean;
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

/** The ancestor node of `node` at an absolute creation depth, if any. */
function ancestorAtDepth<T extends SessionSummary>(
  node: SessionGraphNode<T>,
  depth: number,
): SessionGraphNode<T> | null {
  let current: SessionGraphNode<T> | null = node;
  let guard = 0;
  while (current && current.depth > depth && guard < 1024) {
    current = current.parentInProject;
    guard += 1;
  }
  return current && current.depth === depth ? current : null;
}

/** Root-to-node path, bounded so a malformed chain cannot loop. */
function nodePath<T extends SessionSummary>(
  node: SessionGraphNode<T>,
): SessionGraphNode<T>[] {
  const path: SessionGraphNode<T>[] = [];
  const seen = new Set<string>();
  let current: SessionGraphNode<T> | null = node;
  while (current && !seen.has(current.session.id)) {
    seen.add(current.session.id);
    path.unshift(current);
    current = current.parentInProject;
  }
  return path;
}

/**
 * One expanded parent's visible direct children for the current page, with the
 * focused child's path reserving a slot when it falls outside the page window.
 */
function visibleDirectChildren<T extends SessionSummary>(
  node: SessionGraphNode<T>,
  options: {
    childPages: Readonly<Record<string, number>>;
    allChildrenExpanded: ReadonlySet<string>;
    forcedChildId: string | null;
    compact: boolean;
  },
): SessionGraphNode<T>[] {
  const children = node.children;
  if (children.length === 0) return [];
  if (!options.compact && options.allChildrenExpanded.has(node.session.id)) {
    return children;
  }
  const pages = options.compact
    ? 0
    : Math.max(Math.trunc(options.childPages[node.session.id] ?? 0), 0);
  const limit = SESSION_BRANCH_VISIBLE_CHILDREN + pages * SESSION_BRANCH_CHILDREN_PAGE_STEP;
  if (children.length <= limit) return children;
  const visible = children.slice(0, limit);
  const forcedId = options.forcedChildId;
  if (forcedId && !visible.some((child) => child.session.id === forcedId)) {
    const forced = children.find((child) => child.session.id === forcedId);
    if (forced) {
      return [...visible.slice(0, Math.max(limit - 1, 0)), forced];
    }
  }
  return visible;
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
  const collapsed = options.collapsed ?? new Set<string>();
  const expandedSet = options.expanded ?? new Set<string>();
  const revealIds = options.revealIds ?? null;
  const focusIds = options.focusIds ?? null;
  const childPages = options.childPages ?? {};
  const allChildrenExpanded = options.allChildrenExpanded ?? new Set<string>();

  // Status is read once per session; attention outranks running, matching the
  // row status priority in `sidebar-session-status.ts`.
  const attentionById = new Map<string, boolean>();
  const pendingById = new Map<string, boolean>();
  const failedById = new Map<string, boolean>();
  const runningById = new Map<string, boolean>();
  const byId = new Map<string, SessionGraphNode<T>>();
  for (const session of sessions) {
    if (byId.has(session.id)) continue;
    const pending = options.isPending?.(session) === true;
    const failed = !pending && options.isFailed?.(session) === true;
    const attention = pending || failed || options.isAttention?.(session) === true;
    const running = !attention && options.isRunning?.(session) === true;
    attentionById.set(session.id, attention);
    pendingById.set(session.id, pending);
    failedById.set(session.id, failed);
    runningById.set(session.id, running);
    byId.set(session.id, {
      session,
      parent: toParent(session),
      depth: 0,
      branchRootId: session.id,
      children: [],
      descendants: [],
      descendantCount: 0,
      attentionDescendantCount: 0,
      pendingDescendantCount: 0,
      failedDescendantCount: 0,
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

  /** Children order: needs-attention first, running next, then recent activity. */
  const compareChildren = (left: SessionGraphNode<T>, right: SessionGraphNode<T>): number => {
    const leftAttention = attentionById.get(left.session.id) === true;
    const rightAttention = attentionById.get(right.session.id) === true;
    if (leftAttention !== rightAttention) return leftAttention ? -1 : 1;
    const leftRunning = runningById.get(left.session.id) === true;
    const rightRunning = runningById.get(right.session.id) === true;
    if (leftRunning !== rightRunning) return leftRunning ? -1 : 1;
    return compareSiblings(left.session, right.session);
  };

  const visit = (node: SessionGraphNode<T>, depth: number, branchRootId: string) => {
    node.depth = depth;
    node.branchRootId = branchRootId;
    node.children.sort(compareChildren);
    const descendants: SessionGraphNode<T>[] = [];
    let attentionCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    let runningCount = 0;
    for (const child of node.children) {
      visit(child, depth + 1, branchRootId);
      descendants.push(child, ...child.descendants);
      const id = child.session.id;
      attentionCount += (attentionById.get(id) ? 1 : 0) + child.attentionDescendantCount;
      pendingCount += (pendingById.get(id) ? 1 : 0) + child.pendingDescendantCount;
      failedCount += (failedById.get(id) ? 1 : 0) + child.failedDescendantCount;
      runningCount += (runningById.get(id) ? 1 : 0) + child.runningDescendantCount;
    }
    node.descendants = descendants;
    node.descendantCount = descendants.length;
    node.attentionDescendantCount = attentionCount;
    node.pendingDescendantCount = pendingCount;
    node.failedDescendantCount = failedCount;
    node.runningDescendantCount = runningCount;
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
   * Navigation reveal force-opens only the ancestors above each reached target,
   * compactly (ignoring saved child pages); the target itself is not expanded.
   * A focus target only reserves a slot in its ancestors' visible direct
   * children. Both maps are derived from the host's parent chain.
   */
  const revealAncestors = new Set<string>();
  const forcedChildByParent = new Map<string, string>();
  const reservePath = (sessionId: string, forceExpand: boolean) => {
    const target = byId.get(sessionId);
    if (!target) return;
    const path = nodePath(target);
    for (let index = 0; index < path.length - 1; index += 1) {
      const ancestor = path[index];
      const child = path[index + 1];
      if (forceExpand) revealAncestors.add(ancestor.session.id);
      if (!forcedChildByParent.has(ancestor.session.id)) {
        forcedChildByParent.set(ancestor.session.id, child.session.id);
      }
    }
  };
  if (revealIds) for (const id of revealIds) reservePath(id, true);
  if (focusIds) for (const id of focusIds) reservePath(id, false);

  const rows: SessionGraphRow<T>[] = [];
  const collapsibleIds = [...byId.values()]
    .filter((node) => node.children.length > 0)
    .map((node) => node.session.id);

  const walk = (node: SessionGraphNode<T>, lanes: number[], rootId: string) => {
    const hasChildren = node.children.length > 0;
    const forcedOpen = revealAncestors.has(node.session.id);
    const expanded =
      hasChildren &&
      (forcedOpen || (expandedSet.has(node.session.id) && !collapsed.has(node.session.id)));
    const folded = hasChildren && !expanded;
    const row: SessionGraphRow<T> = {
      node,
      depth: node.depth,
      hasChildren,
      expanded,
      folded,
      rootId,
      lanes,
      visibleChildCount: 0,
      hiddenChildCount: 0,
      pendingChildPage: null,
    };
    rows.push(row);
    if (!expanded) return;

    const visible = visibleDirectChildren(node, {
      childPages,
      allChildrenExpanded,
      forcedChildId: forcedChildByParent.get(node.session.id) ?? null,
      compact: forcedOpen,
    });
    row.visibleChildCount = visible.length;
    row.hiddenChildCount = node.children.length - visible.length;

    for (let index = 0; index < visible.length; index += 1) {
      const child = visible[index];
      // This node's own lane continues below only while a later visible sibling
      // follows, so the last visible child closes its column instead of drawing
      // a dangling line into a paging action row.
      const continues = index < visible.length - 1;
      walk(child, continues ? [...lanes, node.depth] : lanes, rootId);
    }

    if (row.hiddenChildCount > 0) {
      // The action row follows the whole rendered subtree of this parent's
      // visible children, so it is emitted as a separate render action after
      // this subtree's rows, never as a session row inside `rows`.
      row.pendingChildPage = {
        kind: "more-children",
        parentId: node.session.id,
        totalCount: node.children.length,
        visibleCount: visible.length,
        hiddenCount: row.hiddenChildCount,
      };
    } else if (
      !forcedOpen &&
      node.children.length > SESSION_BRANCH_VISIBLE_CHILDREN &&
      (allChildrenExpanded.has(node.session.id) ||
        Math.max(Math.trunc(childPages[node.session.id] ?? 0), 0) > 0)
    ) {
      // Explicitly showing every direct child (or paging past the compact
      // three) keeps a reversible trailing "collapse" action, so opening the
      // list never strands the reader with no way back to the compact view.
      row.pendingChildPage = {
        kind: "collapse-children",
        parentId: node.session.id,
        totalCount: node.children.length,
        visibleCount: visible.length,
        hiddenCount: 0,
      };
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

/** Which connector segments of one row belong to an active trail. */
export type SessionGraphSegmentLight = {
  arc: boolean;
  tail: boolean;
  lanes: readonly number[];
};

/**
 * Connector segments on the real root-to-target path of one or more targets.
 *
 * A row carries lanes for unrelated ancestors; lighting a whole row would paint
 * those edges too. Here a lane is lit only when it belongs to the target's path
 * and the next path child renders after this row, which keeps a long lane across
 * earlier sibling subtrees continuous without touching any unrelated edge.
 */
export function sessionGraphTrailGeometry<T extends SessionSummary>(
  graph: SessionBranchGraph<T>,
  targetSessionIds: ReadonlySet<string> | readonly string[] | null | undefined,
): Map<string, SessionGraphSegmentLight> {
  const accumulated = new Map<string, { arc: boolean; tail: boolean; lanes: Set<number> }>();
  if (!targetSessionIds) return new Map();
  const order = new Map<string, number>();
  graph.rows.forEach((row, index) => order.set(row.node.session.id, index));
  const targets = targetSessionIds instanceof Set ? [...targetSessionIds] : [...targetSessionIds];
  for (const targetId of targets) {
    if (!graph.byId.has(targetId)) continue;
    const path = sessionGraphPath(graph, targetId);
    const trailIds = new Set(path.map((node) => node.session.id));
    const targetRowOrder = order.get(targetId);
    if (targetRowOrder === undefined) continue;
    for (const row of graph.rows) {
      const rowOrder = order.get(row.node.session.id);
      if (rowOrder === undefined) continue;
      let entry = accumulated.get(row.node.session.id);
      const ensure = () => {
        if (!entry) {
          entry = { arc: false, tail: false, lanes: new Set<number>() };
          accumulated.set(row.node.session.id, entry);
        }
        return entry;
      };
      if (trailIds.has(row.node.session.id) && row.node.parentInProject !== null) {
        ensure().arc = true;
      }
      if (row.expanded && trailIds.has(row.node.session.id)) {
        const next = path[row.depth + 1];
        if (next && next.parentInProject?.session.id === row.node.session.id) {
          ensure().tail = true;
        }
      }
      for (const laneDepth of row.lanes) {
        const ancestor = ancestorAtDepth(row.node, laneDepth);
        if (!ancestor) continue;
        const pathAncestor = path[laneDepth];
        if (!pathAncestor || pathAncestor.session.id !== ancestor.session.id) continue;
        const next = path[laneDepth + 1];
        if (!next || next.parentInProject?.session.id !== ancestor.session.id) continue;
        const nextOrder = order.get(next.session.id);
        if (nextOrder === undefined) continue;
        if (rowOrder < nextOrder) ensure().lanes.add(laneDepth);
      }
    }
    // Keep the target row readable in the path even if no segment was added.
    if (!accumulated.has(targetId)) {
      accumulated.set(targetId, { arc: false, tail: false, lanes: new Set<number>() });
    }
  }
  const result = new Map<string, SessionGraphSegmentLight>();
  for (const [id, entry] of accumulated) {
    result.set(id, { arc: entry.arc, tail: entry.tail, lanes: [...entry.lanes] });
  }
  return result;
}

/**
 * Ancestor lanes that must continue across the paging action row(s) emitted
 * before `nextSessionId`.
 *
 * The action row is not a session row, but the columns of ancestors whose
 * branches continue into the next session row still have to pass through it;
 * otherwise the graph breaks at every "N more sub-sessions" footer. The column
 * that connects to the next row's own arc is included even when that row is the
 * last sibling, because its arc starts at that column's top edge.
 */
export function sessionGraphBoundaryLanes<T extends SessionSummary>(
  graph: SessionBranchGraph<T>,
  nextSessionId: string | null | undefined,
): number[] {
  if (!nextSessionId) return [];
  const nextRow = graph.rows.find((row) => row.node.session.id === nextSessionId);
  if (!nextRow) return [];
  const depths = new Set<number>(nextRow.lanes);
  if (nextRow.node.parentInProject !== null && nextRow.depth > 0) {
    depths.add(nextRow.depth - 1);
  }
  return [...depths]
    .filter((depth) => depth >= 0 && depth < nextRow.depth)
    .sort((left, right) => left - right);
}

/**
 * Which of the boundary lanes before `nextSessionId` belong to an active
 * root-to-target trail. Uses the same rule as session rows, except the boundary
 * sits at the top of the next row: a lane is on the path when the next row is
 * at or before the path's child under that ancestor.
 */
export function sessionGraphBoundaryTrailLanes<T extends SessionSummary>(
  graph: SessionBranchGraph<T>,
  targetSessionIds: ReadonlySet<string> | readonly string[] | null | undefined,
  nextSessionId: string | null | undefined,
): Set<number> {
  const result = new Set<number>();
  if (!targetSessionIds || !nextSessionId) return result;
  const nextRow = graph.rows.find((row) => row.node.session.id === nextSessionId);
  if (!nextRow) return result;
  const order = new Map<string, number>();
  graph.rows.forEach((row, index) => order.set(row.node.session.id, index));
  const nextOrder = order.get(nextSessionId);
  if (nextOrder === undefined) return result;
  const active = sessionGraphBoundaryLanes(graph, nextSessionId);
  if (active.length === 0) return result;
  const targets = targetSessionIds instanceof Set ? [...targetSessionIds] : [...targetSessionIds];
  for (const targetId of targets) {
    if (!graph.byId.has(targetId)) continue;
    const path = sessionGraphPath(graph, targetId);
    for (const depth of active) {
      const ancestor = ancestorAtDepth(nextRow.node, depth);
      const pathAncestor = path[depth];
      if (!ancestor || !pathAncestor || pathAncestor.session.id !== ancestor.session.id) continue;
      const next = path[depth + 1];
      if (!next) continue;
      const nextChildOrder = order.get(next.session.id);
      if (nextChildOrder === undefined) continue;
      if (nextOrder <= nextChildOrder) result.add(depth);
    }
  }
  return result;
}

/** How many indent steps a depth may draw, so a deep branch cannot eat the width. */
export function sessionGraphIndentDepth(depth: number): number {
  if (!Number.isFinite(depth)) return 0;
  return Math.min(Math.max(Math.trunc(depth), 0), SESSION_GRAPH_MAX_INDENT_DEPTH);
}

/**
 * Branch groups one page reveals.
 *
 * A branch is paged by its root group, not by row: half a tree is not a smaller
 * tree, and a page that ended between a parent and its child would read as if
 * the child had no creator. Five groups is roughly the row count the plain
 * list's initial page holds.
 */
export const DEFAULT_VISIBLE_BRANCH_GROUP_COUNT = 5;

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
 * function's answer and not the group's full history: a folded branch, hidden
 * direct children and an unloaded page hold rows the person cannot see.
 * `SessionBranchRows` renders exactly these ids; child-paging action rows are
 * not sessions and never appear here.
 */
export function sessionGraphVisibleSessions<T extends SessionSummary>(
  history: readonly T[],
  options: SessionGraphOptions<T> & {
    pageSize: number;
    /** Sessions reached from outside the list; their groups are rendered too. */
    forcedSessionIds?: ReadonlySet<string> | null;
    stepGroups?: number;
  },
): T[] {
  const graph = buildSessionBranchGraph(history, options);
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
 * A folded row states how much work it hides; the counts come from the graph,
 * so the badge can never claim a descendant the list dropped.
 */
export function sessionFoldSummary<T extends SessionSummary>(
  node: SessionGraphNode<T>,
): {
  descendants: number;
  running: number;
  attention: number;
  pending: number;
  failed: number;
} {
  return {
    descendants: node.descendantCount,
    running: node.runningDescendantCount,
    attention: node.attentionDescendantCount,
    pending: node.pendingDescendantCount,
    failed: node.failedDescendantCount,
  };
}
