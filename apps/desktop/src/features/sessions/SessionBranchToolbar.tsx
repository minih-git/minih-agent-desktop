/*
  [INPUT]: One branch graph, the fold state the list holds, and its toolbar
           actions.
  [OUTPUT]: The group's fold-all control and the branch count label.
  [POS]: The branch group's own toolbar pieces. Separated from the row renderer
         so neither module owns both a row's geometry and the group's control.
*/
import { useTranslation } from "react-i18next";

import { TooltipButton } from "../../components/ui";
import { IconChevronDown, IconChevronRight } from "../../components/icons";
import type { SessionBranchGraph } from "../../lib/sidebar-session-graph";

/**
 * Fold or open every branch of one group at once.
 *
 * It appears only when the group has something to fold, and its label names the
 * action the click performs rather than the state it leaves behind.
 */
export function SessionBranchFoldAll({
  graph,
  collapsed,
  onSetAll,
}: {
  graph: SessionBranchGraph;
  /** Folded ids as the list holds them, so the label follows the real state. */
  collapsed: ReadonlySet<string>;
  onSetAll: (collapsed: boolean) => void;
}) {
  const { t } = useTranslation();
  if (graph.collapsibleIds.length === 0) return null;
  const allFolded = graph.collapsibleIds.every((id) => collapsed.has(id));
  const label = allFolded
    ? t("nav.sessionBranchExpandAll", { defaultValue: "Expand all branches" })
    : t("nav.sessionBranchCollapseAll", { defaultValue: "Collapse all branches" });
  return (
    <TooltipButton
      type="button"
      className="sidebar-toolbar-button"
      data-action="toggle-branch-fold-all"
      data-branch-all-folded={allFolded ? "true" : undefined}
      tooltip={label}
      ariaLabel={label}
      onClick={() => onSetAll(!allFolded)}
    >
      {allFolded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
    </TooltipButton>
  );
}
