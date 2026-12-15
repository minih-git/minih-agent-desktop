import type { SessionSummary } from "@minih-agent/shared";
import { useTranslation } from "react-i18next";

import {
  originLabelKey,
  originTooltip,
  sessionOrigin,
} from "./session-origin-tags";

/**
 * The creator tag the sidebar shows before a session's title.
 *
 * Same `.thread-item-source` element as the Pi and remote labels, so the row
 * keeps one quiet vocabulary: a word, faint, single line. The person's own
 * conversations carry no tag — the absence is what "I made this" looks like —
 * and the tooltip names the session (or task) that dispatched it, plus the role
 * an Agent-created session acts in (ADR session-create-model-and-role).
 */
export function SessionOriginTag({
  session,
  hideAgentLabel = false,
}: {
  session: Pick<
    SessionSummary,
    "origin" | "originSession" | "originTaskId" | "title" | "agentName"
  >;
  /**
   * Branch mode already draws the creator edge beside this row. The Agent word
   * would repeat what the connector says, so branch-linked Agent rows hide the
   * label while the hover card keeps the full provenance. Other origins (plugin,
   * employee, scheduled), delegated roles and running status are never hidden.
   */
  hideAgentLabel?: boolean;
}) {
  const { t } = useTranslation();
  const origin = sessionOrigin(session);
  const labelKey = originLabelKey(origin);
  if (!labelKey) return null;
  const tooltip = originTooltip(session);
  if (hideAgentLabel && origin === "agent" && !tooltip.role) return null;
  return (
    <span
      className="thread-item-source"
      data-origin={origin}
      title={t(tooltip.key, {
        title: tooltip.title,
        role: tooltip.role,
        defaultValue: "",
      })}
    >
      {t(labelKey)}
    </span>
  );
}