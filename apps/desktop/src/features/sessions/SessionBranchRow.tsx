/*
  [INPUT]: One row's graph projection (depth, continuing ancestor lanes, folded
           state, connector geometry trail) plus the list-mode switch props.
  [OUTPUT]: The row's continuous connector segments (arc, ancestor lanes, child
           tail), its small fold/leaf node, its compact fold statistics, the
           trailing child-paging action rows, and the single-icon list-mode
           toolbar toggle.
  [POS]: The per-row pieces of the sidebar's branch view. They draw only what
        branch mode adds to a row — connector geometry, the fold control, the
        folded statistics, paging actions — so selecting, drag, the context
        menu, the origin tag and the hover card stay with the Sidebar's own row
        renderer.
*/
import type { CSSProperties, ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { cx, TooltipButton } from "../../components/ui";
import { IconBranch, IconChevronDown, IconChevronRight } from "../../components/icons";
import {
  SESSION_GRAPH_INDENT_STEP,
  sessionFoldSummary,
  sessionGraphIndentDepth,
  sessionRowHasBranchLink,
  type SessionGraphChildPageAction,
  type SessionGraphRow,
  type SessionGraphSegmentLight,
} from "../../lib/sidebar-session-graph";
import type { SessionListMode } from "../../lib/sidebar-preferences";
import type { SessionListRow } from "./scheduled-run-groups";

/** The row shape this module draws. */
export type BranchRow = SessionGraphRow<SessionListRow>;

/** Centre of the first connector column, before any indent step. */
const GUTTER_CENTER = 13;

/** Half the node hit target; the visible dot is centred inside it. */
const NODE_HIT_RADIUS = 10;

/** Right padding after the connector column, before the status dot. */
const GUTTER_TRAILING = 9;

/** The connector column centre of one depth, in pixels. */
export function columnCenter(depth: number): number {
  return GUTTER_CENTER + sessionGraphIndentDepth(depth) * SESSION_GRAPH_INDENT_STEP;
}

/** One row's connector gutter width, in pixels: its column plus a little air. */
export function branchGutterWidth(row: BranchRow): number {
  return columnCenter(row.depth) + GUTTER_TRAILING;
}

/**
 * The custom properties one branch row needs.
 *
 * The stylesheet owns the neutral default and the accent trail; this only
 * names the row's gutter width and the columns of its connectors. Keying no
 * tone inlines the palette: every branch is neutral until it is a real trail.
 */
export function sessionBranchRowStyle(
  row: BranchRow,
  trail?: SessionGraphSegmentLight,
): CSSProperties {
  const ownX = columnCenter(row.depth);
  const style: Record<string, string | number> = {
    "--session-branch-gutter": `${branchGutterWidth(row)}px`,
    "--branch-x": `${ownX}px`,
  };
  if (sessionRowHasBranchLink(row)) {
    const parentX = columnCenter(row.depth - 1);
    style["--branch-parent-x"] = `${parentX}px`;
    style["--branch-arc-width"] = `${Math.max(ownX - parentX, 0)}px`;
  }
  if (trail) {
    style["--branch-arc-lit"] = trail.arc ? 1 : 0;
    style["--branch-tail-lit"] = trail.tail ? 1 : 0;
    style["--branch-lanes-lit"] = trail.lanes.join(",");
  }
  return style as CSSProperties;
}

function laneStyle(laneDepth: number, light: SessionGraphSegmentLight | undefined): CSSProperties {
  const style: Record<string, string | number> = {
    "--branch-lane-x": `${columnCenter(laneDepth)}px`,
  };
  if (light?.lanes.includes(laneDepth)) style["--branch-lane-lit"] = 1;
  return style as CSSProperties;
}

/**
 * One row's connectors: the incoming arc from the parent column, the vertical
 * tail to this row's children, and every continuing ancestor lane.
 *
 * Geometry is CSS percentages: the arc ends at 50% of the real row height and
 * each vertical segment reaches one `--session-branch-row-gap` below the row,
 * so a wrapped title, a larger type scale or the 1px flex gap cannot open a
 * seam between adjacent rows. The parent tail starts at the node centre, so a
 * parent's lower half is always drawn down to its first child.
 */
export function SessionBranchConnectors({
  row,
  light,
}: {
  row: BranchRow;
  light?: SessionGraphSegmentLight;
}) {
  const elements: ReactElement[] = [];
  const linked = sessionRowHasBranchLink(row);

  if (row.lanes.length > 0) {
    for (const laneDepth of row.lanes) {
      const lit = Boolean(light?.lanes.includes(laneDepth));
      elements.push(
        <span
          key={`lane-${laneDepth}`}
          className={cx("session-branch-segment session-branch-lane", lit && "is-lit")}
          data-session-branch-lane={laneDepth}
          data-lit={lit ? "true" : undefined}
          style={laneStyle(laneDepth, light)}
          aria-hidden="true"
        />,
      );
    }
  }

  if (row.expanded && row.visibleChildCount > 0) {
    const lit = Boolean(light?.tail);
    elements.push(
      <span
        key="tail"
        className={cx("session-branch-segment session-branch-tail", lit && "is-lit")}
        data-session-branch-tail={row.node.session.id}
        data-lit={lit ? "true" : undefined}
        aria-hidden="true"
      />,
    );
  }

  if (linked) {
    const lit = Boolean(light?.arc);
    elements.push(
      <span
        key="arc"
        className={cx("session-branch-segment session-branch-arc", lit && "is-lit")}
        data-session-branch-arc={row.node.session.id}
        data-lit={lit ? "true" : undefined}
        aria-hidden="true"
      />,
    );
  }

  if (elements.length === 0) return null;
  return (
    <div
      className="session-branch-connectors"
      data-session-branch-connectors={row.node.session.id}
    >
      {elements}
    </div>
  );
}

/**
 * The node of one branch row.
 *
 * A parent row carries a 20px hit target centred on the column; the visible
 * 8px double-ring dot sits inside it. An expanded parent shows no big +/−; its
 * fold hint appears through the shared tooltip on hover or keyboard focus. A
 * folded parent shows a small single ring. A linked leaf is a 5px solid dot.
 * An independent session draws no node at all.
 */
export function SessionBranchFoldNode({
  row,
  onToggle,
}: {
  row: BranchRow;
  onToggle: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const style = { left: columnCenter(row.depth) - NODE_HIT_RADIUS } as CSSProperties;
  const linked = sessionRowHasBranchLink(row);

  if (!row.hasChildren) {
    if (!linked) return null;
    return (
      <span
        className="session-branch-node is-leaf"
        style={style}
        data-session-branch-leaf={row.node.session.id}
        aria-hidden="true"
      >
        <span className="session-branch-node-dot" aria-hidden="true" />
      </span>
    );
  }

  const label = row.folded
    ? t("nav.sessionBranchExpand", { defaultValue: "Expand this branch" })
    : t("nav.sessionBranchCollapse", { defaultValue: "Collapse this branch" });
  return (
    <TooltipButton
      type="button"
      className={cx("session-branch-node", row.folded ? "is-folded" : "is-expanded")}
      style={style}
      data-session-branch-node={row.node.session.id}
      aria-expanded={!row.folded}
      ariaLabel={label}
      tooltip={label}
      tooltipDelayMs={250}
      // The node is its own control: folding must not also open the row.
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle(row.node.session.id);
      }}
    >
      <span className="session-branch-node-dot" aria-hidden="true" />
    </TooltipButton>
  );
}

type FoldStats = {
  descendants: number;
  running: number;
  attention: number;
  kind: "idle" | "running" | "attention";
  label: string;
  compactText: string;
};

/** Build the compact number text and the complete hover/ARIA label once. */
function branchFoldStats(
  t: ReturnType<typeof useTranslation>["t"],
  row: BranchRow,
): FoldStats | null {
  if (!row.folded || !row.hasChildren) return null;
  const summary = sessionFoldSummary(row.node);
  const { descendants, running, attention, pending, failed } = summary;
  if (descendants <= 0) return null;
  const kind = attention > 0 ? "attention" : running > 0 ? "running" : "idle";
  const compactText =
    kind === "attention"
      ? t("nav.sessionBranchStatAttention", {
          attention,
          total: descendants,
          defaultValue: "{{attention}} attention · {{total}} total",
        })
      : kind === "running"
        ? t("nav.sessionBranchStatRunning", {
            running,
            total: descendants,
            defaultValue: "{{running}} running · {{total}} total",
          })
        : t("nav.sessionBranchStatIdle", {
            total: descendants,
            defaultValue: "{{total}}",
          });
  const baseLabel =
    attention > 0 && running > 0
      ? t("nav.sessionBranchFoldedAttentionRunning", {
          count: descendants,
          attention,
          running,
          defaultValue:
            "{{count}} sessions hidden, {{attention}} need attention, {{running}} running",
        })
      : attention > 0
        ? t("nav.sessionBranchFoldedAttention", {
            count: descendants,
            attention,
            defaultValue: "{{count}} sessions hidden, {{attention}} need attention",
          })
        : running > 0
          ? t("nav.sessionBranchFoldedRunning", {
              count: descendants,
              running,
              defaultValue: "{{count}} sessions hidden, {{running}} running",
            })
          : t("nav.sessionBranchFolded", {
              count: descendants,
              defaultValue: "{{count}} sessions hidden",
            });
  // When both kinds of attention coexist, the hover/ARIA label spells out how
  // many wait on the person and how many failed; the short form stays for the
  // other cases.
  const needsBreakdown = pending > 0 && failed > 0;
  const label = needsBreakdown
    ? t("nav.sessionBranchFoldedBreakdown", {
        count: descendants,
        pending,
        failed,
        running,
        defaultValue:
          "{{count}} sessions hidden, {{pending}} awaiting input, {{failed}} failed, {{running}} running",
      })
    : baseLabel;
  return { descendants, running, attention, kind, label, compactText };
}

/**
 * What a folded row hides, at the trailing edge of the row's title.
 *
 * The visible form is existing secondary text with tabular numerals: idle
 * shows just the total; running shows `n running · total`; attention outranks
 * running and shows `n attention · total` with the existing semantic alert icon
 * only. No pill background, no filled coloured circle, no slash. The complete
 * statistics stay in `title` and `aria-label` for hover and assistive tech.
 */
export function SessionBranchFoldBadge({ row }: { row: BranchRow }) {
  const { t } = useTranslation();
  const stats = branchFoldStats(t, row);
  if (!stats) return null;
  const { descendants, running, attention, kind, label, compactText } = stats;
  return (
    <span
      className={cx("session-branch-fold-badge", `is-${kind}`)}
      data-session-branch-fold-badge={row.node.session.id}
      data-branch-descendants={descendants}
      data-branch-running={running}
      data-branch-attention={attention}
      data-branch-badge-kind={kind}
      aria-label={label}
      title={label}
    >
      {kind !== "idle" ? (
        <span className="session-branch-stat-icon" aria-hidden="true">
          {kind === "attention" ? (
            <svg
              viewBox="0 0 12 12"
              width="11"
              height="11"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M6 1.8 10.8 10H1.2L6 1.8Z" />
              <path d="M6 4.7v2.4" />
              <path d="M6 8.6h.01" />
            </svg>
          ) : (
            <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
              <path
                d="M6 1.8a4.2 4.2 0 1 0 3.7 2.2"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
              <path d="M8.9 1.9v2.3H6.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </span>
      ) : null}
      <span className="session-branch-stat-number session-branch-stat-wide" aria-hidden="true">
        {compactText}
      </span>
      <span
        className="session-branch-stat-number session-branch-stat-compact"
        data-branch-stat-compact={kind}
        aria-hidden="true"
      >
        {kind === "idle" ? (
          descendants
        ) : (
          <>
            {kind === "attention" ? attention : running}
            <span className="session-branch-stat-sep" aria-hidden="true"> · </span>
            {descendants}
          </>
        )}
      </span>
    </span>
  );
}

/**
 * The trailing paging action of one expanded parent.
 *
 * "N more sub-sessions" appends five direct children; "Show all" reveals every
 * direct child of that parent without opening any descendant. It is an action
 * row, never a session row, so multi-select ranges and connectors never walk it.
 */
export function SessionBranchChildPageActionRow({
  action,
  parentDepth,
  lanes = [],
  litLanes,
  onMore,
  onShowAll,
  onCollapse,
}: {
  action: SessionGraphChildPageAction;
  parentDepth: number;
  /** Ancestor columns that continue across this action row. */
  lanes?: readonly number[];
  /** The subset of those columns on the selected or hovered trail. */
  litLanes?: ReadonlySet<number>;
  onMore: (parentId: string) => void;
  onShowAll: (parentId: string) => void;
  onCollapse: (parentId: string) => void;
}) {
  const { t } = useTranslation();
  const moreLabel = t("nav.sessionBranchMoreChildren", {
    count: action.hiddenCount,
    defaultValue: "{{count}} more sub-sessions",
  });
  const moreCompact = t("nav.sessionBranchMoreCompact", {
    count: action.hiddenCount,
    defaultValue: "+{{count}} more",
  });
  const moreHint = t("nav.sessionBranchMoreChildrenHint", {
    count: action.hiddenCount,
    defaultValue: "Show 5 more sub-sessions ({{count}} remaining)",
  });
  const showAllLabel = t("nav.sessionBranchShowAllChildren", {
    count: action.totalCount,
    defaultValue: "Show all {{count}} direct sub-sessions",
  });
  const showAllCompact = t("nav.sessionBranchShowAllCompact", {
    defaultValue: "All",
  });
  const collapseLabel = t("nav.sessionBranchCollapseChildren", {
    count: action.totalCount,
    defaultValue: "Collapse direct sub-sessions ({{count}})",
  });
  const collapseCompact = t("nav.sessionBranchCollapseShort", {
    defaultValue: "Collapse",
  });
  const collapsed = action.kind === "collapse-children";
  const childDepth = sessionGraphIndentDepth(parentDepth) + 1;
  return (
    <div
      className="session-branch-page-row"
      data-session-branch-page-action={action.parentId}
      style={{
        "--session-branch-page-indent": `${columnCenter(childDepth) + 11}px`,
      } as CSSProperties}
    >
      {lanes.length > 0 ? (
        <div className="session-branch-page-lanes" aria-hidden="true">
          {lanes.map((laneDepth) => {
            const lit = Boolean(litLanes?.has(laneDepth));
            return (
              <span
                key={`lane-${laneDepth}`}
                className={cx("session-branch-page-lane", lit && "is-lit")}
                data-session-branch-page-lane={laneDepth}
                data-lit={lit ? "true" : undefined}
                style={{ left: `${columnCenter(laneDepth)}px` }}
              />
            );
          })}
        </div>
      ) : null}
      {collapsed ? (
        <button
          type="button"
          className="session-branch-more"
          data-session-branch-collapse-children={action.parentId}
          title={collapseLabel}
          aria-label={collapseLabel}
          onClick={() => onCollapse(action.parentId)}
        >
          {collapseCompact}
        </button>
      ) : (
        <>
          <button
            type="button"
            className="session-branch-more"
            data-session-branch-more={action.parentId}
            title={moreHint}
            aria-label={moreHint}
            onClick={() => onMore(action.parentId)}
          >
            <span className="session-branch-page-wide">{moreLabel}</span>
            <span className="session-branch-page-compact">{moreCompact}</span>
          </button>
          <button
            type="button"
            className="session-branch-show-all"
            data-session-branch-show-all={action.parentId}
            title={showAllLabel}
            aria-label={showAllLabel}
            onClick={() => onShowAll(action.parentId)}
          >
            <span className="session-branch-page-wide">
              {t("nav.sessionBranchShowAllShort", { defaultValue: "Show all" })}
            </span>
            <span className="session-branch-page-compact">{showAllCompact}</span>
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The single-icon list-mode toggle for the Projects toolbar.
 *
 * Recent is the default; clicking the branch icon turns branch view on and
 * clicking it again returns to Recent. When active the button uses the theme
 * accent and reports `aria-pressed`. The tooltip names the action the click
 * performs in the current language.
 */
export function SessionListModeSwitch({
  mode,
  onChange,
}: {
  mode: SessionListMode;
  onChange: (mode: SessionListMode) => void;
}) {
  const { t } = useTranslation();
  const branches = mode === "branches";
  const label = branches
    ? t("nav.sessionListModeToRecent", { defaultValue: "Switch to recent sessions" })
    : t("nav.sessionListModeToBranches", { defaultValue: "Switch to branch view" });
  return (
    <TooltipButton
      type="button"
      className={cx("sidebar-toolbar-button sidebar-session-mode-toggle", branches && "is-active")}
      data-session-list-mode={mode}
      data-session-list-mode-toggle="true"
      aria-pressed={branches}
      ariaLabel={label}
      tooltip={label}
      onClick={() => onChange(branches ? "recent" : "branches")}
    >
      <IconBranch size={14} />
    </TooltipButton>
  );
}

/** Re-export the chevrons used by the project fold-all control. */
export { IconChevronDown, IconChevronRight };
