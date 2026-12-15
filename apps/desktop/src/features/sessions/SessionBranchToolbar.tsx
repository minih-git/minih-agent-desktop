/*
  [INPUT]: One branch graph, the fold/expand state the list holds, and the
           project header's fold-all action.
  [OUTPUT]: The project group's fold-all control and its compact hidden-graph
           count label.
  [POS]: The branch group's own header pieces. Separated from the row renderer
         so neither module owns both a row's geometry and the group's control.
*/
import { useTranslation } from "react-i18next";

import { TooltipButton } from "../../components/ui";
import { IconChevronDown, IconChevronRight } from "../../components/icons";
import type { SessionBranchGraph } from "../../lib/sidebar-session-graph";

/**
 * Fold or open every branch of one group at once.
 *
 * It appears only when the group has something to fold, sits in the project
 * header beside the project actions, and its label names the action the click
 * performs rather than the state it leaves behind. A branch counts as open
 * only when it is explicitly expanded and not manually folded.
 */
export function SessionBranchFoldAll({
  graph,
  expanded,
  collapsed,
  onSetAll,
}: {
  graph: SessionBranchGraph;
  /** Expanded ids as the list holds them. */
  expanded: ReadonlySet<string>;
  /** Explicitly folded ids; a fold beats an expanded entry. */
  collapsed: ReadonlySet<string>;
  onSetAll: (collapsed: boolean) => void;
}) {
  const { t } = useTranslation();
  if (graph.collapsibleIds.length === 0) return null;
  const allFolded = graph.collapsibleIds.every(
    (id) => collapsed.has(id) || !expanded.has(id),
  );
  const label = allFolded
    ? t("nav.sessionBranchExpandAll", { defaultValue: "Expand all branches" })
    : t("nav.sessionBranchCollapseAll", { defaultValue: "Collapse all branches" });
  return (
    <TooltipButton
      type="button"
      className="sidebar-toolbar-button sidebar-branch-fold-all"
      data-action="toggle-branch-fold-all"
      data-branch-all-folded={allFolded ? "true" : undefined}
      tooltip={label}
      ariaLabel={label}
      onClick={() => onSetAll(!allFolded)}
    >
      {allFolded ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
    </TooltipButton>
  );
}
