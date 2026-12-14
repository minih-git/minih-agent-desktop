/*
  [INPUT]: One project group's current page of sessions, the page counters the
           plain list already computed, and the sidebar's own row renderer.
  [OUTPUT]: The group's recent-list rows under their time headers, plus the
           "load more" / "show less" controls that page it.
  [POS]: The plain session list of one sidebar project group — the default view.
         Sidebar.tsx supplies the page numbers and renders the rows, so this
         module owns only the time grouping of a view and the Sidebar's God
         module does not grow for one.
*/
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { SessionSummary } from "@minih-agent/shared";

import { groupSidebarSessionsByTime } from "../../lib/sidebar-session-groups";

export type SessionRecentRowsProps = {
  /** The rows this page renders, in the sidebar's own sort order. */
  sessions: SessionSummary[];
  /** Rows the group holds beyond this page. */
  hiddenCount: number;
  /** Rows one "load more" click adds. */
  loadMoreCount: number;
  /** True when the page has grown past the initial size. */
  collapseAvailable: boolean;
  onLoadMore: () => void;
  onShowLess: () => void;
  /** Renders the rows. The Sidebar supplies it, so row behaviour stays there. */
  renderRows: (sessions: SessionSummary[]) => ReactNode[];
};

/**
 * One page of a project's conversation list, grouped by age.
 *
 * Today carries no header — the newest rows are the answer to "what was I just
 * doing" — and a group that holds more than its page keeps both controls, so
 * neither needs the whole history mounted first.
 */
export function SessionRecentRows({
  sessions,
  hiddenCount,
  loadMoreCount,
  collapseAvailable,
  onLoadMore,
  onShowLess,
  renderRows,
}: SessionRecentRowsProps) {
  const { t } = useTranslation();
  const nodes: ReactNode[] = [];
  for (const { group, sessions: groupSessions } of groupSidebarSessionsByTime(sessions)) {
    if (group !== "today") {
      const i18nKey =
        group === "yesterday"
          ? "nav.timeGroupYesterday"
          : group === "thisWeek"
            ? "nav.timeGroupThisWeek"
            : group === "older14d"
              ? "nav.timeGroupOlder14d"
              : "nav.timeGroupArchived";
      nodes.push(
        <div key={`group-header-${group}`} className="sidebar-time-group-header">
          {t(i18nKey)}
        </div>,
      );
    }
    nodes.push(...renderRows(groupSessions));
  }
  if (hiddenCount > 0) {
    nodes.push(
      <button key="load-more" type="button" className="sidebar-load-more" onClick={onLoadMore}>
        {t("nav.loadMoreCount", { count: loadMoreCount })}
      </button>,
    );
  }
  if (collapseAvailable) {
    nodes.push(
      <button
        key="collapse-more"
        type="button"
        className="sidebar-collapse-more"
        data-action="collapse-project-sessions"
        onClick={onShowLess}
      >
        {t("nav.collapseMoreSessions", { defaultValue: "Show less" })}
      </button>,
    );
  }
  return <>{nodes}</>;
}
