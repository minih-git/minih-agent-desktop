import { useTranslation } from "react-i18next";
import { useBotNeedsYou } from "./use-bot-needs-you";

/**
 * 等你, on a bot's outer work-panel tab (ADR bot-home-items-waits §5).
 *
 * It reads the same host method the sidebar row does — one `botItems.needsYou`
 * per mounted surface, no cached copy — so a tab and a row cannot disagree about
 * how much is waiting, and both clear on the same `botItemsChanged`. Zero renders
 * nothing at all: a badge that says 0 is noise beside a bot with no open
 * question.
 *
 * Its own file, mounted only for a `botHome` tab, because `WorkPanel.tsx` is a
 * hotspot: the tab strip gains one element and no state.
 */
export function BotNeedsYouTabBadge({ botSessionId }: { botSessionId: string }) {
  const { t } = useTranslation();
  const needsYou = useBotNeedsYou();
  const count = needsYou.byBot[botSessionId] ?? 0;
  if (count <= 0) return null;
  return (
    <span
      className="bot-needs-tab-badge"
      data-bot-tab-needs-badge={botSessionId}
      aria-label={t("bots.items.badgeLabel", { count })}
    >
      {count}
    </span>
  );
}
