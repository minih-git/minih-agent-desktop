/*
  [INPUT]: One sidebar project group's branch-view inputs (its visible history,
           fold sets, child-page state, reached/selected sessions), the store's
           running/attention signals, and the branch-view state object.
  [OUTPUT]: The group's single branch graph, the status callbacks that graph was
           built from, and the project header's compact count, fold-all control,
           collapsed status and header actions.
  [POS]: The branch-view summary and header controls of one project group. It
         exists so Sidebar.tsx projects each group's tree once and stays inside
         its architecture LOC ceiling; rows remain with SessionBranchRows.
*/
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { TooltipButton } from "../../components/ui";
import { IconMore, IconNewSession } from "../../components/icons";
import type { SidebarCollapsedProjectStatus } from "../../lib/sidebar-session-status";
import { sidebarSessionNeedsAttention } from "../../lib/sidebar-session-status";
import type { SessionBranchGraph } from "../../lib/sidebar-session-graph";
import type { SessionBranchView } from "./useSessionBranchView";
import type { SessionListRow } from "./scheduled-run-groups";
import { projectBranchGraph } from "./SessionBranchRows";
import { SessionBranchFoldAll } from "./SessionBranchToolbar";

type BranchStatusSignals = {
  runningSessions: Readonly<Record<string, boolean | undefined>>;
  sessionOutcomes: Readonly<Record<string, "completed" | "failed" | undefined>>;
  pendingPermissions: Readonly<Record<string, readonly unknown[] | undefined>>;
  pendingAsks: Readonly<Record<string, readonly unknown[] | undefined>>;
};

export type ProjectBranchStatus = {
  branchGraph: SessionBranchGraph<SessionListRow>;
  isRunning: (sessionId: string) => boolean;
  isAttention: (sessionId: string) => boolean;
  headerCount: ReactNode;
  headerFoldAll: ReactNode;
  isPending: (sessionId: string) => boolean;
  isFailed: (sessionId: string) => boolean;
};

/** Build one project's branch graph, its status callbacks and header controls. */
export function projectBranchStatus({
  history,
  t,
  branchView,
  selectedSessionId,
  runningSessions,
  sessionOutcomes,
  pendingPermissions,
  pendingAsks,
}: {
  history: readonly SessionListRow[];
  t: ReturnType<typeof useTranslation>["t"];
  branchView: SessionBranchView;
  selectedSessionId: string | null | undefined;
} & BranchStatusSignals): ProjectBranchStatus {
  const isRunning = (sessionId: string) => Boolean(runningSessions[sessionId]);
  const isPending = (sessionId: string) =>
    (pendingPermissions[sessionId]?.length ?? 0) > 0 ||
    (pendingAsks[sessionId]?.length ?? 0) > 0;
  const isFailed = (sessionId: string) => sessionOutcomes[sessionId] === "failed";
  const isAttention = (sessionId: string) =>
    sidebarSessionNeedsAttention({
      outcome: sessionOutcomes[sessionId],
      hasPendingPermission: (pendingPermissions[sessionId]?.length ?? 0) > 0,
      hasPendingAsk: (pendingAsks[sessionId]?.length ?? 0) > 0,
    });
  const branchGraph = projectBranchGraph({
    history,
    collapsed: branchView.collapsed,
    expanded: branchView.expanded,
    childPages: branchView.childPages,
    allChildrenExpanded: branchView.allChildrenExpanded,
    forcedSessionId: branchView.forcedSessionId,
    revealSessionId: branchView.revealSessionId,
    selectedSessionId,
    isRunning,
    isAttention,
    isPending,
    isFailed,
  });
  const branchCount = branchGraph.byId.size;
  const branchCountLabel = t("nav.sessionBranchCount", {
    count: branchCount,
    defaultValue: "{{count}} in branches",
  });
  const headerCount = (
    <span
      className="sidebar-branch-count"
      data-sidebar-branch-count={branchCount}
      aria-label={branchCountLabel}
      title={branchCountLabel}
    >
      {branchCount}
    </span>
  );
  const headerFoldAll = (
    <SessionBranchFoldAll
      graph={branchGraph}
      expanded={branchView.expanded}
      collapsed={branchView.collapsed}
      onSetAll={(nextCollapsed) =>
        branchView.setFolds(branchGraph.collapsibleIds, nextCollapsed)
      }
    />
  );
  return { branchGraph, isRunning, isAttention, isPending, isFailed, headerCount, headerFoldAll };
}

/** The status mark a collapsed project shows for its running/waiting sessions. */
export function ProjectCollapsedStatus({
  status,
  label,
}: {
  status: SidebarCollapsedProjectStatus;
  label: string;
}) {
  return (
    <span
      className={`sidebar-project-status ${status.kind}`}
      data-sidebar-project-status={status.kind}
      aria-label={label}
      title={label}
    >
      <span className="sidebar-project-status-dot" aria-hidden />
      {status.runningCount > 1 ? (
        <span className="sidebar-project-status-count" aria-hidden>
          {status.runningCount}
        </span>
      ) : null}
    </span>
  );
}

export type ProjectHeaderEntry = {
  name: string;
  active: boolean;
};

/** Open actions and new-session controls of one project header. */
export function ProjectHeaderActions({
  entry,
  isMenuOpen,
  onOpenMenu,
  onCreate,
}: {
  entry: ProjectHeaderEntry;
  isMenuOpen: boolean;
  onOpenMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onCreate: () => void;
}) {
  const { t } = useTranslation();
  const createLabel = entry.active
    ? t("project.newTask")
    : t("project.openAndNewTask", { defaultValue: "Open project and create task" });
  return (
    <>
      <div className="sidebar-menu-wrap">
        <TooltipButton
          type="button"
          className="thread-item-more project-more"
          tooltip={t("project.openActions", { name: entry.name })}
          ariaLabel={t("project.openActions", { name: entry.name })}
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
          onClick={onOpenMenu}
        >
          <IconMore size={14} />
        </TooltipButton>
      </div>
      <TooltipButton
        type="button"
        className="sidebar-session-group-add"
        tooltip={createLabel}
        ariaLabel={createLabel}
        onClick={onCreate}
      >
        <IconNewSession size={13} />
      </TooltipButton>
    </>
  );
}
