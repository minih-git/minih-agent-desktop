/*
  [INPUT]: One project group's visible history (pins already removed), the fold
           and expansion state of the branch view, the session reached from
           outside the list, the one-shot reveal a navigation performs, the
           running/attention status callbacks, the ephemeral child-page state,
           and the sidebar's own row renderer.
  [OUTPUT]: The group's branch rows — parents before children, children ordered
           by attention/running/activity, compact child paging and collapse
           action rows, each row with its continuous connector segments, fold
           node and compact statistics — plus the group's root-page controls.
  [POS]: The branch list of one sidebar project group. It accepts the one graph
         built by `projectBranchStatus`, pages whole root groups, projects trail
         geometry from that graph, and hands each row back to the Sidebar's
         renderer, so selecting, drag, the context menu, the origin tag and the
         hover card are unchanged and the Sidebar's God module does not grow for
         a view.
*/
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import {
  buildSessionBranchGraph,
  sessionGraphBoundaryLanes,
  sessionGraphBoundaryTrailLanes,
  sessionGraphPage,
  sessionGraphPathIds,
  sessionGraphTrailGeometry,
  type SessionBranchGraph,
  type SessionGraphRow,
  type SessionGraphSegmentLight,
} from "../../lib/sidebar-session-graph";
import type { SessionListRow } from "./scheduled-run-groups";
import { SessionBranchChildPageActionRow } from "./SessionBranchRow";
import type { SessionBranchView } from "./useSessionBranchView";

/** Inputs shared by the header summary and the row list, so one graph serves both. */
export type ProjectBranchGraphProps = {
  history: readonly SessionListRow[];
  collapsed: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  childPages: Readonly<Record<string, number>>;
  allChildrenExpanded: ReadonlySet<string>;
  forcedSessionId: string | null;
  revealSessionId: string | null;
  selectedSessionId: string | null | undefined;
  isRunning: (sessionId: string) => boolean;
  isAttention: (sessionId: string) => boolean;
  isPending: (sessionId: string) => boolean;
  isFailed: (sessionId: string) => boolean;
};

/** Build one project's branch graph for both its header summary and its rows. */
export function projectBranchGraph({
  history,
  collapsed,
  expanded,
  childPages,
  allChildrenExpanded,
  forcedSessionId,
  revealSessionId,
  selectedSessionId,
  isRunning,
  isAttention,
  isPending,
  isFailed,
}: ProjectBranchGraphProps): SessionBranchGraph<SessionListRow> {
  const holds = (sessionId: string | null) =>
    Boolean(sessionId) && history.some((session) => session.id === sessionId);
  const revealIds = holds(revealSessionId) ? new Set([revealSessionId as string]) : null;
  const focusIds = selectedSessionId ? new Set([selectedSessionId]) : null;
  return buildSessionBranchGraph(history, {
    collapsed,
    expanded,
    revealIds,
    focusIds,
    childPages,
    allChildrenExpanded,
    isRunning: (session) => isRunning(session.id),
    isAttention: (session) => isAttention(session.id),
    isPending: (session) => isPending(session.id),
    isFailed: (session) => isFailed(session.id),
  });
}

export type SessionBranchRowsProps = {
  /** Project key the page state belongs to. */
  projectKey: string;
  /** Graph already built by the project header; built here when omitted. */
  graph?: SessionBranchGraph<SessionListRow>;
  /** This group's visible history with pins removed. */
  history: readonly SessionListRow[];
  /** Branch-view state: fold sets, child pages, navigation and group paging. */
  view: Pick<
    SessionBranchView,
    | "collapsed"
    | "expanded"
    | "childPages"
    | "allChildrenExpanded"
    | "forcedSessionId"
    | "revealSessionId"
    | "pageStep"
    | "pageSize"
    | "grownPages"
    | "growPage"
    | "collapsePage"
    | "showMoreChildren"
    | "showAllChildren"
    | "collapseChildren"
  >;
  /** Status callbacks and graph already built by the project header. */
  status: {
    graph?: SessionBranchGraph<SessionListRow>;
    isRunning: (sessionId: string) => boolean;
    isAttention: (sessionId: string) => boolean;
    isPending: (sessionId: string) => boolean;
    isFailed: (sessionId: string) => boolean;
  };
  /** The temporarily hovered row, released again on pointer leave. */
  hoverId: string | null;
  /** Selected conversation, whose whole branch stays lit. */
  selectedSessionId: string | null | undefined;
  /**
   * Renders the group's rows. The Sidebar supplies it, so this module never owns
   * a row's behaviour or styling.
   */
  renderRows: (
    sessions: SessionListRow[],
    options: {
      branches: ReadonlyMap<string, SessionGraphRow<SessionListRow>>;
      selectedTrail: ReadonlySet<string>;
      hoverTrail: ReadonlySet<string>;
      trailByNode: ReadonlyMap<string, SessionGraphSegmentLight>;
    },
  ) => ReactNode[];
};

/**
 * One page of one project's branch tree.
 *
 * Only the rows this page reveals reach the row renderer, so a long history
 * mounts one page at a time exactly as the plain list does. The two things a
 * navigation produces stay separate: the reached group is rendered (paging), and
 * the trail above it is force-opened once (folding), after which the saved fold
 * state owns that decision.
 */
export function SessionBranchRows({
  projectKey,
  graph: suppliedGraph,
  history,
  view,
  status,
  hoverId,
  selectedSessionId,
  renderRows,
}: SessionBranchRowsProps) {
  const { t } = useTranslation();
  const { collapsed, expanded, childPages, allChildrenExpanded, forcedSessionId, revealSessionId } = view;
  const { pageSize, grownPages, growPage, collapsePage, showMoreChildren, showAllChildren, collapseChildren } = view;
  // A reached session in another project belongs to that project's group, so
  // this list only forces what it actually holds.
  const holds = (sessionId: string | null) =>
    Boolean(sessionId) && history.some((session) => session.id === sessionId);
  const forcedSessionIds = holds(forcedSessionId) ? new Set([forcedSessionId as string]) : null;
  const graph =
    suppliedGraph ??
    projectBranchGraph({
      history,
      collapsed,
      expanded,
      childPages,
      allChildrenExpanded,
      forcedSessionId,
      revealSessionId,
      selectedSessionId,
      isRunning: status.isRunning,
      isAttention: status.isAttention,
      isPending: status.isPending,
      isFailed: status.isFailed,
    });
  const page = sessionGraphPage(graph, pageSize(projectKey), {
    forcedSessionIds,
    stepGroups: view.pageStep,
  });
  const branches = new Map(page.rows.map((row) => [row.node.session.id, row] as const));
  const selectedTrail = sessionGraphPathIds(graph, selectedSessionId);
  const hoverTrail = sessionGraphPathIds(graph, hoverId);
  // Trail lighting covers both the selected path and the temporary hover path;
  // only segments that belong to a real path are lit in the stylesheet.
  const trailTargets = new Set<string>([...selectedTrail, ...hoverTrail]);
  const trailByNode = sessionGraphTrailGeometry(graph, trailTargets);

  const nodes: ReactNode[] = [];
  const rowOptions = { branches, selectedTrail, hoverTrail, trailByNode };
  // Emit each session row and, right after its whole rendered subtree, every
  // child-page action whose subtree ends there (deepest first). Actions never
  // enter `page.rows` or `flatSessionOrder`.
  const actionsAfterIndex = new Map<number, { action: NonNullable<(typeof page.rows)[number]["pendingChildPage"]>; depth: number }[]>();
  page.rows.forEach((row, index) => {
    const action = row.pendingChildPage;
    if (!action) return;
    let end = index + 1;
    while (end < page.rows.length && page.rows[end].depth > row.depth) end += 1;
    const queue = actionsAfterIndex.get(end - 1) ?? [];
    queue.push({ action, depth: row.depth });
    actionsAfterIndex.set(end - 1, queue);
  });
  for (const queue of actionsAfterIndex.values()) {
    queue.sort((left, right) => right.depth - left.depth);
  }
  const boundaryCache = new Map<string, { lanes: number[]; litLanes: Set<number> }>();
  const boundaryFor = (nextSessionId: string | null | undefined) => {
    if (!nextSessionId) return { lanes: [], litLanes: new Set<number>() };
    const cached = boundaryCache.get(nextSessionId);
    if (cached) return cached;
    const boundary = {
      lanes: sessionGraphBoundaryLanes(graph, nextSessionId),
      litLanes: sessionGraphBoundaryTrailLanes(graph, trailTargets, nextSessionId),
    };
    boundaryCache.set(nextSessionId, boundary);
    return boundary;
  };
  page.rows.forEach((row, index) => {
    nodes.push(...renderRows([row.node.session], rowOptions));
    const actions = actionsAfterIndex.get(index);
    if (!actions) return;
    const nextRow = page.rows[index + 1] ?? null;
    const { lanes, litLanes } = boundaryFor(nextRow?.node.session.id ?? null);
    for (const { action, depth } of actions) {
      nodes.push(
        <SessionBranchChildPageActionRow
          key={`${action.kind}-${action.parentId}`}
          action={action}
          parentDepth={depth}
          lanes={lanes}
          litLanes={litLanes}
          onMore={showMoreChildren}
          onShowAll={showAllChildren}
          onCollapse={collapseChildren}
        />,
      );
    }
  });

  if (page.hiddenGroupCount > 0) {
    // One more page of whole branch groups per click, and the label states the
    // rows that click actually adds — the same contract the plain list's
    // "load more" holds.
    nodes.push(
      <button
        key="load-more-branches"
        type="button"
        className="sidebar-load-more"
        onClick={() => growPage(projectKey, graph.rootRows.size, view.pageStep)}
      >
        {t("nav.loadMoreCount", {
          count: Math.min(page.loadMoreCount, page.hiddenCount),
        })}
      </button>,
    );
  }
  if (page.hiddenGroupCount === 0 && grownPages(projectKey) > 0) {
    nodes.push(
      <button
        key="collapse-more-branches"
        type="button"
        className="sidebar-collapse-more"
        data-action="collapse-branch-sessions"
        onClick={() => collapsePage(projectKey)}
      >
        {t("nav.collapseMoreSessions", { defaultValue: "Show less" })}
      </button>,
    );
  }

  return <>{nodes}</>;
}
