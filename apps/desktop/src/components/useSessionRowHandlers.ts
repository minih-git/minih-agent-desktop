/*
  [INPUT]: The Sidebar's row-level handlers (select, drag, prefetch, hover card,
           row menu, multi-select, branch hover/fold) and the state they read.
  [OUTPUT]: One stable callback bundle for `SidebarSessionRow`, so a row is not
           re-created on every sidebar pass.
  [POS]: The handler bundle of the sidebar's session rows. It keeps the Sidebar
         component free of the row's callback plumbing while the row component
         keeps the markup.
*/
import { useMemo } from "react";
import type {
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
} from "react";

import type { SessionListRow } from "../features/sessions/scheduled-run-groups";
import type { SidebarSessionRowCallbacks } from "./SidebarSessionRow";

export type SessionRowHandlerDeps = {
  /** Multi-select handling; true means the click was consumed. */
  handleMultiSelectClick: (event: ReactMouseEvent, sessionId: string) => boolean;
  cancelSessionPrefetch: () => void;
  hideSessionHoverCard: () => void;
  selectTemporarySession: (sessionId: string) => unknown;
  selectProjectSession: (session: SessionListRow) => unknown;
  scheduleSessionPrefetch: (sessionId: string) => void;
  endSessionDrag: () => void;
  beginSessionDrag: (event: ReactDragEvent<HTMLDivElement>, sessionId: string) => void;
  showSessionHoverCard: (session: SessionListRow, target: HTMLButtonElement, temporary: boolean) => void;
  scheduleSessionHoverCardHide: () => void;
  placeMenuAtPoint: (x: number, y: number) => void;
  placeMenuAtTrigger: (trigger: HTMLElement) => void;
  openSessionRowMenu: (sessionId: string, trigger: HTMLButtonElement | null) => void;
  closeMenus: () => void;
  /** Ids in the current multi-selection, so a right-click can extend it. */
  selectedIds: ReadonlySet<string>;
  setSelectedIds: (update: (previous: Set<string>) => Set<string>) => void;
  /** The row whose session menu is open, if any. */
  sessionMenu: string | null;
  /** Sessions running right now; a running row is not draggable. */
  runningSessions: Readonly<Record<string, boolean>>;
  isRemoteSession: (session: SessionListRow) => boolean;
  setBranchHoverId: (sessionId: string | null) => void;
  toggleBranchFold: (sessionId: string) => void;
};

export function useSessionRowHandlers(deps: SessionRowHandlerDeps): SidebarSessionRowCallbacks {
  const {
    handleMultiSelectClick,
    cancelSessionPrefetch,
    hideSessionHoverCard,
    selectTemporarySession,
    selectProjectSession,
    scheduleSessionPrefetch,
    endSessionDrag,
    beginSessionDrag,
    showSessionHoverCard,
    scheduleSessionHoverCardHide,
    placeMenuAtPoint,
    placeMenuAtTrigger,
    openSessionRowMenu,
    closeMenus,
    selectedIds,
    setSelectedIds,
    sessionMenu,
    runningSessions,
    isRemoteSession,
    setBranchHoverId,
    toggleBranchFold,
  } = deps;

  return useMemo<SidebarSessionRowCallbacks>(
    () => ({
      onMultiSelectClick: handleMultiSelectClick,
      onSelect: (session, temporary) => {
        cancelSessionPrefetch();
        hideSessionHoverCard();
        void (temporary
          ? selectTemporarySession(session.id)
          : selectProjectSession(session));
      },
      onDragStart: (session, event) => {
        if (Boolean(runningSessions[session.id]) || isRemoteSession(session)) {
          event.preventDefault();
          return;
        }
        beginSessionDrag(event, session.id);
      },
      onDragEnd: endSessionDrag,
      onPrefetch: scheduleSessionPrefetch,
      onCancelPrefetch: cancelSessionPrefetch,
      onRowHover: (session, target) =>
        showSessionHoverCard(session, target, !session.projectPath),
      onScheduleHoverHide: scheduleSessionHoverCardHide,
      onRowContextMenu: (session, event, trigger) => {
        // Right-clicking outside the selection adds the row instead of
        // discarding a multi-selection the person is building.
        if (selectedIds.size > 0 && !selectedIds.has(session.id)) {
          setSelectedIds((previous) => new Set([...previous, session.id]));
        }
        placeMenuAtPoint(event.clientX, event.clientY);
        openSessionRowMenu(session.id, trigger);
      },
      onOpenMenu: (sessionId, trigger) => {
        if (sessionMenu === sessionId) {
          closeMenus();
          return;
        }
        placeMenuAtTrigger(trigger);
        openSessionRowMenu(sessionId, trigger);
      },
      onBranchHover: setBranchHoverId,
      onToggleBranchFold: toggleBranchFold,
    }),
    [
      handleMultiSelectClick,
      cancelSessionPrefetch,
      hideSessionHoverCard,
      selectTemporarySession,
      selectProjectSession,
      scheduleSessionPrefetch,
      endSessionDrag,
      beginSessionDrag,
      showSessionHoverCard,
      scheduleSessionHoverCardHide,
      placeMenuAtPoint,
      placeMenuAtTrigger,
      openSessionRowMenu,
      closeMenus,
      selectedIds,
      setSelectedIds,
      sessionMenu,
      runningSessions,
      isRemoteSession,
      setBranchHoverId,
      toggleBranchFold,
    ],
  );
}
