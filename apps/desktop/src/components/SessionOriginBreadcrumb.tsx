/*
  [INPUT]: The open conversation's host-resolved creation record
           (`originSession`) and the sidebar's own session list.
  [OUTPUT]: A compact, keyboard-reachable chain of the sessions that created the
           open conversation, each one opening that session; nothing at all for a
           conversation nothing created.
  [POS]: The content header's provenance breadcrumb. It answers "where did this
         conversation come from" from the creation records the summaries already
         carry — never a message, a SessionSend, or a title heuristic.
*/
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { SessionSummary } from "@minih-agent/shared";

import { IconBranch } from "./icons";
import { isDefaultSessionTitle, useAppStore } from "../stores/app-store";
import { sessionOriginTrail } from "../lib/session-origin-trail";

export function SessionOriginBreadcrumb({
  session,
}: {
  session: Pick<SessionSummary, "id" | "title" | "originSession"> | null | undefined;
}) {
  const { t } = useTranslation();
  const sessions = useAppStore((s) => s.sessions);
  const openSession = useAppStore((s) => s.selectSession);

  const trail = useMemo(() => sessionOriginTrail(session, sessions), [session, sessions]);
  if (trail.length === 0) return null;

  const titleOf = (item: SessionSummary) =>
    isDefaultSessionTitle(item.title) ? t("chat.untitledTask") : item.title;

  return (
    <span className="ct-origin" data-session-origin-trail={session?.id}>
      <span className="sr-only">
        {t("nav.sessionOriginBreadcrumb", { defaultValue: "Created by" })}
      </span>
      <IconBranch size={12} aria-hidden />
      {trail.map((item, index) => (
        <button
          key={item.id}
          type="button"
          className="ct-origin-link"
          data-session-origin-parent={item.id}
          data-session-origin-hop={index === 0 && trail.length > 1 ? "root" : undefined}
          title={titleOf(item)}
          onClick={() => void openSession(item.id)}
        >
          {titleOf(item)}
        </button>
      ))}
    </span>
  );
}
