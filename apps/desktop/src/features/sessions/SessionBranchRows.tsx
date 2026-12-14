/*
  [INPUT]: One project group's visible history (pins already removed), the fold
           state of the branch view, the session reached from outside the list,
           the one-shot unfold a navigation performs, the sessions running right
           now, and the sidebar's own row renderer.
  [OUTPUT]: The group's branch rows — parents before children, siblings by
           recent activity, each with its connector arc, fold node and badge,
           plus the group's branch toolbar and its page controls.
  [POS]: The branch list of one sidebar project group. It builds the graph,
         pages it, and hands each row back to the Sidebar's renderer, so
         selecting, drag, the context menu, the origin tag and the hover card are
         unchanged and the Sidebar's God module does not grow for a view.
*/
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import {
  buildSessionBranchGraph,
  sessionGraphPage,
  sessionGraphPathIds,
  type SessionGraphRow,
} from "../../lib/sidebar-session-graph";
import type { SessionListRow } from "./scheduled-run-groups";
import { SessionBranchFoldAll } from "./SessionBranchToolbar";

export type SessionBranchRowsProps = {
  /** Project key the page state belongs to. */
  projectKey: string;
  /** This group's visible history with pins removed. */
  history: readonly SessionListRow[];
  /** Folded branch ids. */
  collapsed: ReadonlySet<string>;
  /** Root groups this page reveals. */
  pageSize: number;
  /** Whether this session is running right now. */
  isRunning: (sessionId: string) => boolean;
  /**
   * The session reached from outside the list: PAGING only. Its whole root group
   * is rendered even on a later page, and it stays that way while it is the
   * reached session. It opens no fold.
   */
  forcedSessionId: string | null;
  /**
   * The one-shot unfold a navigation performs: the trail above this session is
   * force-opened for the single render pass before that opening reaches the fold
   * set. Afterwards the fold set decides, so a manual fold of an ancestor sticks.
   */
  revealSessionId: string | null;
  /** Groups one "load more" click adds, so its label matches real growth. */
  stepGroups: number;
  /** The temporarily hovered row, released again on pointer leave. */
  hoverId: string | null;
  /** Selected conversation, whose whole branch stays lit. */
  selectedSessionId: string | null | undefined;
  onGrowPage: (projectKey: string, groupCount: number, grownGroups?: number) => void;
  onCollapsePage: (projectKey: string) => void;
  /** Pages this group has grown past its initial page, for "show less". */
  grownPages: number;
  onSetFolds: (sessionIds: readonly string[], collapsed: boolean) => void;
  /**
   * Renders the group's rows. The Sidebar supplies it, so this module never
   * owns a row's behaviour or styling.
   */
  renderRows: (
    sessions: SessionListRow[],
    options: {
      branches: ReadonlyMap<string, SessionGraphRow<SessionListRow>>;
      selectedTrail: ReadonlySet<string>;
      hoverTrail: ReadonlySet<string>;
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
  history,
  collapsed,
  forcedSessionId,
  revealSessionId,
  pageSize,
  stepGroups,
  isRunning,
  hoverId,
  selectedSessionId,
  onGrowPage,
  onCollapsePage,
  grownPages,
  onSetFolds,
  renderRows,
}: SessionBranchRowsProps) {
  const { t } = useTranslation();
  // A reached session in another project belongs to that project's group, so
  // this list only forces what it actually holds.
  const holds = (sessionId: string | null) =>
    Boolean(sessionId) && history.some((session) => session.id === sessionId);
  const forcedSessionIds = holds(forcedSessionId) ? new Set([forcedSessionId as string]) : null;
  const revealIds = holds(revealSessionId) ? new Set([revealSessionId as string]) : null;
  const graph = buildSessionBranchGraph(history, {
    collapsed,
    // Only the navigation's own trail is force-opened, and only for the pass in
    // which it is being written into the fold set.
    revealIds,
    isRunning: (session) => isRunning(session.id),
  });
  const page = sessionGraphPage(graph, pageSize, { forcedSessionIds, stepGroups });
  const branches = new Map(page.rows.map((row) => [row.node.session.id, row] as const));
  const selectedTrail = sessionGraphPathIds(graph, selectedSessionId);
  const hoverTrail = sessionGraphPathIds(graph, hoverId);

  const nodes: ReactNode[] = [
    <div key="branch-toolbar" className="sidebar-branch-toolbar">
      <span className="sidebar-branch-count">
        {t("nav.sessionBranchCount", {
          count: graph.rows.length,
          defaultValue: "{{count}} in branches",
        })}
      </span>
      <SessionBranchFoldAll
        graph={graph}
        collapsed={collapsed}
        onSetAll={(nextCollapsed) => onSetFolds(graph.collapsibleIds, nextCollapsed)}
      />
    </div>,
    ...renderRows(
      page.rows.map((row) => row.node.session),
      { branches, selectedTrail, hoverTrail },
    ),
  ];

  if (page.hiddenGroupCount > 0) {
    // One more page of whole branch groups per click, and the label states the
    // rows that click actually adds — the same contract the plain list's
    // "load more" holds.
    nodes.push(
      <button
        key="load-more-branches"
        type="button"
        className="sidebar-load-more"
        onClick={() => onGrowPage(projectKey, graph.rootRows.size, stepGroups)}
      >
        {t("nav.loadMoreCount", {
          count: Math.min(page.loadMoreCount, page.hiddenCount),
        })}
      </button>,
    );
  }
  if (page.hiddenGroupCount === 0 && grownPages > 0) {
    nodes.push(
      <button
        key="collapse-more-branches"
        type="button"
        className="sidebar-collapse-more"
        data-action="collapse-branch-sessions"
        onClick={() => onCollapsePage(projectKey)}
      >
        {t("nav.collapseMoreSessions", { defaultValue: "Show less" })}
      </button>,
    );
  }

  return <>{nodes}</>;
}
