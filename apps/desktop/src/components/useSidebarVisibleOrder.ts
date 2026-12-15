/*
  [INPUT]: The sidebar's rendered groups — pins, project entries, remote groups,
           standalone history — plus the active list view's own page and fold
           state.
  [OUTPUT]: One flat, ordered list of the session ids on screen, which is what
           Shift+click range selection walks.
  [POS]: The rendered-order projection of the sidebar list. It reads the same
         projections the list renders, so a range can never span a row that is
         collapsed, folded or on an unloaded page.
*/
import { useMemo } from "react";
import type { SessionSummary } from "@minih-agent/shared";

import { projectSessionPage } from "../lib/sidebar-project-sessions";
import { sessionGraphVisibleSessions } from "../lib/sidebar-session-graph";
import { sidebarSessionNeedsAttention } from "../lib/sidebar-session-status";

export function useSidebarVisibleOrder({
  activityOpen,
  activitySessions,
  pinnedSessions,
  projectEntries,
  pinnedSessionIds,
  projectSessionPages,
  projectCollapsed,
  branchMode,
  branchCollapsed,
  branchExpanded = new Set(),
  branchChildPages = {},
  branchAllChildrenExpanded = new Set(),
  branchForcedSessionId,
  branchRevealSessionId,
  branchSelectedSessionId = null,
  branchPageSize,
  runningSessions,
  sessionOutcomes = {},
  pendingPermissions = {},
  pendingAsks = {},
  remoteProjectGroups,
  temporarySessionHistory,
}: {
  activityOpen: boolean;
  activitySessions: readonly Pick<SessionSummary, "id">[];
  pinnedSessions: readonly Pick<SessionSummary, "id">[];
  projectEntries: readonly {
    key: string;
    sessions: readonly SessionSummary[];
    meta: { collapsed?: boolean };
  }[];
  pinnedSessionIds: ReadonlySet<string>;
  projectSessionPages: Record<string, number>;
  projectCollapsed: Record<string, boolean>;
  branchMode: boolean;
  branchCollapsed: ReadonlySet<string>;
  branchExpanded?: ReadonlySet<string>;
  branchChildPages?: Readonly<Record<string, number>>;
  branchAllChildrenExpanded?: ReadonlySet<string>;
  branchForcedSessionId: string | null;
  branchRevealSessionId: string | null;
  branchSelectedSessionId?: string | null;
  branchPageSize: (projectKey: string) => number;
  runningSessions: Readonly<Record<string, boolean>>;
  sessionOutcomes?: Readonly<Record<string, "completed" | "failed" | undefined>>;
  pendingPermissions?: Readonly<Record<string, readonly unknown[] | undefined>>;
  pendingAsks?: Readonly<Record<string, readonly unknown[] | undefined>>;
  remoteProjectGroups: readonly { sessions: readonly Pick<SessionSummary, "id">[] }[];
  temporarySessionHistory: readonly Pick<SessionSummary, "id">[];
}): string[] {
  return useMemo(() => {
    if (activityOpen) return activitySessions.map((session) => session.id);

    /*
     * The order is the rendered order, section by section. `Sidebar.tsx` mounts
     * the pinned section, then the standalone (temporary) section, then the
     * projects toolbar and groups, then the remote groups inside the same
     * scroller. A range that assumed projects before temporary rows would select
     * rows the person never dragged across — which is exactly the bug this
     * projection exists to prevent.
     */
    const ids: string[] = [];
    // Pinned first, in the order the pinned section renders them.
    for (const session of pinnedSessions) ids.push(session.id);

    // Then the standalone section, which renders above the projects toolbar.
    for (const session of temporarySessionHistory) ids.push(session.id);

    for (const entry of projectEntries) {
      // A collapsed project renders no rows at all, so it contributes none.
      if (entry.meta.collapsed ?? projectCollapsed[entry.key] ?? false) continue;
      const history = entry.sessions.filter((session) => !pinnedSessionIds.has(session.id));
      if (branchMode) {
        for (const session of sessionGraphVisibleSessions(history, {
          collapsed: branchCollapsed,
          expanded: branchExpanded,
          childPages: branchChildPages,
          allChildrenExpanded: branchAllChildrenExpanded,
          // The navigation's one-shot reveal opens the trail it is revealing, so
          // those rows are walkable for that pass. The reached group is rendered
          // by paging alone, which `forcedSessionIds` answers.
          revealIds:
            branchRevealSessionId &&
            history.some((item) => item.id === branchRevealSessionId)
              ? new Set([branchRevealSessionId])
              : null,
          focusIds:
            branchSelectedSessionId &&
            history.some((item) => item.id === branchSelectedSessionId)
              ? new Set([branchSelectedSessionId])
              : null,
          forcedSessionIds:
            branchForcedSessionId &&
            history.some((item) => item.id === branchForcedSessionId)
              ? new Set([branchForcedSessionId])
              : null,
          isRunning: (item) => Boolean(runningSessions[item.id]),
          isAttention: (item) =>
            sidebarSessionNeedsAttention({
              outcome: sessionOutcomes[item.id],
              hasPendingPermission: (pendingPermissions[item.id]?.length ?? 0) > 0,
              hasPendingAsk: (pendingAsks[item.id]?.length ?? 0) > 0,
            }),
          pageSize: branchPageSize(entry.key),
        })) {
          ids.push(session.id);
        }
        continue;
      }
      for (const session of projectSessionPage(history, projectSessionPages, entry.key)
        .visibleSessions) {
        ids.push(session.id);
      }
    }

    // Remote groups render last, inside the same project scroller.
    for (const group of remoteProjectGroups) {
      for (const session of group.sessions) ids.push(session.id);
    }
    return ids;
  }, [
    activityOpen,
    activitySessions,
    pinnedSessions,
    projectEntries,
    pinnedSessionIds,
    projectSessionPages,
    projectCollapsed,
    branchMode,
    branchCollapsed,
    branchExpanded,
    branchChildPages,
    branchAllChildrenExpanded,
    branchForcedSessionId,
    branchRevealSessionId,
    branchSelectedSessionId,
    branchPageSize,
    runningSessions,
    sessionOutcomes,
    pendingPermissions,
    pendingAsks,
    remoteProjectGroups,
    temporarySessionHistory,
  ]);
}
