/*
  [INPUT]: One row's graph projection (depth, continuing ancestor lanes, folded
           state) plus the list-mode it belongs to.
  [OUTPUT]: The row's connector arc and lanes as one decorative SVG, its round
           +/- fold node, its fold badge, and the session-list mode switch.
  [POS]: The per-row pieces of the sidebar's branch view. They draw only what
         branch mode adds to a row — connector geometry, the fold control, the
         folded count — so selecting, drag, the context menu, the origin tag and
         the hover card stay with the Sidebar's own row renderer.
*/
import type { CSSProperties, ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { cx } from "../../components/ui";
import { IconBranch, IconClock } from "../../components/icons";
import {
  SESSION_BRANCH_COLOUR_COUNT,
  SESSION_GRAPH_INDENT_STEP,
  sessionBranchColourIndex,
  sessionFoldSummary,
  sessionGraphIndentDepth,
  sessionRowHasBranchLink,
  type SessionGraphRow,
} from "../../lib/sidebar-session-graph";
import type { SessionListMode } from "../../lib/sidebar-preferences";
import type { SessionListRow } from "./scheduled-run-groups";

/** The row shape this module draws. */
export type BranchRow = SessionGraphRow<SessionListRow>;

/** Row pitch of one session row, mirroring `.thread-item`'s 28px minimum. */
const ROW_PITCH = 28;

/** Centre of the first connector column, before any indent step. */
const GUTTER_CENTER = 13;

/** Half the fold node's box; the node sits centred on the column. */
const NODE_RADIUS = 8;

/** Right padding after the connector column, before the status dot. */
const GUTTER_TRAILING = 9;

/** The connector column centre of one depth, in pixels. */
function columnCenter(depth: number): number {
  return GUTTER_CENTER + sessionGraphIndentDepth(depth) * SESSION_GRAPH_INDENT_STEP;
}

/** One row's connector gutter width, in pixels: its column plus a little air. */
export function branchGutterWidth(row: BranchRow): number {
  return columnCenter(row.depth) + GUTTER_TRAILING;
}

/**
 * The custom properties one branch row needs.
 *
 * The stylesheet owns the colours and the row's box; this only names which
 * palette tone the row's group uses and how wide its gutter is. Keying the tone
 * by the group's root id keeps one colour for a whole branch.
 */
export function sessionBranchRowStyle(row: BranchRow): CSSProperties {
  const tone = (sessionBranchColourIndex(row.node.branchRootId) % SESSION_BRANCH_COLOUR_COUNT) + 1;
  return {
    "--session-branch-tone": `var(--ds-branch-${tone})`,
    "--session-branch-gutter": `${branchGutterWidth(row)}px`,
  } as CSSProperties;
}

/**
 * Every connector of one branch row, in the row's own tone.
 *
 * Geometry is per row on purpose: the arc needs only this row's height, so a
 * wrapped title or a larger type scale cannot misalign the graph.
 */
export function SessionBranchConnectors({ row }: { row: BranchRow }) {
  const paths: ReactElement[] = [];
  const ownX = columnCenter(row.depth);

  // A continuing ancestor lane is a full-height line in that ancestor's colour;
  // without it a subtree above a later sibling would look detached.
  for (const laneDepth of row.lanes) {
    const laneX = columnCenter(laneDepth);
    paths.push(
      <line
        key={`lane-${laneDepth}`}
        data-session-branch-lane={laneDepth}
        x1={laneX}
        y1={0}
        x2={laneX}
        y2={ROW_PITCH}
      />,
    );
  }

  if (sessionRowHasBranchLink(row)) {
    const parentX = columnCenter(row.depth - 1);
    const centerY = ROW_PITCH / 2;
    const radius = Math.min(6, Math.abs(ownX - parentX) / 2);
    paths.push(
      <path
        key="arc"
        data-session-branch-arc={row.node.session.id}
        d={`M${parentX} 0 V${centerY - radius} q0 ${radius} ${radius} ${radius} H${ownX}`}
      />,
    );
  }

  if (paths.length === 0) return null;
  return (
    <svg
      className="session-branch-connectors"
      aria-hidden="true"
      focusable="false"
      data-session-branch-connectors={row.node.session.id}
    >
      {paths}
    </svg>
  );
}

/**
 * The fold control of one branch row: a round `+` / `−` on the connector column.
 *
 * A row with children folds; a leaf keeps an empty slot so the column still
 * lines up and its arc ends in that space instead of on a dead control.
 */
export function SessionBranchFoldNode({
  row,
  onToggle,
}: {
  row: BranchRow;
  onToggle: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const style = { left: columnCenter(row.depth) - NODE_RADIUS } as CSSProperties;
  if (!row.hasChildren) {
    return <span className="session-branch-node is-leaf" style={style} aria-hidden="true" />;
  }
  const label = row.folded
    ? t("nav.sessionBranchExpand", { defaultValue: "Expand this branch" })
    : t("nav.sessionBranchCollapse", { defaultValue: "Collapse this branch" });
  return (
    <button
      type="button"
      className={cx("session-branch-node", row.folded ? "is-folded" : "is-expanded")}
      style={style}
      data-session-branch-node={row.node.session.id}
      aria-expanded={!row.folded}
      aria-label={label}
      title={label}
      // The node is its own control: folding must not also open the row.
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle(row.node.session.id);
      }}
    >
      <span aria-hidden="true">{row.folded ? "+" : "−"}</span>
    </button>
  );
}

/**
 * What a folded row hides: descendant count, plus how many are running.
 *
 * The badge is the only statement a folded branch makes, so its numbers come
 * from the graph this list renders, never from a wider store read.
 */
export function SessionBranchFoldBadge({ row }: { row: BranchRow }) {
  const { t } = useTranslation();
  if (!row.folded) return null;
  const { descendants, running } = sessionFoldSummary(row.node);
  if (descendants === 0) return null;
  const label =
    running > 0
      ? t("nav.sessionBranchFoldedRunning", {
          count: descendants,
          running,
          defaultValue: "{{count}} sessions hidden, {{running}} running",
        })
      : t("nav.sessionBranchFolded", {
          count: descendants,
          defaultValue: "{{count}} sessions hidden",
        });
  return (
    <span
      className="session-branch-fold-badge"
      data-session-branch-fold-badge={row.node.session.id}
      aria-label={label}
      title={label}
    >
      <span aria-hidden="true">{descendants}</span>
      {running > 0 ? (
        <>
          {/* The two numbers must not read as one: "4" and "1 running" beside it
              would otherwise render as "41". */}
          <span className="session-branch-fold-badge-sep" aria-hidden="true">/</span>
          <span className="session-branch-fold-badge-running" aria-hidden="true">
            {running}
          </span>
        </>
      ) : null}
    </span>
  );
}

/**
 * The list-mode switch: each project's branches, or the plain recent list.
 *
 * Both modes list the same sessions; only the order and the connectors differ,
 * so the control is a view preference and never changes what is stored.
 */
export function SessionListModeSwitch({
  mode,
  onChange,
}: {
  mode: SessionListMode;
  onChange: (mode: SessionListMode) => void;
}) {
  const { t } = useTranslation();
  const label = t("nav.sessionListMode", { defaultValue: "Session list view" });
  const options = [
    {
      value: "branches" as const,
      icon: <IconBranch size={13} aria-hidden />,
      text: t("nav.sessionListBranches", { defaultValue: "Branches" }),
    },
    {
      value: "recent" as const,
      icon: <IconClock size={13} aria-hidden />,
      text: t("nav.sessionListRecent", { defaultValue: "Recent" }),
    },
  ];
  return (
    <div
      className="settings-segment sidebar-session-mode"
      role="radiogroup"
      aria-label={label}
      data-session-list-mode={mode}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={mode === option.value}
          className={cx("settings-segment-item", mode === option.value && "active")}
          data-session-list-mode-option={option.value}
          title={option.text}
          onClick={() => onChange(option.value)}
        >
          {option.icon}
          <span>{option.text}</span>
        </button>
      ))}
    </div>
  );
}
