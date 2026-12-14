/*
  [INPUT]: The app store's `sessionView` (list mode, folded branch ids), the
           selected session id, and the session list the branch view pages.
  [OUTPUT]: The branch view's UI state — list mode, the folded id set, per-project
           group paging, the transient hovered row, and the two separate facts a
           navigation produces: the group it keeps on screen and the one-shot
           unfold of the trail above it — plus the actions that change them.
  [POS]: The state half of the sidebar's branch view. Sidebar.tsx consumes it and
        keeps rendering rows; this module owns only what branch mode needs to
        remember, so the Sidebar's God module does not grow for a view.
*/
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "@minih-agent/shared";

import {
  DEFAULT_VISIBLE_BRANCH_GROUP_COUNT,
  growSessionGraphPage,
} from "../../lib/sidebar-session-graph";
import { resetProjectSessionPage } from "../../lib/sidebar-project-sessions";
import type { SessionListMode } from "../../lib/sidebar-preferences";

export type SessionBranchView = {
  /** Which list the project groups render. */
  mode: SessionListMode;
  /** True when the groups render creation trees instead of the recent list. */
  branchMode: boolean;
  /** Folded branch ids, derived once per store change for one render pass. */
  collapsed: ReadonlySet<string>;
  /** The row a pointer or focus is on right now, released again on leave. */
  hoverId: string | null;
  setHoverId: (sessionId: string | null) => void;
  /** Root groups this page reveals in one project, and its growth. */
  pageSize: (projectKey: string) => number;
  growPage: (projectKey: string, groupCount: number, grownGroups?: number) => void;
  collapsePage: (projectKey: string) => void;
  /** The plain list's page size, so both views start from one number. */
  initialPageSize: number;
  /** How many groups one "load more" click reveals. */
  pageStep: number;
  /** How many pages this group has grown beyond its initial page. */
  grownPages: (projectKey: string) => number;
  toggleFold: (sessionId: string) => void;
  /** Fold or open many branches in one store write. */
  setFolds: (sessionIds: readonly string[], collapsed: boolean) => void;
  /** A folded project drops its branch page, exactly like its plain page. */
  resetProjectPage: (projectKey: string) => void;
  /**
   * The session currently reached from outside the list, if any.
   *
   * PAGING only: its whole root group stays rendered while that session is the
   * reached one, so navigation never lands on a group the reader never loaded.
   * It says nothing about folds — the trail above it is opened once, by
   * `revealSessionId`, and that opening is written into the fold set, so a later
   * manual fold of an ancestor still wins.
   */
  forcedSessionId: string | null;
  /**
   * The trail a navigation is opening right now, for the one render pass before
   * that opening reaches the fold set.
   *
   * Transient by construction: the effect below writes the folded ancestors open
   * and spends this in the same batch. Treating it as a second, permanent
   * "always open" rule is what made a manual fold of an ancestor a no-op.
   */
  revealSessionId: string | null;
  /** Record that navigation must show and keep showing a session. */
  reveal: (sessionId: string | null | undefined) => void;
};

export function useSessionBranchView({
  mode,
  branchCollapsed,
  selectedSessionId,
  sessions,
  onSetListMode,
  onSetBranchCollapsed,
  onSetBranchFolds,
}: {
  mode: SessionListMode;
  branchCollapsed: Record<string, true>;
  selectedSessionId: string | null | undefined;
  /** The list the branch view pages: used to resolve a session's ancestors. */
  sessions: readonly Pick<SessionSummary, "id" | "originSession">[];
  onSetListMode: (mode: SessionListMode) => void;
  onSetBranchCollapsed: (sessionId: string, collapsed: boolean) => void;
  /** Batch form: one store write for a whole fold-all decision. */
  onSetBranchFolds?: (sessionIds: readonly string[], collapsed: boolean) => void;
}): SessionBranchView {
  const branchMode = mode === "branches";
  const collapsed = useMemo(
    () => new Set(Object.keys(branchCollapsed)),
    [branchCollapsed],
  );
  // Branch paging mirrors the plain list's: an absent entry is the initial page.
  const [pages, setPages] = useState<Record<string, number>>({});
  const [hoverId, setHoverId] = useState<string | null>(null);
  /*
   * The last session a navigation reached. A ref because re-selecting the same
   * conversation — a re-render, a view switch — is not a new navigation and must
   * not re-open a branch the person folded afterwards.
   */
  const navigatedRef = useRef<string | null>(null);
  /*
   * Two different questions, kept apart — answering both with one piece of state
   * is the defect this decoupling removes:
   *
   *  - PAGING: which root groups are on screen. A navigation that lands on a
   *    later page must keep that group rendered while the person stays there,
   *    or the row it just opened vanishes on the next render.
   *    `forcedSessionId` answers this and never touches folds.
   *  - UNFOLD: a fold stands between the reader and the row they reached. That
   *    is opened once and written into the fold set as an ordinary fold change,
   *    so folding the ancestor again afterwards sticks: the person's later
   *    decision is the newer intent. `revealSessionId` is that one-shot intent.
   */
  const [forcedSessionId, setForcedSessionId] = useState<string | null>(null);
  const [revealSessionId, setRevealSessionId] = useState<string | null>(null);

  const reveal = useCallback((sessionId: string | null | undefined) => {
    if (!sessionId || navigatedRef.current === sessionId) return;
    navigatedRef.current = sessionId;
    setForcedSessionId(sessionId);
    setRevealSessionId(sessionId);
  }, []);

  /*
   * Open the trail above the reached session once, then write that opening to the
   * fold set.
   *
   * The write-back is what keeps a manual fold meaningful: forcing the trail open
   * on every render would make folding an ancestor after a navigation a no-op,
   * and spending the intent without writing would make the row disappear again
   * one render later. The intent is spent in the same batch as the write, so this
   * effect cannot re-enter itself with a navigation it already honoured.
   */
  useEffect(() => {
    const sessionId = revealSessionId;
    if (!sessionId) return;
    setRevealSessionId(null);
    if (!branchMode) return;

    const byId = new Map(sessions.map((session) => [session.id, session] as const));
    const ancestors: string[] = [];
    const seen = new Set<string>([sessionId]);
    let current = byId.get(sessionId)?.originSession?.sessionId;
    // Bounded by the list size: a malformed chain cannot hang this effect.
    for (let step = 0; current && !seen.has(current) && step < sessions.length; step += 1) {
      seen.add(current);
      if (branchCollapsed[current]) ancestors.push(current);
      current = byId.get(current)?.originSession?.sessionId;
    }
    if (ancestors.length === 0) return;
    if (onSetBranchFolds) onSetBranchFolds(ancestors, false);
    else for (const id of ancestors) onSetBranchCollapsed(id, false);
  }, [
    branchCollapsed,
    branchMode,
    onSetBranchCollapsed,
    onSetBranchFolds,
    revealSessionId,
    sessions,
  ]);

  useEffect(() => {
    // A hover outlives its row when the list changes under the pointer, and a
    // stale id would keep a branch lit that no row owns any more.
    if (hoverId && !sessions.some((session) => session.id === hoverId)) {
      setHoverId(null);
    }
  }, [hoverId, sessions]);

  const pageSize = useCallback(
    (projectKey: string) => {
      const count = pages[projectKey];
      return typeof count === "number" && count > DEFAULT_VISIBLE_BRANCH_GROUP_COUNT
        ? count
        : DEFAULT_VISIBLE_BRANCH_GROUP_COUNT;
    },
    [pages],
  );
  const grownPages = useCallback(
    (projectKey: string) => {
      const count = pages[projectKey];
      if (typeof count !== "number" || count <= DEFAULT_VISIBLE_BRANCH_GROUP_COUNT) return 0;
      return Math.ceil(
        (count - DEFAULT_VISIBLE_BRANCH_GROUP_COUNT) / DEFAULT_VISIBLE_BRANCH_GROUP_COUNT,
      );
    },
    [pages],
  );
  const growPage = useCallback(
    (projectKey: string, groupCount: number, grownGroups?: number) => {
      setPages((previous) =>
        growSessionGraphPage(previous, projectKey, groupCount, grownGroups),
      );
    },
    [],
  );
  const resetProjectPage = useCallback((projectKey: string) => {
    setPages((previous) => resetProjectSessionPage(previous, projectKey));
  }, []);

  const toggleFold = useCallback(
    (sessionId: string) => {
      onSetBranchCollapsed(sessionId, !collapsed.has(sessionId));
    },
    [collapsed, onSetBranchCollapsed],
  );
  const setFolds = useCallback(
    (sessionIds: readonly string[], nextCollapsed: boolean) => {
      if (onSetBranchFolds) {
        onSetBranchFolds(sessionIds, nextCollapsed);
        return;
      }
      for (const sessionId of sessionIds) {
        onSetBranchCollapsed(sessionId, nextCollapsed);
      }
    },
    [onSetBranchCollapsed, onSetBranchFolds],
  );

  /*
   * Selecting a conversation is a navigation, so its trail opens. The reveal is
   * keyed to the session identity, not to the render: re-selecting the same
   * conversation after folding one of its ancestors keeps that fold, because the
   * person's later decision is the newer intent.
   */
  useEffect(() => {
    reveal(selectedSessionId);
  }, [reveal, selectedSessionId]);

  return {
    mode,
    branchMode,
    collapsed,
    hoverId,
    setHoverId,
    pageSize,
    growPage,
    collapsePage: resetProjectPage,
    initialPageSize: DEFAULT_VISIBLE_BRANCH_GROUP_COUNT,
    pageStep: DEFAULT_VISIBLE_BRANCH_GROUP_COUNT,
    grownPages,
    toggleFold,
    setFolds,
    resetProjectPage,
    forcedSessionId,
    revealSessionId,
    reveal,
  };
}
