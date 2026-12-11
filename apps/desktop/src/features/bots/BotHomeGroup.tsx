import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotListItem } from "@minih-agent/shared";
import { IconChevronDown, IconPlus } from "../../components/icons";
import { TooltipButton } from "../../components/ui";
import { botInitials } from "./bot-status";
import { useBots } from "./use-bots";
import { useBotNeedsYou } from "./use-bot-needs-you";

/**
 * The sidebar's Bots group (ADR bot-home-items-waits §5).
 *
 * It sits above the project groups and holds one row per bot: no task rows, no
 * counts and no status line, because in this slice a bot is a conversation with
 * a home folder rather than a workbench over its tasks. Clicking a row opens
 * that bot's Home Chat, which is its session.
 *
 * The group is never hidden. A person who has not made one yet sees exactly one
 * row — "New bot" — which is the shortest true description of the state, and
 * the same row the `+` opens. That is why this component does not read as empty
 * when the roster is empty: an empty group with no entry point was the failure
 * the prototype's screen 1 exists to avoid.
 *
 * `bots` is an optional data seam: the sidebar omits it and the group reads the
 * host, while a caller that already holds the roster passes it and skips the
 * read.
 */
export function BotHomeGroup({
  activeSessionId,
  onOpenBot,
  onNewBot,
  bots: providedBots,
}: {
  activeSessionId?: string;
  onOpenBot: (bot: BotListItem) => void;
  onNewBot: () => void;
  bots?: readonly BotListItem[];
}) {
  const { t } = useTranslation();
  const loaded = useBots();
  const needsYou = useBotNeedsYou();
  const bots = providedBots ?? loaded.bots;
  const [collapsed, setCollapsed] = useState(false);

  const rows = useMemo(
    () => [...bots].sort((left, right) => left.profile.name.localeCompare(right.profile.name)),
    [bots],
  );

  return (
    <section
      className="sidebar-session-group bot-home-group"
      aria-labelledby="sidebar-bot-home-label"
      data-sidebar-bot-home-group=""
    >
      <div className="sidebar-list-toolbar sidebar-bot-home-toolbar">
        <button
          type="button"
          id="sidebar-bot-home-label"
          className="sidebar-list-label sidebar-bot-home-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((previous) => !previous)}
        >
          <IconChevronDown size={12} className={collapsed ? "is-collapsed" : undefined} />
          <span>{t("bots.home.groupTitle")}</span>
        </button>
        <TooltipButton
          type="button"
          className="sidebar-toolbar-button"
          data-action="new-bot"
          tooltip={t("bots.home.newBot")}
          ariaLabel={t("bots.home.newBot")}
          onClick={onNewBot}
        >
          <IconPlus size={14} />
        </TooltipButton>
      </div>
      {collapsed ? null : (
        <div className="sidebar-bot-home-rows">
          {rows.map((bot) => {
            const active = bot.sessionId === activeSessionId;
            return (
              <button
                key={bot.sessionId}
                type="button"
                className={`sidebar-bot-home-row${active ? " active" : ""}`}
                data-bot-home-row={bot.sessionId}
                aria-current={active ? "page" : undefined}
                title={bot.profile.name}
                onClick={() => onOpenBot(bot)}
              >
                <span className="sidebar-bot-home-avatar" aria-hidden="true">
                  {botInitials(bot.profile.name)}
                </span>
                <span className="sidebar-bot-home-name">{bot.profile.name}</span>
                {/* 等你: one number per bot, and nothing at all at zero. The
                    badge is the same read the panel's Home tab shows, so the two
                    cannot disagree. */}
                {needsYou.byBot[bot.sessionId] ? (
                  <span
                    className="sidebar-bot-home-badge"
                    data-bot-needs-badge={bot.sessionId}
                    aria-label={t("bots.items.badgeLabel", { count: needsYou.byBot[bot.sessionId] })}
                  >
                    {needsYou.byBot[bot.sessionId]}
                  </span>
                ) : null}
              </button>
            );
          })}
          {rows.length === 0 ? (
            <button
              type="button"
              className="sidebar-bot-home-row sidebar-bot-home-row-empty"
              data-action="new-bot-first"
              onClick={onNewBot}
            >
              <span className="sidebar-bot-home-avatar sidebar-bot-home-avatar-empty" aria-hidden="true">
                <IconPlus size={11} />
              </span>
              <span className="sidebar-bot-home-name">{t("bots.home.newBot")}</span>
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
