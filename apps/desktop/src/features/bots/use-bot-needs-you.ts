import { useCallback, useEffect, useRef, useState } from "react";
import type { BotNeedsYouEntry } from "@minih-agent/shared";
import { api } from "../../lib/api";

/**
 * 等你, across every bot (ADR bot-home-items-waits §5).
 *
 * One read of `botItems.needsYou` answers the whole sidebar: the badge beside a
 * bot's row and the count on its panel tab are the same number, because both
 * come from here. The hook re-reads on `botItemsChanged` and on
 * `notificationChanged`, so an answer made in the panel — or from the
 * notification centre — clears the badge without a page reload.
 *
 * It is a feature-local hook rather than app-store state: nothing outside the
 * sidebar and one panel tab reads it, and the store is not the place a second
 * session-shaped collection grows.
 */
export type BotNeedsYouCounts = {
  total: number;
  byBot: Record<string, number>;
  loading: boolean;
  reload: () => Promise<void>;
};

export function useBotNeedsYou(): BotNeedsYouCounts {
  const [entries, setEntries] = useState<BotNeedsYouEntry[]>([]);
  const [loading, setLoading] = useState(true);
  // Only the newest read may write state, so a slow one cannot land after a
  // newer answer cleared the badge.
  const latest = useRef(0);

  const read = useCallback(async () => {
    const request = ++latest.current;
    try {
      const answer = await api.botItemsNeedsYou();
      if (request !== latest.current) return;
      setEntries(answer.bots ?? []);
    } catch {
      // A badge is not worth an error banner: an unreadable count shows as
      // nothing, which is the same thing a person sees before any question
      // exists. The panel and the notification centre report the real failure.
      if (request === latest.current) setEntries([]);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void read();
  }, [read]);

  useEffect(() => api.onBotItemsChanged(() => void read()), [read]);
  useEffect(() => api.onNotificationChanged(() => void read()), [read]);

  const byBot: Record<string, number> = {};
  let total = 0;
  for (const entry of entries) {
    byBot[entry.botSessionId] = entry.count;
    total += entry.count;
  }
  return { total, byBot, loading, reload: read };
}
