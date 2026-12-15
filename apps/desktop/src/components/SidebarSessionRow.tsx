/*
  [INPUT]: One row's derived state (selected, running, archived, pinned, branch
           projection) plus the handler bundle the sidebar supplies.
  [OUTPUT]: The row's DOM — status mark, title button with its origin/worktree
           tags, the branch fold badge, the owning-project label, the row actions
           trigger — and the callback bundle type itself.
  [POS]: The single session row of the sidebar list, shared by the plain recent
         view, the branch view, the pinned section and the Activity stream. The
         Sidebar derives the state and passes it in, so one row's markup and its
         callback contract live here instead of inside the Sidebar's God module.
*/
import type {
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { TooltipButton } from "./ui";
import { IconCircleAlert, IconMore, IconPin } from "./icons";
import { SessionOriginTag } from "../features/sessions/SessionOriginTag";
import {
  SessionBranchConnectors,
  SessionBranchFoldBadge,
  SessionBranchFoldNode,
  sessionBranchRowStyle,
} from "../features/sessions/SessionBranchRow";
import type { SessionGraphSegmentLight } from "../lib/sidebar-session-graph";
import { WorktreeBadge } from "../features/worktree/WorktreeSidebarParts";
import type { SessionGraphRow } from "../lib/sidebar-session-graph";
import type { SessionListRow } from "../features/sessions/scheduled-run-groups";
import type { SidebarSessionStatus } from "../lib/sidebar-session-status";

export type SidebarSessionRowCallbacks = {
  /** Multi-select handling; true means the click was consumed. */
  onMultiSelectClick: (event: ReactMouseEvent, sessionId: string) => boolean;
  onSelect: (session: SessionListRow, temporary: boolean) => void;
  onDragStart: (
    session: SessionListRow,
    event: ReactDragEvent<HTMLDivElement>,
  ) => void;
  onDragEnd: () => void;
  onPrefetch: (sessionId: string) => void;
  onCancelPrefetch: () => void;
  onRowHover: (session: SessionListRow, target: HTMLButtonElement) => void;
  onScheduleHoverHide: () => void;
  onRowContextMenu: (
    session: SessionListRow,
    event: ReactMouseEvent,
    trigger: HTMLButtonElement | null,
  ) => void;
  onOpenMenu: (sessionId: string, trigger: HTMLButtonElement) => void;
  /** Branch hover highlight; only branch rows call it. */
  onBranchHover: (sessionId: string | null) => void;
  onToggleBranchFold: (sessionId: string) => void;
};

export type SidebarSessionRowProps = {
  session: SessionListRow;
  title: string;
  temporary: boolean;
  active: boolean;
  archived: boolean;
  running: boolean;
  pinned: boolean;
  status: SidebarSessionStatus | null;
  isActivity: boolean;
  /** Owning project label, shown by the global lists. */
  owningProject?: string;
  /** Latest message preview, shown by the Activity stream. */
  activityPreview?: string | null;
  /** Branch projection, when the list renders as branches. */
  branchRow?: SessionGraphRow<SessionListRow>;
  /** Which segments of this row's connectors belong to an active trail. */
  branchTrail?: SessionGraphSegmentLight;
  /** True when this row is on the selected conversation's root path. */
  onBranchTrail: boolean;
  /** True when this row is on the temporarily hovered row's path. */
  onHoverTrail: boolean;
  dragging: boolean;
  selected: boolean;
  menuOpen: boolean;
  hoverCardOpen: boolean;
  callbacks: SidebarSessionRowCallbacks;
};

/** The status dot, or nothing when the row has no state worth a mark. */
function SessionStatusMark({ status }: { status: SidebarSessionStatus }) {
  const { t } = useTranslation();
  const label =
    status === "running"
      ? t("nav.sessionRunning", { defaultValue: "Working" })
      : status === "selected"
        ? t("nav.sessionSelected", { defaultValue: "Selected" })
        : status === "completed"
          ? t("nav.sessionCompleted", { defaultValue: "Done" })
          : status === "failed"
            ? t("nav.sessionFailed", { defaultValue: "Needs attention" })
            : t("nav.sessionAwaitingDecision", {
                defaultValue: "Waiting for your decision",
              });
  return (
    <span className={`thread-item-status ${status}`} aria-label={label} title={label}>
      {status === "failed" ? <IconCircleAlert size={11} aria-hidden /> : null}
    </span>
  );
}

export function SidebarSessionRow({
  session,
  title,
  temporary,
  active,
  archived,
  running,
  pinned,
  status,
  isActivity,
  owningProject,
  activityPreview,
  branchRow,
  branchTrail,
  onBranchTrail,
  onHoverTrail,
  dragging,
  selected,
  menuOpen,
  hoverCardOpen,
  callbacks,
}: SidebarSessionRowProps) {
  const { t } = useTranslation();
  const remote = session.source === "remote" || session.id.startsWith("remote:");
  const branchLinked = Boolean(branchRow?.node.parentInProject);
  /*
   * A session with no creator and no children is genuinely on its own: branch
   * mode states that by drawing it weaker, not by inventing a link. A root that
   * has children is a real branch and keeps full weight.
   */
  const branchIndependent = Boolean(branchRow && !branchLinked && !branchRow.hasChildren);
  const select = (event: ReactMouseEvent) => {
    if (callbacks.onMultiSelectClick(event, session.id)) return;
    callbacks.onCancelPrefetch();
    callbacks.onSelect(session, temporary);
  };

  return (
    <div
      className={`thread-item${isActivity ? " thread-activity-item" : ""} ${active ? "active" : ""} ${branchRow ? " has-branch" : ""} ${branchRow && !branchLinked ? "is-branch-root" : ""} ${branchIndependent ? "is-branch-independent" : ""} ${onBranchTrail ? "is-branch-trail" : ""} ${onHoverTrail && !onBranchTrail ? "is-branch-hover-trail" : ""} ${archived ? "archived" : ""} ${dragging ? "is-dragging" : ""} ${selected ? "selected" : ""}`}
      style={branchRow ? sessionBranchRowStyle(branchRow, branchTrail) : undefined}
      data-sidebar-session-row={session.id}
      data-sidebar-activity-row={isActivity ? session.id : undefined}
      data-sidebar-branch-depth={branchRow ? branchRow.depth : undefined}
      data-sidebar-branch-root={branchRow && !branchLinked ? "true" : undefined}
      draggable={!running && !remote}
      onDragStart={(event) => callbacks.onDragStart(session, event)}
      onDragEnd={callbacks.onDragEnd}
      onPointerEnter={() => {
        if (branchRow) callbacks.onBranchHover(session.id);
      }}
      onPointerLeave={() => {
        if (branchRow) callbacks.onBranchHover(null);
      }}
      onBlur={() => {
        if (branchRow) callbacks.onBranchHover(null);
      }}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("button, [data-action]")) return;
        select(event);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        callbacks.onRowContextMenu(
          session,
          event,
          event.currentTarget.querySelector<HTMLButtonElement>(
            '[data-action="session-menu"]',
          ),
        );
      }}
    >
      {branchRow ? <SessionBranchConnectors row={branchRow} light={branchTrail} /> : null}
      {branchRow ? (
        <SessionBranchFoldNode row={branchRow} onToggle={callbacks.onToggleBranchFold} />
      ) : null}
      {status ? <SessionStatusMark status={status} /> : null}
      <button
        type="button"
        className="thread-item-main"
        onPointerEnter={() => callbacks.onPrefetch(session.id)}
        onPointerLeave={callbacks.onCancelPrefetch}
        onFocus={() => callbacks.onPrefetch(session.id)}
        onMouseEnter={(event) => callbacks.onRowHover(session, event.currentTarget)}
        onMouseLeave={callbacks.onScheduleHoverHide}
        // Keyboard focus reaches the same context a pointer hover does: the card
        // opens and, in branch mode, the row's whole branch lights up.
        onFocusCapture={(event) => {
          if (branchRow) callbacks.onBranchHover(session.id);
          callbacks.onRowHover(session, event.currentTarget);
        }}
        onBlur={() => {
          if (branchRow) callbacks.onBranchHover(null);
          callbacks.onScheduleHoverHide();
        }}
        onClick={select}
        aria-current={active ? "page" : undefined}
        aria-describedby={hoverCardOpen ? `session-hover-${session.id}` : undefined}
      >
        {pinned ? <IconPin size={11} className="thread-item-pin" aria-hidden /> : null}
        <SessionOriginTag
          session={session}
          hideAgentLabel={Boolean(branchRow && branchLinked)}
        />
        {session.source === "pi-native" ? (
          <span className="thread-item-source" title="Native Pi session">
            Pi
          </span>
        ) : null}
        {remote && session.remoteHostLabel ? (
          <span className="thread-item-source" title={session.remoteHostLabel}>
            {t("remote:remote")}
          </span>
        ) : null}
        <WorktreeBadge worktree={session.worktree} sessionId={session.id} />
        <span className="thread-item-title">{title}</span>
        {branchRow ? <SessionBranchFoldBadge row={branchRow} /> : null}
        {owningProject ? <span className="thread-item-project">{owningProject}</span> : null}
        {activityPreview ? (
          <span className="thread-activity-preview">{activityPreview}</span>
        ) : null}
      </button>
      <div className="sidebar-row-actions">
        <TooltipButton
          type="button"
          className="thread-item-more"
          data-action="session-menu"
          tooltip={t("nav.sessionActions", { defaultValue: "Session actions" })}
          ariaLabel={t("nav.sessionActions", { defaultValue: "Session actions" })}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(event) => {
            event.stopPropagation();
            callbacks.onOpenMenu(session.id, event.currentTarget);
          }}
        >
          <IconMore size={14} />
        </TooltipButton>
      </div>
    </div>
  );
}
